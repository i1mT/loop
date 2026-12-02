import type { Db } from "../../pg.ts";
import type { Binding } from "../bindings.ts";
import type { Job } from "../jobs/store.ts";
import { enqueueReply } from "../jobs/store.ts";
import { listHumanQuestions, type HumanQuestion } from "../../human-questions.ts";
import { projectAccessSql } from "../../routing/access.ts";
import { projectFromInquiryReply, queueProjectInquiry } from "./inquiries.ts";
import { saveNotificationPreference } from "./preferences.ts";
import { parseManagerCommand, understandManagerMessage, type ManagerCommand } from "./model.ts";
import { approvalSelection, approveReview, managerTasks, publishedVersions, readManagerTaskHistory, reviewItems, reviewText, splitReviewInstruction, taskLine, type ManagerScope, type ReviewItem } from "./tasks.ts";

export interface TurnInput {
  db: Db;
  binding: Binding;
  job: Job;
  projectId: string | null;
  userId: string;
  messageId: string;
  chatId: string;
  parentId?: string;
  rootId?: string;
  group: boolean;
  text: string;
  material?: string;
  origin: string;
}
interface PreviousTurn { message: string; reply: string; review: ReviewItem[] | null; projectId: string | null }
type QuestionList = { ids: string[]; card: unknown };
interface TurnResult { reply: string; review?: ReviewItem[]; questionList?: QuestionList }

export function isApproval(text: string) {
  return /^(?:批准\s*\d|(?:前|第)[一二两三四五六七八九十\d]+(?:项|个)|(?:全部|这批)(?:都)?(?:通过|批准|同意)|(?:批准|通过)(?:全部|这批))/.test(text);
}

export async function hasManagerTopic(db: Db, bindingId: string, chatId: string, rootId: string) {
  return !!await db.prepare("SELECT 1 FROM feishu_manager_turns WHERE binding_id=? AND chat_id=? AND topic_id=? AND reply IS NOT NULL LIMIT 1")
    .bind(bindingId, chatId, rootId).first();
}

function questionList(questions: HumanQuestion[]): QuestionList {
  return {
    ids: questions.map(q => q.id),
    card: {
      config: { wide_screen_mode: true },
      header: { template: "orange", title: { tag: "plain_text", content: "待我回答 · " + questions.length + " 题" } },
      elements: questions.flatMap(q => [
        { tag: "div", text: { tag: "plain_text", content: [q.projectName + " · " + q.title, q.question.question,
          q.question.business?.evidence, q.question.suggestion && "建议 · " + q.question.suggestion].filter(Boolean).join("\n") } },
        { tag: "action", actions: q.question.options.map(option => ({ tag: "button", text: { tag: "plain_text", content: option.label },
          value: { questionId: q.id, optionId: option.id } })) },
      ]),
    },
  };
}

function reviewCard(items: ReviewItem[], origin: string) {
  return {
    config: { wide_screen_mode: true },
    header: { template: "orange", title: { tag: "plain_text", content: "待审核 · " + items.length + " 项" } },
    elements: items.flatMap((item, index) => [
      { tag: "div", text: { tag: "plain_text", content: (index + 1) + ". " + reviewText(item, origin) } },
      { tag: "action", actions: [
        { tag: "button", text: { tag: "plain_text", content: "看材料" }, url: item.links[0] ?? origin + "/tasks/" + item.taskId },
        ...(item.kind === "publish_result" ? [] : [{ tag: "button", text: { tag: "plain_text", content: item.kind === "production" ? "批准整批合入生产" : "批准" }, value: { reviewIndex: String(index + 1) } }]),
      ] },
    ]),
  };
}

async function reviewReply(input: TurnInput, scope: ManagerScope, previous: PreviousTurn[]): Promise<TurnResult> {
  const { db, binding, chatId, parentId, text, job } = input;
  const saved = await db.prepare("SELECT review FROM feishu_manager_turns WHERE id=?").bind(job.id).first<{ review: ReviewItem[] | null }>();
  const referenced = parentId && await db.prepare(`SELECT t.review FROM feishu_jobs j JOIN feishu_manager_turns t ON j.dedupe_key=t.id || ':reply'
    WHERE t.binding_id=? AND t.chat_id=? AND j.remote_message_id=?`).bind(binding.id, chatId, parentId).first<{ review: ReviewItem[] | null }>();
  const list = saved?.review ?? (parentId ? referenced && referenced.review : previous.find(turn => turn.review?.length)?.review);
  const invalid = { reply: "请引用待审核清单，说明哪些项通过、哪些项返工。可以回复「前两项通过，第三项补测旧账号」。" };
  if (!list) return invalid;
  const operations = new Map<number, string | null>();
  for (const instruction of splitReviewInstruction(text)) {
    const indices = approvalSelection(instruction.kind === "revise" ? "第" + instruction.ordinal + "项通过" : instruction.text, list.length);
    if (!indices || indices.some(index => operations.has(index))) return invalid;
    for (const index of indices) operations.set(index, instruction.kind === "revise" ? instruction.detail : null);
  }
  await db.prepare("UPDATE feishu_manager_turns SET review=?::jsonb WHERE id=? AND review IS NULL")
    .bind(JSON.stringify(list), job.id).run();
  const results = [];
  for (const [index, detail] of operations) {
    const item = list[index];
    let outcome: string;
    if (detail === null) outcome = await approveReview(db, scope, item);
    else {
      const [task] = await managerTasks(db, scope, { taskId: item.taskId });
      if (!task || task.round !== item.round) outcome = "任务或权限已变化";
      else if (item.release) outcome = "这是一个共享发布批次，请指出要返工的任务名。";
      else {
        const { sendTaskReply } = await import("../../task-conversation.ts");
        const sent = await sendTaskReply(task.id, detail, "manager:" + job.id + ":" + index);
        outcome = sent.ok ? replyOutcome(sent, "修改意见已送入原会话收件箱") : sent.error;
      }
    }
    results.push((index + 1) + ". " + item.title + " · " + outcome);
  }
  return { reply: results.join("\n") };
}

async function executeCommand(input: TurnInput, scope: ManagerScope, command: ManagerCommand | null, projectIds: Set<string>): Promise<TurnResult> {
  const { db, binding, job, userId, chatId, messageId, group, text, origin } = input;
  if (command && "projectId" in command && command.projectId && !scope.projectId && projectIds.has(command.projectId)) scope.projectId = command.projectId;
  switch (command?.intent) {
    case "investigate": {
      const projectId = command.projectId ?? scope.projectId ?? (projectIds.size === 1 ? [...projectIds][0] : undefined);
      if (!projectId || !projectIds.has(projectId) || (group && scope.projectId !== projectId)) {
        return { reply: "你想和哪个项目的 agent 聊？请告诉我项目名。" };
      }
      return { reply: await queueProjectInquiry(input, projectId) };
    }
    case "reviews": {
      const review = await reviewItems(db, scope);
      const reply = review.length ? review.map((item, index) => (index + 1) + ". " + reviewText(item, origin)).join("\n\n") +
        "\n\n看过材料后，可以回复「前两项通过」或「批准 1、3」。生产项按整批批准。" : "目前没有可以审核的改动。";
      return { review, reply };
    }
    case "progress": {
      const tasks = await managerTasks(db, scope, { filter: "progress" });
      return { reply: tasks.length ? tasks.map(taskLine).join("\n") : "目前没有进行中的工作。" };
    }
    case "questions": {
      const questions = await listHumanQuestions(db, scope.spaceId, scope.projectId, userId);
      const scoped = group ? questions.filter(q => !q.machineId || q.machineShared) : questions;
      const visible = scoped.slice(0, 8);
      const response = visible.map(q => q.projectName + " · " + q.question.question + "\n" + origin + "/tasks/" + q.taskId);
      return { reply: response.length ? response.join("\n\n") : "目前没有智能体在等你回答。", questionList: visible.length ? questionList(visible) : undefined };
    }
    case "notifications": return { reply: await saveNotificationPreference(input, scope, command.mode, command.hour) };
    case "release": return { reply: await publishedVersions(db, scope, origin, command.sha) };
    case "create": {
      if (command.tasks.some(task => !projectIds.has(task.projectId) || (group && scope.projectId !== task.projectId)))
        return { reply: "请确认要交办的目标和项目。" };
      const { submitFeedback } = await import("../../batch.ts");
      const results = [];
      const existing: { taskId: string; round: number }[] = [];
      const linked = command.tasks.some(task => task.after?.length);
      const evidence = await quotedEvidence(input);
      for (const [i, task] of command.tasks.entries()) {
        const dependencies = (task.after ?? []).map(index => existing[index]);
        if (dependencies.some(dep => !dep)) return { reply: "前置任务未建成，后续工作未分派。\n" + results.join("\n") };
        const result = await submitFeedback({ projectId: task.projectId, title: task.title, body: withEvidence(task.body, evidence), agent: task.agent,
          dependencies, mergeable: !linked, actorId: userId, source: "feishu", sourceRef: { bindingId: binding.id, messageId, chatId, userId }, idempotencyKey: "manager:" + job.id + ":" + i });
        await db.prepare("INSERT INTO feedback_subscriptions(feedback_id,binding_id,chat_id,message_id,chat_type) VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING")
          .bind(result.feedback.id, binding.id, chatId, messageId, group ? "group" : "p2p").run();
        if (result.task) existing[i] = { taskId: result.task.id, round: result.task.round };
        results.push(result.task ? (dependencies.length ? "已排队，等前置任务发布后开始「" : "已交办「") + result.task.title + "」\n" + origin + "/tasks/" + result.task.id : "已收到「" + task.title + "」，正在等待进入执行批次。");
      }
      return { reply: results.join("\n\n") };
    }
    case "original": case "decision_history": case "inspect": case "reply": case "watch": case "urgent": case "normal": case "cancel": case "pause": case "resume": {
      const [task] = await managerTasks(db, scope, { taskId: command.taskId });
      if (!task) return { reply: "找不到这项工作，或者当前会话无权处理。" };
      if (command.intent === "original" || command.intent === "decision_history") return { reply: await readManagerTaskHistory(db, task, command.intent) };
      if (command.intent === "inspect") return {
        reply: [taskLine(task), task.previewResult && "预览验证 · " + task.previewResult.slice(-1500),
          task.productionResult && "生产验证 · " + task.productionResult.slice(-1500), task.productionSha && "生产提交 · " + task.productionSha.slice(0, 8),
          task.previewUrl && "预览 · " + task.previewUrl, task.planUrl, task.prUrl, origin + "/tasks/" + task.id].filter(Boolean).join("\n"),
      };
      if (command.intent === "reply") {
        const { sendTaskReply } = await import("../../task-conversation.ts");
        const result = await sendTaskReply(task.id, command.text!, "manager:" + job.id);
        return { reply: result.ok ? replyOutcome(result, "已送入「" + task.title + "」的会话收件箱。") : result.error };
      }
      if (command.intent === "watch") {
        await db.prepare(`INSERT INTO feishu_release_watches(binding_id,task_id,round,user_id,chat_id,message_id,in_thread) VALUES(?,?,?,?,?,?,?)
          ON CONFLICT(binding_id,task_id,round,user_id) DO UPDATE SET chat_id=EXCLUDED.chat_id,message_id=EXCLUDED.message_id,in_thread=EXCLUDED.in_thread WHERE feishu_release_watches.fulfilled_at IS NULL`)
          .bind(binding.id, task.id, task.round, userId, chatId, messageId, group).run();
        return { reply: "我会在这里告诉你「" + task.title + "」当前轮次的发布结果。" };
      }
      if (command.intent === "pause" || command.intent === "resume") {
        const { setTaskPaused } = await import("../../task-conversation.ts");
        const result = await setTaskPaused(task.id, task.round, command.intent === "pause", "manager:" + job.id);
        return { reply: result.ok ? (command.intent === "pause" ? "已暂停「" + task.title + "」，守护进程将在下一次心跳时停止本轮。" : "已解除暂停，等待原机器接续「" + task.title + "」。") : result.error };
      }
      if (command.intent === "cancel") {
        const { cancelTask } = await import("../../daemon-api.ts");
        const result = await cancelTask(task.id, command.text ?? text);
        return { reply: result.ok ? "已取消「" + task.title + "」。" : result.error ?? "取消未生效。" };
      }
      const result = await db.prepare("UPDATE tasks SET priority=? WHERE id=? AND round=?").bind(command.intent, task.id, task.round).run();
      return { reply: result.meta.changes ? "已将「" + task.title + "」调整为" + (command.intent === "urgent" ? "优先" : "普通") + "。" : "任务已进入新一轮，请重新查看。" };
    }
    default: return { reply: "我可以列出工作进度、找待审核改动，或接收明确的交办。可以说「列出待审核」或「创建任务：具体需求」。" };
  }
}

/** 任务正文总长度的上限，与网页编辑任务时一致。依据按剩余空间裁剪，需求说明永远完整保留。 */
const TASK_BODY_LIMIT = 20000;
const EVIDENCE_HEADING = "\n\n## 依据：用户引用的原文\n以下是创建任务时用户引用的内容，需求以上面的说明为准，这里是分析和证据。\n\n";
const EVIDENCE_CLIPPED = "\n…（原文过长，后面的部分已省略，可回到飞书对话查看）";

/**
 * 用户引用一条消息说「根据这个回答创建任务」时，被引用的原文必须随任务一起交给执行的 agent。
 * 不能指望模型把它抄进正文：它倾向于概括成「根据上一轮分析」，结论本身就丢了。
 * 返回被引用的原文；没有引用时返回 undefined。
 */
async function quotedEvidence(input: TurnInput): Promise<string | undefined> {
  const material = input.material?.trim();
  if (material) return material;
  if (!input.parentId) return;
  // 飞书读不到引用内容时，回退到 Loop 自己保存的项目 agent 答复（回复的飞书消息号对得上）。
  const row = await input.db.prepare(`SELECT i.answer FROM feishu_project_inquiries i
    JOIN feishu_manager_turns t ON t.id=i.turn_id
    JOIN feishu_jobs j ON j.dedupe_key='project-inquiry:'||i.turn_id AND j.binding_id=t.binding_id
    WHERE t.binding_id=? AND t.chat_id=? AND j.remote_message_id=? AND i.answer IS NOT NULL`)
    .bind(input.binding.id, input.chatId, input.parentId).first<{ answer: string }>();
  return row?.answer?.trim() || undefined;
}

export function withEvidence(body: string, evidence: string | undefined): string {
  if (!evidence) return body;
  // 模型已经把原文完整放进正文时不重复附。
  if (body.includes(evidence.slice(0, 200)) && body.length >= evidence.length) return body;
  const room = TASK_BODY_LIMIT - body.length - EVIDENCE_HEADING.length;
  if (room <= EVIDENCE_CLIPPED.length) return body;
  const clipped = evidence.length > room ? evidence.slice(0, room - EVIDENCE_CLIPPED.length) + EVIDENCE_CLIPPED : evidence;
  return body + EVIDENCE_HEADING + clipped;
}

/** 发给任务的消息落到哪里：预览阶段的意见会让任务回到开发，要明确告诉用户，不要说成「送入收件箱」。 */
function replyOutcome(result: { deferred?: boolean; feedback?: boolean }, normal: string) {
  if (result.feedback) return "已收到修改意见，任务几秒后回到开发，改完会重新部署预览，再等你确认合入 main。";
  if (result.deferred) return "已记录，当前发布结束后交回原智能体。";
  return normal;
}

export async function managerTurn(input: TurnInput): Promise<void> {
  const { db, binding, job, userId, chatId, messageId, group, text } = input;
  const scope: ManagerScope = { spaceId: binding.space_id, userId, group, projectId: input.projectId };
  const topic = group ? input.rootId ?? input.parentId ?? messageId : "private";
  await db.prepare("INSERT INTO feishu_manager_turns(id,binding_id,chat_id,topic_id,user_id,message,created_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT DO NOTHING")
    .bind(job.id, binding.id, chatId, topic, userId, input.material ? text + "\n" + input.material : text, Date.now()).run();
  const saved = await db.prepare("SELECT reply,command,review,card FROM feishu_manager_turns WHERE id=?").bind(job.id).first<{ reply: string | null; command: unknown; review: ReviewItem[] | null; card: QuestionList | null }>();
  const send = (reply: string, review?: ReviewItem[] | null, savedList?: QuestionList | null) => enqueueReply(db, binding.id, messageId, chatId, reply, job.id + ":reply", {
    replyInThread: group, ...(review?.length ? { card: reviewCard(review, input.origin) } : {}),
    ...(savedList ? { card: savedList.card, questionIds: savedList.ids } : {}),
  });
  if (saved?.reply) { await send(saved.reply, saved.review, saved.card); return; }
  const previous = (await db.prepare(`SELECT t.message,t.reply,t.review,i.project_id AS "projectId" FROM feishu_manager_turns t
    LEFT JOIN feishu_project_inquiries i ON i.turn_id=t.id
    WHERE t.binding_id=? AND t.chat_id=? AND t.topic_id=? AND t.user_id=? AND t.reply IS NOT NULL AND t.id<>?
    ORDER BY t.created_at DESC LIMIT 12`).bind(binding.id, chatId, topic, userId, job.id).all<PreviousTurn>()).results;
  let result: TurnResult;
  if (isApproval(text)) {
    result = await reviewReply(input, scope, previous);
  } else {
    const projects = (await db.prepare(`SELECT p.id,p.name,p.github_repo AS repo FROM projects p WHERE p.space_id=? AND p.archived_at IS NULL AND ${projectAccessSql("p")}
      ${scope.projectId ? "AND p.id=?" : ""} ORDER BY p.name LIMIT 100`)
      .bind(scope.spaceId, userId, ...(scope.projectId ? [scope.projectId] : [])).all<{ id: string; name: string; repo: string | null }>()).results;
    const named = projects.filter(p => text.includes(p.name));
    const referenced = await projectFromInquiryReply(input);
    if (!scope.projectId && named.length === 1) scope.projectId = named[0].id;
    if (!scope.projectId && named.length === 0 && referenced && projects.some(p => p.id === referenced)) scope.projectId = referenced;
    const builtin: ManagerCommand | null = /^(?:列出)?(?:待审核|能批的|等我看|等我批)[？?。]?$/.test(text) ? { intent: "reviews" }
      : /^(?:我的待处理|有什么等我[？?]?|待我处理)$/.test(text) ? { intent: "questions" }
      : /^(?:最近|最新)(?:的)?(?:发布|上线版本)[？?]?$/.test(text) ? { intent: "release" }
      : /^(?:现在|目前|团队)?(?:工作进度|项目进度|有哪些在跑|谁在忙什么)[？?]?$/.test(text) ? { intent: "progress" }
      : null;
    let command = builtin ?? parseManagerCommand(saved?.command);
    if (!command) {
      const tasks = await managerTasks(db, scope);
      const agents = (await db.prepare(`SELECT DISTINCT ma.kind FROM machine_agents ma JOIN project_machines b ON b.machine_id=ma.machine_id
        JOIN projects p ON p.id=b.project_id JOIN machines m ON m.id=b.machine_id
        LEFT JOIN space_machines sm ON sm.space_id=p.space_id AND sm.machine_id=m.id
        WHERE p.space_id=? AND ma.acp=1 AND ma.installed=1 AND (sm.shared=1 OR (NOT ? AND m.owner_user_id=?))`)
        .bind(scope.spaceId, group, userId).all<{ kind: string }>()).results.map(agent => agent.kind);
      command = await understandManagerMessage({ currentMessage: text, quotedMaterial: input.material, projects, agents,
        tasks: tasks.map(task => ({ id: task.id, summary: taskLine(task), round: task.round, productionSha: task.productionSha })),
        history: previous.slice(0, 6).reverse().map(turn => ({ user: turn.message.slice(0, 2000), loop: turn.reply.slice(0, 6000), projectId: turn.projectId })),
      });
    }
    if (command && !saved?.command) await db.prepare("UPDATE feishu_manager_turns SET command=?::jsonb WHERE id=?").bind(JSON.stringify(command), job.id).run();
    result = await executeCommand(input, scope, command, new Set(projects.map(p => p.id)));
  }
  await db.prepare("UPDATE feishu_manager_turns SET reply=?,review=?::jsonb,card=?::jsonb WHERE id=?")
    .bind(result.reply, result.review ? JSON.stringify(result.review) : null, result.questionList ? JSON.stringify(result.questionList) : null, job.id).run();
  await send(result.reply, result.review, result.questionList);
}
