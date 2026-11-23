import { hasManagerModel } from "../manager/model.ts";
import { hasManagerTopic, managerTurn } from "../manager/conversation.ts";
import { canAnswerQuestion, getHumanQuestion, respondToHumanQuestion } from "../../human-questions.ts";
import { interpretQuestionReply, linkedUser, questionForMessage } from "./questions.ts";
import type { Db } from "../../pg.ts";
import { digest } from "../crypto.ts";
import type { Binding } from "../bindings.ts";
import { FeishuApiError, type FeishuClient } from "../client.ts";
import { enqueueReply, type Job } from "./store.ts";
const CREATE_COMMAND = /^(?:请(?:帮我)?\s*)?(?:创建|新建|提交)(?:一个|一条)?(?:任务|反馈)(?:\s*[:：]|\s+|$)/;

export interface MessageEvent {
  sender: {
    sender_id: { open_id?: string };
    sender_type: string;
    tenant_key?: string;
  };
  message: {
    message_id: string;
    chat_id: string;
    chat_type: string;
    message_type: string;
    content: string;
    parent_id?: string;
    root_id?: string;
    mentions?: { key: string; id: { open_id?: string } }[];
  };
}
export async function attachmentName(
  bindingId: string,
  messageId: string,
  extension: string,
): Promise<string> {
  return `img_${(await digest(bindingId + messageId)).slice(0, 16)}.${extension}`;
}
export async function processMessage(
  db: Db,
  binding: Binding,
  event: MessageEvent,
  job: Job,
  client: FeishuClient,
  origin: string,
): Promise<void> {
  const { message, sender } = event,
    openId = sender.sender_id?.open_id;
  if (sender.sender_type !== "user" || !openId) return;
  const questionId = await questionForMessage(db, binding.id,
    [message.parent_id, message.root_id].filter((id): id is string => !!id));
  if (message.chat_type === "group" && !message.mentions?.length && !questionId &&
      !(message.root_id && await hasManagerTopic(db, binding.id, message.chat_id, message.root_id))) return;
  let content: Record<string, unknown>;
  try {
    content = JSON.parse(message.content);
  } catch {
    throw new Error("消息内容无法读取");
  }
  let text = typeof content.text === "string" ? content.text.trim() : "";
  text = text.replace(/@_user_\d+/g, "").trim();
  const reply = (body: string) =>
    enqueueReply(
      db,
      binding.id,
      message.message_id,
      message.chat_id,
      body,
      `${job.id}:reply`,
      {replyInThread:message.chat_type==="group"},
    );
  if (/^绑定\s+[A-Za-z0-9-]+$/.test(text)) {
    if (message.chat_type !== "p2p") {
      await reply("请单聊机器人完成账号关联，避免在群中公开关联码。");
      return;
    }
    const hash = await digest(text.replace(/^绑定\s+/, ""));
    const linked = await db
      .prepare(
        `WITH consumed AS (UPDATE feishu_link_codes SET used_at=? WHERE code_hash=? AND binding_id=? AND expires_at>? AND used_at IS NULL RETURNING user_id) INSERT INTO feishu_identities(binding_id,open_id,user_id,name) SELECT ?,?,user_id,'' FROM consumed ON CONFLICT(binding_id,open_id) DO UPDATE SET user_id=EXCLUDED.user_id RETURNING user_id`,
      )
      .bind(Date.now(), hash, binding.id, Date.now(), binding.id, openId)
      .first();
    await reply(
      linked
        ? "账号关联成功。现在可以向我发送创建任务的需求。"
        : "关联码无效或已过期，请在 Loop 的飞书设置中重新生成。",
    );
    return;
  }
  const identity = await linkedUser(db, binding, openId);
  if (!identity) {
    await reply("请先登录 Loop，在当前空间的“飞书”设置中关联账号。");
    return;
  }
  const route =
    message.chat_type === "group"
      ? await db
          .prepare(
            "SELECT project_id FROM feishu_chat_routes WHERE binding_id=? AND chat_id=? AND enabled=1",
          )
          .bind(binding.id, message.chat_id)
          .first<{ project_id: string }>()
      : null;
  if (message.chat_type === "group" && !route) {
    await reply("这个群尚未接入项目，请联系空间管理员在飞书设置中配置。");
    return;
  }
  if (questionId && text) {
    const question = await getHumanQuestion(db, questionId);
    if (!question || (route && route.project_id !== question.projectId) || !await canAnswerQuestion(db, question, identity.user_id, binding.space_id)) {
      await reply("你没有处理这道题的权限。");
      return;
    }
    const result = await respondToHumanQuestion(db, question, identity.user_id, binding.space_id,
      interpretQuestionReply(question, text), job.id);
    await reply(result.ok ? (result.resolved ? "已记录决定，等待原会话接续。" : "追问已交给原智能体，这道题仍等你决定。") : result.error);
    return;
  }
  const askManager = async (input: string, material?: string) => {
    // 首次领取才发回执，重试继续使用同一个作业。
    if (job.attempts === 1 && hasManagerModel()) {
      try {
        await client.reactTyping(message.message_id, AbortSignal.timeout(2500));
      } catch (error) {
        // 明确被飞书拒绝时用文字。超时可能已经加上表情，继续处理即可。
        if (error instanceof FeishuApiError) {
          await client.reply(message.message_id, "收到，正在处理。", job.id, message.chat_type === "group", AbortSignal.timeout(2500))
            .catch(() => undefined);
        }
      }
    }
    return managerTurn({
      db, binding, job, origin, text: input, material, userId: identity.user_id,
      projectId: route?.project_id ?? null, group: message.chat_type === "group", chatId: message.chat_id,
      messageId: message.message_id, parentId: message.parent_id, rootId: message.root_id,
    });
  };
  const projects = (
    await db
      .prepare(
        "SELECT id,name FROM projects WHERE space_id=? AND archived_at IS NULL ORDER BY name",
      )
      .bind(binding.space_id)
      .all<{ id: string; name: string }>()
  ).results;
  if (!projects.length) {
    await reply("当前空间还没有项目，请先在 Loop 创建项目。");
    return;
  }
  if (/^(帮助|help|菜单)$/i.test(text)) {
    await reply(
      "可以问我「工作进度」「列出待审核」或「我的待处理」。有明确的需求也可以说「创建任务：需求内容」。",
    );
    return;
  }
  let body = text;
  if (message.message_type === "image") {
    const imageKey =
      typeof content.image_key === "string" ? content.image_key : null;
    if (!imageKey) {
      await reply("没有读取到图片，请重新发送。");
      return;
    }
    const image = await client.image(message.message_id, imageKey);
    const extensions: Record<string, string> = {
      "image/png": "png",
      "image/jpeg": "jpg",
      "image/gif": "gif",
      "image/webp": "webp",
    };
    const extension = extensions[image.type];
    if (!extension) {
      await reply("仅支持 PNG、JPEG、GIF、WebP 图片。");
      return;
    }
    const { getEnv } = await import("../../env.ts");
    const file = await attachmentName(
      binding.id,
      message.message_id,
      extension,
    );
    await getEnv().FILES.put(file, image.bytes, {
      httpMetadata: { contentType: image.type },
    });
    const material = `![用户图片](${origin}/api/files/${file})`;
    if (hasManagerModel()) { await askManager("发来了一张截图", material); return; }
    body = "创建任务：处理图片反馈\n\n" + material;
  } else if (message.message_type === "merge_forward" || message.message_type === "post") {
    const material = await client.messageMaterials(message.message_id);
    if (!material) { await reply("我没有读到转发内容。可以把关键段落发给我。"); return; }
    await askManager("发来了一段讨论，先帮我看一下", material);
    return;
  } else if (message.message_type !== "text") {
    await reply(
      "目前支持文字和图片。请把文件中的需求整理为文字后发送，避免遗漏内容。",
    );
    return;
  }
  let projectId = route?.project_id ?? binding.default_project_id;
  const draft = await db
    .prepare(
      "SELECT body FROM feishu_drafts WHERE binding_id=? AND open_id=? AND chat_id=? AND expires_at>?",
    )
    .bind(binding.id, openId, message.chat_id, Date.now())
    .first<{ body: string }>();
  const selected = /^(?:选择\s*)?(\d+)$/.exec(text);
  if (draft && selected) {
    projectId = projects[Number(selected[1]) - 1]?.id ?? null;
    body = draft.body;
  } else {
    const explicit = projects.filter(
      (p) => text.startsWith(`${p.name}：`) || text.startsWith(`${p.name}:`),
    );
    if (explicit.length === 1 && (!route || route.project_id === explicit[0].id)) {
      projectId = explicit[0].id;
      body = text.slice(explicit[0].name.length + 1).trim();
    }
    if (
      message.message_type === "text" &&
      !CREATE_COMMAND.test(body)
    ) {
      if (text) {
        let material: string | undefined;
        if (hasManagerModel() && message.parent_id) material = await client.messageMaterials(message.parent_id).catch(() => "");
        await askManager(text, material);
      }
      return;
    }
  }
  if (!projectId && projects.length === 1) projectId = projects[0].id;
  if (!projectId || !projects.some((p) => p.id === projectId)) {
    await db
      .prepare(
        "INSERT INTO feishu_drafts(binding_id,open_id,chat_id,body,expires_at) VALUES(?,?,?,?,?) ON CONFLICT(binding_id,open_id,chat_id) DO UPDATE SET body=EXCLUDED.body,expires_at=EXCLUDED.expires_at",
      )
      .bind(binding.id, openId, message.chat_id, body, Date.now() + 15 * 60000)
      .run();
    await reply(
      `请选择这项需求所属的项目，回复对应序号：\n${projects.map((p, i) => `${i + 1}. ${p.name}`).join("\n")}`,
    );
    return;
  }
  const taskBody = body
    .replace(CREATE_COMMAND, "")
    .trim();
  if (!taskBody) {
    await reply("请在“创建任务”后面填写具体需求。");
    return;
  }
  const { submitFeedback } = await import("../../batch.ts");
  const result = await submitFeedback({
    projectId,
    actorId: identity.user_id,
    title: taskBody.split("\n")[0].slice(0, 200),
    body: taskBody,
    source: "feishu",
    sourceRef: {
      bindingId: binding.id,
      messageId: message.message_id,
      chatId: message.chat_id,
      userId: identity.user_id,
    },
    idempotencyKey: `feishu:${binding.id}:${message.message_id}`,
  });
  await db
    .prepare(
      "INSERT INTO feedback_subscriptions(feedback_id,binding_id,chat_id,message_id,chat_type) VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING",
    )
    .bind(result.feedback.id, binding.id, message.chat_id, message.message_id,message.chat_type)
    .run();
  await db
    .prepare(
      "DELETE FROM feishu_drafts WHERE binding_id=? AND open_id=? AND chat_id=?",
    )
    .bind(binding.id, openId, message.chat_id)
    .run();
  const project = projects.find((p) => p.id === projectId)!;
  await reply(
    result.task
      ? `已经创建任务：${result.task.title}\n项目：${project.name}\n${origin}/tasks/${result.task.id}`
      : `已经收到需求，正在等待合并（${result.pooled?.count ?? 1}/${result.pooled?.size ?? 3}）。\n项目：${project.name}\n反馈编号：${result.feedback.id}`,
  );
}
