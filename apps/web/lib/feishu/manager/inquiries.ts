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

export async function queueProjectInquiry(input: TurnInput, projectId: string, question: string): Promise<string> {
  const { db, job, binding, group, messageId } = input;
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
    return "要回答这个问题得看项目代码。当前没有可以接代码调查的机器。请确认项目绑定了本地 Git 仓库，并且执行机器已升级到支持代码调查的 Loop daemon。";
  }
  return "我已把问题排给这个项目的 agent。它会查看本地仓库，查到依据后在这里回复。";
}

export async function claimProjectInquiry(db: Db, machineId: string) {
  const now = Date.now();
  return db.prepare(`WITH candidate AS (
      SELECT i.turn_id FROM feishu_project_inquiries i ${joins}
      WHERE i.machine_id=? AND i.finished_at IS NULL AND i.lease_until<=? AND ${allowed}
      ORDER BY i.created_at,i.turn_id LIMIT 1 FOR UPDATE OF i SKIP LOCKED
    ) UPDATE feishu_project_inquiries i SET lease_id=?,lease_until=? FROM candidate c WHERE i.turn_id=c.turn_id
    RETURNING i.turn_id AS id,i.lease_id AS "leaseId",i.repo_path AS "repoPath",i.agent,i.model,i.effort,i.question`)
    .bind(machineId, now, crypto.randomUUID(), now + INQUIRY_LEASE_MS).first();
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

export async function projectInquiryContext(db: Db, scope: { bindingId: string; chatId: string; topic: string; userId: string; projectId: string | null }) {
  return (await db.prepare(`SELECT p.name AS project,i.project_id AS "projectId",i.question,LEFT(i.answer,4000) AS answer,i.commit_sha AS "commitSha"
    FROM feishu_project_inquiries i ${joins}
    WHERE t.binding_id=? AND t.chat_id=? AND t.topic_id=? AND t.user_id=?
      AND i.commit_sha IS NOT NULL AND ${allowed} ${scope.projectId ? "AND i.project_id=?" : ""}
    ORDER BY i.finished_at DESC LIMIT 3`)
    .bind(scope.bindingId, scope.chatId, scope.topic, scope.userId, ...(scope.projectId ? [scope.projectId] : [])).all()).results;
}
