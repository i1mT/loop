import type { Db } from "../../pg.ts";
import { canAnswerQuestion, getHumanQuestion, respondToHumanQuestion, type HumanQuestion } from "../../human-questions.ts";
import type { Binding } from "../bindings.ts";
import { enqueue, enqueueReply } from "./store.ts";

export interface QuestionAction {
  operator?: { open_id?: string };
  action?: { value?: { questionId?: string; optionId?: string; reviewIndex?: string } };
  context?: { open_message_id?: string; open_chat_id?: string };
}

export function linkedUser(db: Db, binding: Binding, openId: string) {
  return db.prepare(
    'SELECT i.user_id FROM feishu_identities i JOIN "user" u ON u.id=i.user_id WHERE i.binding_id=? AND i.open_id=? AND (u.role=\'super\' OR EXISTS(SELECT 1 FROM space_members m WHERE m.user_id=i.user_id AND m.space_id=?))',
  ).bind(binding.id, openId, binding.space_id).first<{ user_id: string }>();
}

function questionCard(q: HumanQuestion, origin: string) {
  const { question, business, options, suggestion } = q.question;
  const open = q.active && q.answer === null;
  const plain = (content: string) => ({ tag: "div", text: { tag: "plain_text", content } });
  const status = q.answer !== null ? (q.deliveredAt ? "原会话已处理" : q.active ? "已记录决定，等待原会话接续" : "已记录决定，任务已进入其他阶段") : "题目已过期";
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: { template: open ? "orange" : "grey", title: { tag: "plain_text", content: "智能体提问 · " + q.projectName } },
    elements: [plain(q.title + "\n" + question),
      ...(business?.evidence ? [plain(business.evidence)] : []),
      ...(suggestion ? [plain("建议 · " + suggestion)] : []),
      ...(open ? [plain(options.map((o, i) => (i + 1) + ". " + o.label + (o.consequence ? " — " + o.consequence : "")).join("\n")),
        plain("可点选项，也可引用本卡回复。以「追问」开头可让智能体调查后回来。"),
        { tag: "action", actions: options.map((o, i) => ({ tag: "button", type: "default", text: { tag: "plain_text", content: (i + 1) + ". " + o.label }, value: { questionId: q.id, optionId: o.id } })) },
      ] : [plain([status, q.answer].filter(Boolean).join("\n"))]),
      { tag: "action", actions: [{ tag: "button", text: { tag: "plain_text", content: "查看原会话" }, url: origin + "/tasks/" + q.taskId }] },
    ],
  };
}

type Destination = { bindingId: string; chatId: string; messageId?: string; openId?: boolean };

/** 优先发回需求来源。群聊只发送共享机器的提问，私聊以关联账号的权限为准。 */
async function destinations(db: Db, q: HumanQuestion): Promise<Destination[]> {
  const rows = (await db.prepare(
    'SELECT s.binding_id AS "bindingId",s.chat_id AS "chatId",s.message_id AS "messageId",s.chat_type AS "chatType",f.source_ref AS "sourceRef" ' +
    'FROM feedback_subscriptions s JOIN feedbacks f ON f.id=s.feedback_id JOIN space_feishu_bindings b ON b.id=s.binding_id ' +
    'WHERE f.task_id=? AND b.space_id=? AND b.enabled=1 ORDER BY f.created_at',
  ).bind(q.taskId, q.spaceId).all<Destination & { chatType: string; sourceRef: string | null }>()).results;
  const shared = !q.machineId || !!await db.prepare("SELECT 1 FROM space_machines WHERE machine_id=? AND space_id=? AND shared=1").bind(q.machineId, q.spaceId).first();
  const selected = new Map<string, Destination>();
  for (const row of rows) {
    if (row.chatType === "group") {
      if (!shared || !await db.prepare("SELECT 1 FROM feishu_chat_routes WHERE binding_id=? AND chat_id=? AND project_id=? AND enabled=1").bind(row.bindingId, row.chatId, q.projectId).first()) continue;
    } else {
      const userId = row.sourceRef && (JSON.parse(row.sourceRef) as { userId?: string }).userId;
      if (!userId || !await canAnswerQuestion(db, q, userId, q.spaceId)) continue;
    }
    const key = row.bindingId + ":" + row.chatId;
    if (!selected.has(key)) selected.set(key, row);
  }
  if (selected.size) return [...selected.values()];
  const users = (await db.prepare(
    'SELECT i.binding_id AS "bindingId",i.open_id AS "chatId",i.user_id AS "userId" FROM feishu_identities i ' +
    'JOIN space_feishu_bindings b ON b.id=i.binding_id JOIN space_members sm ON sm.space_id=b.space_id AND sm.user_id=i.user_id ' +
    'LEFT JOIN machines m ON m.id=? WHERE b.space_id=? AND b.enabled=1 ' +
    "ORDER BY CASE WHEN m.owner_user_id=i.user_id THEN 0 WHEN sm.role='owner' THEN 1 ELSE 2 END, i.user_id",
  ).bind(q.machineId, q.spaceId).all<Destination & { userId: string }>()).results;
  for (const row of users) if (await canAnswerQuestion(db, q, row.userId, q.spaceId)) return [{ ...row, openId: true }];
  return [];
}

export async function scanQuestionCards(db: Db, origin: string) {
  const rows = (await db.prepare(
    "SELECT q.id FROM human_questions q JOIN tasks t ON t.id=q.task_id JOIN projects p ON p.id=t.project_id " +
    "WHERE q.answer IS NULL AND t.round=q.round AND t.stage='needs_you' AND t.archived_at IS NULL " +
    "AND EXISTS(SELECT 1 FROM space_feishu_bindings b WHERE b.space_id=p.space_id AND b.enabled=1) " +
    "AND NOT EXISTS(SELECT 1 FROM feishu_jobs j WHERE j.dedupe_key='question:' || q.id || ':notice') " +
    'ORDER BY q.created_at DESC LIMIT 100',
  ).all<{ id: string }>()).results;
  for (const { id } of rows) {
    const q = await getHumanQuestion(db, id);
    if (!q?.active || q.answer !== null) continue;
    for (const target of await destinations(db, q)) {
      await enqueue(db, target.bindingId, "question-card", "question:" + id + ":notice", {
        ...target, questionId: id, taskId: q.taskId, round: q.round,
        text: q.question.question, card: questionCard(q, origin), replyInThread: !target.openId,
      });
      break; // 同一道题只主动打扰一次，其他有权限的成员可以从待处理列表打开它。
    }
  }
  const updates = (await db.prepare(
    "SELECT j.remote_message_id AS message_id,j.binding_id,q.id,i.delivered_at " +
    "FROM feishu_jobs j JOIN human_questions q ON j.dedupe_key='question:' || q.id || ':notice' " +
    "JOIN tasks t ON t.id=q.task_id LEFT JOIN inbox i ON i.id=q.reply_inbox_id " +
    "WHERE j.remote_message_id IS NOT NULL AND (q.answer IS NOT NULL OR t.round<>q.round OR t.archived_at IS NOT NULL OR t.stage NOT IN ('running','needs_you')) " +
    "AND NOT EXISTS(SELECT 1 FROM feishu_jobs u WHERE u.dedupe_key='question-update:' || q.id || ':' || COALESCE(i.delivered_at::text,'pending')) LIMIT 60",
  ).all<{ message_id: string; binding_id: string; id: string; delivered_at: number | null }>()).results;
  for (const row of updates) {
    const q = await getHumanQuestion(db, row.id);
    if (q) await enqueue(db, row.binding_id, "question-update", "question-update:" + q.id + ":" + (row.delivered_at ?? "pending"), { messageId: row.message_id, questionId: q.id });
  }
}

export async function cardForUpdate(db: Db, id: string, origin: string) {
  const q = await getHumanQuestion(db, id);
  return q ? questionCard(q, origin) : null;
}

export async function processQuestionAction(db: Db, binding: Binding, event: QuestionAction, key: string) {
  const openId = event.operator?.open_id;
  const { questionId, optionId } = event.action?.value ?? {};
  const { open_message_id: messageId, open_chat_id: chatId } = event.context ?? {};
  if (!openId || !questionId || !optionId || !messageId || !chatId) return;
  const matched = await questionForMessage(db, binding.id, [messageId]);
  if (matched !== questionId) {
    const list = await db.prepare("SELECT payload FROM feishu_jobs WHERE binding_id=? AND kind='reply' AND remote_message_id=?")
      .bind(binding.id, messageId).first<{ payload: string }>();
    if (!list || !(JSON.parse(list.payload) as { questionIds?: string[] }).questionIds?.includes(questionId)) return;
  }
  const user = await linkedUser(db, binding, openId);
  const q = user && await getHumanQuestion(db, questionId);
  if (q && user && !await canAnswerQuestion(db, q, user.user_id, binding.space_id)) {
    await enqueueReply(db, binding.id, messageId, chatId, "你没有处理这道题的权限。", key + ":reply");
    return;
  }
  const result = q && user && await respondToHumanQuestion(db, q, user.user_id, binding.space_id, { kind: "choose", optionId }, key);
  const reply = result?.ok ? "已记录决定，原会话处理后会更新卡片。" : result?.error ?? "请先在 Loop 关联账号。";
  await enqueueReply(db, binding.id, messageId, chatId, reply, key + ":reply");
}

export async function questionForMessage(db: Db, bindingId: string, ids: string[]) {
  if (!ids.length) return null;
  const rows = (await db.prepare("SELECT payload,remote_message_id FROM feishu_jobs WHERE binding_id=? AND (kind='question-card' OR dedupe_key LIKE 'question-followup:%') AND remote_message_id IN (" + ids.map(() => "?").join(",") + ")")
    .bind(bindingId, ...ids).all<{ payload: string; remote_message_id: string }>()).results;
  for (const id of ids) {
    const row = rows.find(item => item.remote_message_id === id);
    if (row) return (JSON.parse(row.payload) as { questionId: string }).questionId;
  }
  return null;
}

export function interpretQuestionReply(question: HumanQuestion, text: string) {
  const match = /^(?:选择?|第)\s*([1-6一二两三四五六])(?:个|项)?(?=$|[\s，。,、；;：:]|但)/.exec(text);
  const index = match ? (Number(match[1]) || "一二三四五六".indexOf(match[1].replace("两", "二")) + 1) - 1 : -1;
  const option = question.question.options[index] ?? question.question.options.find(o => o.label === text);
  if (option) return { kind: "choose" as const, optionId: option.id, text: match ? text : undefined };
  return /^追问[：:\s]/.test(text) || /[？?]$/.test(text) || /^(?:为什么|为何|能否|能不能|是否|有没有|请问|有多少|想了解)/.test(text)
    ? { kind: "clarify" as const, text: text.replace(/^追问[：:\s]+/, "") }
    : { kind: "answer" as const, text };
}
