import type { Db } from "../../pg.ts";
import { routingLock } from "../../machine-access/policy.ts";
import { ONLINE_MS } from "../../machines.ts";
import { enqueueReply } from "../jobs/store.ts";
import type { TurnInput } from "./conversation.ts";

const INQUIRY_LEASE_MS = 180_000;

// 群聊只使用共享机器，私聊还可以使用自己的机器。挂起的请求在领取时也要适用这条规则。
const allowed = `p.archived_at IS NULL AND p.space_id=f.space_id AND f.enabled=1
  AND EXISTS(SELECT 1 FROM "user" u WHERE u.id=t.user_id AND (u.role='super' OR EXISTS(
    SELECT 1 FROM space_members sm WHERE sm.space_id=p.space_id AND sm.user_id=u.id)))
  AND (EXISTS(SELECT 1 FROM space_machines sm WHERE sm.space_id=p.space_id AND sm.machine_id=m.id AND sm.shared=1)
    OR (NOT i.in_thread AND m.owner_user_id=t.user_id))
  AND (NOT i.in_thread OR EXISTS(SELECT 1 FROM feishu_chat_routes r
    WHERE r.binding_id=f.id AND r.chat_id=t.chat_id AND r.project_id=p.id AND r.enabled=1))`;
const joins = `JOIN feishu_manager_turns t ON t.id=i.turn_id JOIN space_feishu_bindings f ON f.id=t.binding_id
  JOIN projects p ON p.id=i.project_id JOIN machines m ON m.id=i.machine_id
  JOIN project_machines b ON b.project_id=p.id AND b.machine_id=m.id AND b.local_path=i.repo_path`;

export async function projectFromInquiryReply(input: TurnInput): Promise<string | undefined> {
  if (!input.parentId) return;
  const row = await input.db.prepare(`SELECT i.project_id FROM feishu_project_inquiries i
    JOIN feishu_manager_turns t ON t.id=i.turn_id
    JOIN feishu_jobs j ON j.dedupe_key='project-inquiry:'||i.turn_id AND j.binding_id=t.binding_id
    WHERE t.binding_id=? AND t.chat_id=? AND j.remote_message_id=?`)
    .bind(input.binding.id, input.chatId, input.parentId).first<{ project_id: string }>();
  return row?.project_id;
}

export async function queueProjectInquiry(input: TurnInput, projectId: string): Promise<string> {
  const { db, job, binding, group, messageId } = input;
  const question = [input.text, input.material && "用户引用或附带的材料\n" + input.material]
    .filter(Boolean).join("\n\n").slice(0, 8000);
  const at = Date.now();
  const result = await db.batchReturning([
    routingLock(db),
    db.prepare(`INSERT INTO feishu_project_inquiries(turn_id,project_id,machine_id,repo_path,agent,model,effort,question,source_message_id,in_thread,created_at)
      SELECT t.id,p.id,m.id,b.local_path,a.kind,COALESCE(b.model,a.default_model),COALESCE(b.effort,a.default_effort),?,?,?,?
      FROM feishu_manager_turns t JOIN space_feishu_bindings f ON f.id=t.binding_id
      JOIN projects p ON p.space_id=f.space_id JOIN project_machines b ON b.project_id=p.id
      JOIN machines m ON m.id=b.machine_id JOIN machine_agents a ON a.machine_id=m.id AND a.kind=COALESCE(b.agent,p.agent)
      WHERE t.id=? AND f.id=? AND p.id=? AND f.enabled=1 AND p.archived_at IS NULL
        AND b.local_path IS NOT NULL AND b.local_path<>'' AND a.installed=1 AND a.acp=1
        AND m.capabilities->>'projectInquiry'='true'
        AND (EXISTS(SELECT 1 FROM space_machines sm WHERE sm.space_id=p.space_id AND sm.machine_id=m.id AND sm.shared=1)
          OR (NOT ? AND m.owner_user_id=t.user_id))
      ORDER BY (m.last_seen>=?) DESC, b.position, m.id LIMIT 1 ON CONFLICT DO NOTHING RETURNING turn_id`)
      .bind(question, messageId, group, at, job.id, binding.id, projectId, group, at - ONLINE_MS),
  ]);
  if (!result[1].rowCount && !await db.prepare("SELECT turn_id FROM feishu_project_inquiries WHERE turn_id=?").bind(job.id).first()) {
    return "当前没有机器可以接这个项目的问题。请确认项目已绑定本地 Git 仓库，且执行机器上的 Loop daemon 已升级到支持项目问答的版本。";
  }
  return "我已把问题转给这个项目的 agent。它会在这里回复。";
}

export async function claimProjectInquiry(db: Db, machineId: string) {
  const now = Date.now();
  const inquiry = await db.prepare(`WITH candidate AS (
      SELECT i.turn_id FROM feishu_project_inquiries i ${joins}
      WHERE i.machine_id=? AND i.finished_at IS NULL AND i.lease_until<=? AND ${allowed}
      ORDER BY i.created_at,i.turn_id LIMIT 1 FOR UPDATE OF i SKIP LOCKED
    ) UPDATE feishu_project_inquiries i SET lease_id=?,lease_until=? FROM candidate c WHERE i.turn_id=c.turn_id
    RETURNING i.turn_id AS id,i.lease_id AS "leaseId",i.repo_path AS "repoPath",i.agent,i.model,i.effort,i.question`)
    .bind(machineId, now, crypto.randomUUID(), now + INQUIRY_LEASE_MS)
    .first<{ id: string; leaseId: string; repoPath: string; agent: string; model: string | null; effort: string | null; question: string }>();
  if (!inquiry) return null;
  const context = await priorInquiryAnswers(db, inquiry.id);
  if (!context.length) return inquiry;
  // 原问题保持在前。上一轮的 agent 答复随问题给执行机，兼容只读 question 字段的 daemon。
  const previous = context.map(item => [
    "所查提交 " + item.commitSha, "用户的问题\n" + item.question, "项目 agent 的答复\n" + item.answer,
  ].join("\n")).join("\n\n");
  return { ...inquiry, question: inquiry.question + "\n\n同一话题中项目 agent 已给出的答复\n" + previous };
}

export async function finishProjectInquiry(db: Db, input: { id: string; leaseId: string; daemonId: string; answer: string; commitSha: string | null }) {
  const now = Date.now();
  const result = await db.prepare(`WITH candidate AS (
      SELECT i.turn_id FROM feishu_project_inquiries i ${joins}
      WHERE i.turn_id=? AND i.machine_id=? AND i.lease_id=? AND i.lease_until>? AND i.finished_at IS NULL AND ${allowed}
      FOR UPDATE OF i
    ) UPDATE feishu_project_inquiries i SET answer=?,commit_sha=?,finished_at=?
      FROM candidate c WHERE i.turn_id=c.turn_id RETURNING i.turn_id`)
    .bind(input.id, input.daemonId, input.leaseId, now, input.answer, input.commitSha, now).first();
  return !!result;
}

/** 同一次调查最多发这么多条进度，防止异常循环刷屏。 */
const MAX_PROGRESS_MESSAGES = 20;

/**
 * 执行机每隔一会儿报一次「还在查」，租约顺延。只有租约还属于这台机器、调查没结束时才续。
 * 返回 false 表示租约已经丢了（被别的机器接走、调查结束或权限变化），调用方应当停手。
 */
export async function heartbeatProjectInquiry(db: Db, input: { id: string; leaseId: string; daemonId: string }) {
  const now = Date.now();
  const result = await db.prepare(`WITH candidate AS (
      SELECT i.turn_id FROM feishu_project_inquiries i ${joins}
      WHERE i.turn_id=? AND i.machine_id=? AND i.lease_id=? AND i.finished_at IS NULL AND ${allowed}
      FOR UPDATE OF i
    ) UPDATE feishu_project_inquiries i SET lease_until=? FROM candidate c WHERE i.turn_id=c.turn_id RETURNING i.turn_id`)
    .bind(input.id, input.daemonId, input.leaseId, now + INQUIRY_LEASE_MS).first();
  return !!result;
}

/**
 * agent 还在工作时，把已经输出的内容摘要作为话题回复发出去，让用户知道没有卡住。
 * 租约必须仍然有效：已经被别的机器接走的调查不能再发进度。
 */
export async function reportProjectInquiryProgress(
  db: Db, input: { id: string; leaseId: string; daemonId: string; summary: string },
): Promise<{ status: "stale" | "limit" } | { status: "sent"; key: string }> {
  const now = Date.now();
  const row = await db.prepare(`SELECT i.turn_id,i.source_message_id,i.in_thread,t.binding_id,t.chat_id,p.name
    FROM feishu_project_inquiries i ${joins}
    WHERE i.turn_id=? AND i.machine_id=? AND i.lease_id=? AND i.lease_until>? AND i.finished_at IS NULL AND ${allowed}`)
    .bind(input.id, input.daemonId, input.leaseId, now).first<{
      turn_id: string; source_message_id: string; in_thread: boolean; binding_id: string; chat_id: string; name: string;
    }>();
  if (!row) return { status: "stale" };
  const sent = await db.prepare(`SELECT COUNT(*)::int AS n FROM feishu_jobs WHERE dedupe_key LIKE ?`)
    .bind("project-inquiry-progress:" + row.turn_id + ":%").first<{ n: number }>();
  const count = sent?.n ?? 0;
  if (count >= MAX_PROGRESS_MESSAGES) return { status: "limit" };
  const key = "project-inquiry-progress:" + row.turn_id + ":" + (count + 1);
  await enqueueReply(db, row.binding_id, row.source_message_id, row.chat_id,
    [row.name + " · 项目 agent 还在查", "目前的进展：" + input.summary.slice(0, 600)].join("\n\n"),
    key, { replyInThread: row.in_thread });
  return { status: "sent", key };
}

export async function scanProjectInquiryReplies(db: Db, turnId?: string) {
  const results = (await db.prepare(`SELECT i.turn_id,i.source_message_id,i.in_thread,i.answer,i.commit_sha,t.binding_id,t.chat_id,p.name
    FROM feishu_project_inquiries i ${joins}
    WHERE i.finished_at IS NOT NULL AND ${allowed} ${turnId ? "AND i.turn_id=?" : ""}
    AND NOT EXISTS(SELECT 1 FROM feishu_jobs j WHERE j.dedupe_key='project-inquiry:'||i.turn_id)
    ORDER BY i.finished_at LIMIT 30`).bind(...(turnId ? [turnId] : [])).all<{
      turn_id: string; source_message_id: string; in_thread: boolean; answer: string;
      commit_sha: string | null; binding_id: string; chat_id: string; name: string;
    }>()).results;
  for (const result of results) {
    await enqueueReply(db, result.binding_id, result.source_message_id, result.chat_id,
      [result.name + " · 项目 agent", result.answer, result.commit_sha && "所查提交 " + result.commit_sha.slice(0, 12)].filter(Boolean).join("\n\n"),
      "project-inquiry:" + result.turn_id, { replyInThread: result.in_thread });
  }
}

async function priorInquiryAnswers(db: Db, turnId: string) {
  return (await db.prepare(`SELECT LEFT(i.question,2000) AS question,LEFT(i.answer,4000) AS answer,i.commit_sha AS "commitSha"
    FROM feishu_project_inquiries i ${joins}
    JOIN feishu_project_inquiries current ON current.turn_id=? AND current.project_id=i.project_id
    JOIN feishu_manager_turns turn ON turn.id=current.turn_id AND turn.binding_id=t.binding_id
      AND turn.chat_id=t.chat_id AND turn.topic_id=t.topic_id AND turn.user_id=t.user_id
    WHERE i.created_at<current.created_at AND i.commit_sha IS NOT NULL AND ${allowed}
    ORDER BY i.finished_at DESC LIMIT 3`)
    .bind(turnId).all<{ question: string; answer: string; commitSha: string }>()).results;
}
