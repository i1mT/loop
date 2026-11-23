import type { NeedsYouRequest } from "@loop/core";
import type { Db } from "./pg.ts";
import { canUseProject } from "./routing/access.ts";
import { canUseMachine } from "./machine-access/policy.ts";

export interface HumanQuestion {
  id: string;
  taskId: string;
  sessionId: string;
  round: number;
  projectId: string;
  spaceId: string;
  machineId: string | null;
  machineShared: boolean;
  title: string;
  projectName: string;
  question: NeedsYouRequest;
  answer: string | null;
  acceptedBy: string | null;
  deliveredAt: number | null;
  active: boolean;
}
type QuestionRow = Omit<HumanQuestion, "question"> & { payload: string };
const active = `t.round=q.round AND t.archived_at IS NULL AND t.stage IN ('running','needs_you')`;
const query = `SELECT q.id,q.task_id AS "taskId",q.session_id AS "sessionId",q.round,t.project_id AS "projectId",
  p.space_id AS "spaceId",t.machine_id AS "machineId",t.title,p.name AS "projectName",q.payload,
  EXISTS(SELECT 1 FROM space_machines sm WHERE sm.machine_id=t.machine_id AND sm.space_id=p.space_id AND sm.shared=1) AS "machineShared",
  q.answer,q.accepted_by AS "acceptedBy",i.delivered_at AS "deliveredAt",(${active}) AS active
  FROM human_questions q JOIN tasks t ON t.id=q.task_id JOIN projects p ON p.id=t.project_id
  LEFT JOIN inbox i ON i.id=q.reply_inbox_id`;

function fromRow({ payload, ...row }: QuestionRow): HumanQuestion {
  return { ...row, question: JSON.parse(payload) as NeedsYouRequest };
}

export async function getHumanQuestion(db: Db, id: string): Promise<HumanQuestion | null> {
  const row = await db.prepare(query + " WHERE q.id=?").bind(id).first<QuestionRow>();
  return row ? fromRow(row) : null;
}

export async function canAnswerQuestion(db: Db, q: HumanQuestion, userId: string, spaceId: string) {
  const member = await db.prepare(`SELECT 1 FROM "user" u WHERE u.id=? AND (u.role='super' OR
    EXISTS(SELECT 1 FROM space_members m WHERE m.space_id=? AND m.user_id=u.id))`).bind(userId, spaceId).first();
  return q.spaceId === spaceId && !!member && await canUseProject(db, q.projectId, userId, spaceId) &&
    (!q.machineId || await canUseMachine(db, q.machineId, userId, spaceId));
}

/** 重试事件写入也能补齐题目。租约、会话或轮次不匹配的事件只留作历史。 */
export async function saveHumanQuestion(db: Db, taskId: string, sessionId: string, leaseId: string, daemonId: string, question: NeedsYouRequest) {
  if (!question.business || question.reason !== "agent") return;
  await db.prepare(`INSERT INTO human_questions(id,task_id,session_id,round,payload,created_at)
    SELECT ?,t.id,s.id,t.round,?,? FROM tasks t JOIN sessions s ON s.task_id=t.id
    JOIN leases l ON l.task_id=t.id WHERE t.id=? AND s.id=? AND l.id=? AND l.daemon_id=?
    AND l.released=0 AND l.expires_at>=? AND t.round=? AND t.stage IN ('running','needs_you','queued')
    ON CONFLICT DO NOTHING`)
    .bind(question.business.id, JSON.stringify(question), Date.now(), taskId, sessionId, leaseId, daemonId,
      Date.now(), question.business.round).run();
}

export async function listHumanQuestions(db: Db, spaceId: string, projectId: string | null, userId: string) {
  const rows = (await db.prepare(query + ` WHERE p.space_id=? AND ${active} AND q.answer IS NULL` +
    (projectId ? " AND p.id=?" : "") + " ORDER BY q.created_at LIMIT 100")
    .bind(spaceId, ...(projectId ? [projectId] : [])).all<QuestionRow>()).results;
  const questions = rows.map(fromRow);
  const allowed = await Promise.all(questions.map(q => canAnswerQuestion(db, q, userId, spaceId)));
  return questions.filter((_, i) => allowed[i]);
}

export async function taskHumanQuestions(db: Db, taskId: string, round: number) {
  return (await db.prepare(query + " WHERE q.task_id=? AND q.round=? ORDER BY q.created_at DESC LIMIT 20")
    .bind(taskId, round).all<QuestionRow>()).results.map(fromRow);
}

export type HumanResponse = { kind: "choose"; optionId: string; text?: string } |
  { kind: "answer" | "clarify"; text: string };

/** 任务与题目一同加锁。并发作答只写入一份决定，追问保留原题。 */
export async function respondToHumanQuestion(db: Db, q: HumanQuestion, userId: string, spaceId: string, response: HumanResponse, key: string) {
  if (!await canAnswerQuestion(db, q, userId, spaceId)) return { ok: false, error: "你没有处理这道题的权限" } as const;
  const resolve = response.kind !== "clarify";
  const existing = await db.prepare("SELECT id FROM inbox WHERE dedupe_key=? AND request_id=?").bind(key, q.id).first();
  if (existing) return { ok: true, resolved: resolve } as const;
  if (q.answer !== null) return { ok: false, error: "这道题已回答：" + q.answer } as const;
  if (!q.active) return { ok: false, error: "这道题已过期，请查看任务最新进展" } as const;
  const text = response.text?.trim() ?? "";
  if (text.length > 12000) return { ok: false, error: "回复过长" } as const;
  const option = response.kind === "choose" ? q.question.options.find(o => o.id === response.optionId) : undefined;
  if (response.kind === "choose" ? !option : !text) return { ok: false, error: "请选择有效选项或填写答复" } as const;
  const answer = option ? [option.label, text].filter(Boolean).join("\n") : text;
  const instruction = resolve ? "收到用户的最终决定，请继续原任务。" : "这是用户的追问，上一道题仍待决定。请给出依据并结束本轮，等待作答。";
  const body = ["【Loop 人工介入】", instruction, "问题：" + q.question.question, "用户回复：", answer].join("\n");
  const row = await db.prepare(`WITH eligible AS (
      SELECT q.id,q.session_id,q.task_id FROM human_questions q JOIN tasks t ON t.id=q.task_id
      WHERE q.id=? AND q.answer IS NULL AND ${active} FOR UPDATE OF t,q
    ), entry AS (
      INSERT INTO inbox(session_id,task_id,kind,body,request_id,option_id,created_at,dedupe_key)
      SELECT session_id,task_id,'message',?,id,?,?,? FROM eligible ON CONFLICT DO NOTHING RETURNING id,request_id
    ), closed AS (
      UPDATE human_questions q SET answer=?,accepted_by=?,reply_inbox_id=e.id FROM entry e
      WHERE q.id=e.request_id AND ? RETURNING q.id
    ) SELECT id FROM entry`)
    .bind(q.id, body, resolve ? "resolved" : "clarify", Date.now(), key, answer, userId, resolve).first<{ id: number }>();
  if (row || await db.prepare("SELECT id FROM inbox WHERE dedupe_key=? AND request_id=?").bind(key, q.id).first())
    return { ok: true, resolved: resolve } as const;
  return { ok: false, error: "这道题已经回答，或任务进入了新阶段" } as const;
}
