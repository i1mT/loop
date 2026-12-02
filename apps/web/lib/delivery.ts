import { canTransition, isDeliveryStage, type DeliveryStage, type DeliveryState, type ReleaseTask, type Stage } from "@loop/core";
import { getDb, newId, now } from "./db.ts";
import type { Db, Statement } from "./pg.ts";
import { notificationContext } from "./feishu/jobs/context.ts";

export interface DeliveryRound {
  repo: string;
  state: DeliveryState;
  next_at: number;
}

export function getDelivery(db: Db, taskId: string, round: number) {
  return db.prepare(`SELECT repo,state,next_at FROM task_delivery WHERE task_id=? AND round=?`)
    .bind(taskId, round).first<DeliveryRound>();
}

function projectLock(db: Db, taskId: string): Statement {
  return db.prepare(`SELECT pg_advisory_xact_lock(hashtextextended('delivery:' || project_id, 0)) FROM tasks WHERE id=?`).bind(taskId);
}

export interface DeliveryReport {
  daemonId: string;
  round: number;
  stage: DeliveryStage;
  next: Stage;
  state: DeliveryState;
  error?: string;
  delay?: boolean;
  repair?: string;
  repairProduction?: boolean;
}

export async function reportDelivery(leaseId: string, report: DeliveryReport): Promise<boolean> {
  if (!isDeliveryStage(report.stage) || (report.next !== report.stage && !canTransition(report.stage, report.next))) return false;
  const db = await getDb();
  const at = now();
  const lease = await db.prepare(`SELECT task_id FROM leases WHERE id=?`).bind(leaseId).first<{task_id: string}>();
  if (!lease) return false;
  const state = report.state;
  const repairProduction = report.repairProduction === true;
  const productionStage = report.stage === "production_deploy" || report.stage === "production_test";
  if (repairProduction !== (productionStage && report.next === "running") || (repairProduction && !report.repair)) return false;
  const resetTaskPr = report.next === "running" && (repairProduction || report.stage === "preview_test" || state.previewMerge === null);
  const statement = db.prepare(`WITH candidate AS (
    SELECT t.id,t.round,t.project_id,d.repo FROM tasks t JOIN task_delivery d ON d.task_id=t.id AND d.round=t.round JOIN leases l ON l.task_id=t.id
    WHERE l.id=? AND l.daemon_id=? AND l.released=0 AND l.expires_at>? AND t.round=? AND t.stage=?
      AND (NOT ? OR d.state->>'productionMerge' IS NOT NULL)
      AND (NOT ? OR d.state->>'productionMerge' IS NULL)
    FOR UPDATE OF t,d,l
  ), saved AS (
    UPDATE task_delivery d SET state=d.state || ?::jsonb,next_at=? FROM candidate c
    WHERE d.task_id=c.id AND d.round=c.round RETURNING d.task_id
  ), moved AS (
    UPDATE tasks t SET stage=?,error=?,updated_at=?,round=t.round+CASE WHEN ? THEN 1 ELSE 0 END,
      merge_sha=CASE WHEN ? THEN NULL ELSE COALESCE(?,merge_sha) END,
      merged_at=CASE WHEN ? THEN NULL WHEN ?::text IS NULL THEN merged_at ELSE ? END,
      approved_sha=CASE WHEN ? THEN NULL ELSE approved_sha END,
      head_sha=CASE WHEN ? THEN NULL ELSE head_sha END,
      pr_number=CASE WHEN ? THEN NULL ELSE pr_number END, pr_url=CASE WHEN ? THEN NULL ELSE pr_url END
    FROM candidate c WHERE t.id=c.id RETURNING t.id,t.round
  ), repair_round AS (
    INSERT INTO task_delivery(task_id,round,repo,state)
    SELECT m.id,m.round,c.repo,jsonb_build_object('repairCount',?::integer,'repairReasons',?::jsonb)
    FROM moved m JOIN candidate c ON c.id=m.id WHERE ?
  ), repair AS (
    INSERT INTO inbox(task_id,kind,body,created_at)
    SELECT id,'message',?,? FROM moved WHERE ?::text IS NOT NULL
  ), feedback AS (
    UPDATE inbox SET after_publish=0 WHERE task_id IN (SELECT id FROM moved) AND after_publish=1 AND kind='message' AND ?
  ), released AS (
    UPDATE leases SET released=1 WHERE id=? AND EXISTS(SELECT 1 FROM moved)
  ), included AS (
    UPDATE task_delivery d SET state=d.state || jsonb_build_object('productionMerge',?::text,'release',?::jsonb),next_at=0
    FROM candidate c JOIN tasks t ON t.project_id=c.project_id
    JOIN jsonb_to_recordset(?::jsonb) AS members(id text,round integer) ON members.id=t.id AND members.round=t.round
    WHERE ?::text IS NOT NULL AND d.repo=c.repo AND d.task_id=t.id AND d.round=t.round AND t.id<>c.id
      AND d.state->>'productionMerge' IS NULL
  ) SELECT id FROM moved`).bind(
    leaseId, report.daemonId, at, report.round, report.stage, repairProduction, resetTaskPr && !repairProduction,
    JSON.stringify(state), report.error ? at + 120_000 : report.delay ? at + 12_000 : 0,
    report.next, report.error?.slice(0, 3000) || null, at, repairProduction,
    repairProduction, state.productionMerge ?? null, repairProduction, state.productionMerge ?? null, at, resetTaskPr,
    report.next === "running", resetTaskPr, resetTaskPr,
    state.repairCount ?? 0, JSON.stringify(state.repairReasons ?? []), repairProduction,
    report.repair ?? null, at, report.repair ?? null, report.next === "running", leaseId,
    state.productionMerge ?? null, JSON.stringify(state.release ?? null), JSON.stringify(state.release?.tasks ?? []), state.productionMerge ?? null,
  );
  const results = await db.batchReturning([projectLock(db, lease.task_id), notificationContext(db, lease.task_id, report.error ?? ""), statement]);
  return results[2].rowCount === 1;
}

export async function deliveryCandidates(leaseId: string, daemonId: string) {
  const db = await getDb();
  return (await db.prepare(`SELECT t.id,t.title,t.round,COALESCE(d.state->>'previewMerge',d.state->>'includedPreviewMerge') AS sha,
    CASE WHEN t.stage='running' OR d.state->>'previewMerge' IS NULL THEN 'repairing'
      WHEN t.error IS NOT NULL THEN 'failed'
      WHEN d.state->>'previewPassed'='true' THEN 'passed'
      ELSE 'pending' END AS verification,
    d.state->>'previewSha' AS "testedSha"
    FROM leases l JOIN tasks origin ON origin.id=l.task_id JOIN task_delivery od ON od.task_id=origin.id AND od.round=origin.round
    JOIN tasks t ON t.project_id=origin.project_id JOIN task_delivery d ON d.task_id=t.id AND d.round=t.round AND d.repo=od.repo
    WHERE l.id=? AND l.daemon_id=? AND l.released=0 AND l.expires_at>?
    AND COALESCE(d.state->>'previewMerge',d.state->>'includedPreviewMerge') IS NOT NULL AND d.state->>'productionMerge' IS NULL
    AND t.stage IN ('running','needs_you','failed','cancelled','preview_deploy','preview_test','production_review','production_deploy')
    ORDER BY t.id`)
    .bind(leaseId, daemonId, now()).all<ReleaseTask & { sha: string }>()).results;
}

interface PipelineRetry {
  daemonId: string;
  round: number;
  branch: "dev" | "main";
  sha: string;
  runId: string;
  attempt: string;
}

export async function reservePipelineRetry(leaseId: string, request: PipelineRetry): Promise<"reserved" | "waiting" | "blocked"> {
  const { branch, sha, runId, attempt } = request;
  if ((branch !== "dev" && branch !== "main") || !/^[a-f0-9]{40,64}$/.test(sha)
    || !/^\d{1,32}$/.test(runId) || typeof attempt !== "string" || !attempt || attempt.length > 512) return "blocked";
  const db = await getDb();
  const lease = await db.prepare("SELECT task_id FROM leases WHERE id=? AND daemon_id=?").bind(leaseId, request.daemonId).first<{task_id: string}>();
  if (!lease) return "blocked";
  const at = now();
  const prefix = branch === "dev" ? "preview" : "production";
  const results = await db.batchReturning([projectLock(db, lease.task_id), db.prepare(`WITH target AS (
    SELECT t.project_id,d.repo FROM leases l JOIN tasks t ON t.id=l.task_id
    JOIN task_delivery d ON d.task_id=t.id AND d.round=t.round
    WHERE l.id=? AND l.daemon_id=? AND l.released=0 AND l.expires_at>? AND t.round=? AND t.stage=? AND t.paused_at IS NULL
    AND d.state->>(?::text)=? AND d.state->(?::text)->>'id'=? AND d.state->(?::text)->>'status' IN ('failed','cancelled')
    FOR UPDATE OF l,t,d
  ), previous AS (
    SELECT r.run_id,r.attempt,r.reserved_at FROM delivery_pipeline_retries r JOIN target t USING(project_id,repo)
    WHERE r.branch=? AND r.sha=?
  ), inserted AS (
    INSERT INTO delivery_pipeline_retries(project_id,repo,branch,sha,run_id,attempt,reserved_at)
    SELECT project_id,repo,?,?,?,?,? FROM target
    WHERE (SELECT count(*) FROM previous)<2 AND NOT EXISTS(SELECT 1 FROM previous WHERE reserved_at>?)
    ON CONFLICT DO NOTHING RETURNING 1
  ) SELECT CASE WHEN EXISTS(SELECT 1 FROM inserted) THEN 'reserved'
    WHEN EXISTS(SELECT 1 FROM previous WHERE reserved_at>?) THEN 'waiting' ELSE 'blocked' END AS status`).bind(
    leaseId, request.daemonId, at, request.round, `${prefix}_deploy`, `${prefix}Sha`, sha, `${prefix}Run`, runId, `${prefix}Run`,
    branch, sha, branch, sha, runId, attempt, at, at - 60_000, at - 60_000,
  )]);
  const status = results[1].rows[0]?.status;
  return status === "reserved" || status === "waiting" ? status : "blocked";
}

export async function previousProductionRecovery(db: Db, taskId: string, round: number) {
  return db.prepare(`SELECT round,state->>'productionMerge' AS sha,state->>'productionResult' AS result,
      state->'productionRun' AS run,state->'recovery' AS recovery
    FROM task_delivery WHERE task_id=? AND round<? AND state->>'productionMerge' IS NOT NULL ORDER BY round DESC LIMIT 1`)
    .bind(taskId, round).first<{ round: number; sha: string; result: string | null; run: DeliveryState["productionRun"]; recovery: DeliveryState["recovery"] }>();
}

export type DeliveryRetry = { action: "retry"; round: number } | { action: "resume-production"; round: number; sha: string };

// 只有生产故障开的修复轮次还没有代码时，才可以接回上一轮已合入的版本。
const productionResume = `
  JOIN task_delivery previous ON previous.task_id=t.id AND previous.round=t.round-1 AND previous.repo=d.repo
  WHERE t.id=? AND t.head_sha IS NULL AND t.pr_number IS NULL AND t.merge_sha IS NULL
    AND d.state->>'repairCount' IS NOT NULL AND d.state->>'productionMerge' IS NULL
    AND previous.state->>'productionMerge' IS NOT NULL
    AND previous.state->'recovery' @> '[{"environment":"production","action":"repair"}]'::jsonb
    AND (SELECT s.state FROM sessions s WHERE s.task_id=t.id ORDER BY s.created_at DESC LIMIT 1)='idle'
    AND NOT EXISTS (SELECT 1 FROM inbox i WHERE i.delivered_at IS NULL AND
      (i.task_id=t.id OR i.session_id IN (SELECT s.id FROM sessions s WHERE s.task_id=t.id)))`;

export async function getDeliveryRetry(db: Db, taskId: string): Promise<DeliveryRetry | null> {
  const row = await db.prepare(`SELECT t.stage,t.round FROM tasks t JOIN task_delivery d ON d.task_id=t.id AND d.round=t.round
    WHERE t.id=? AND t.error IS NOT NULL`).bind(taskId).first<{ stage: Stage; round: number }>();
  if (!row) return null;
  if (isDeliveryStage(row.stage)) return { action: "retry", round: row.round };
  if (row.stage !== "needs_you") return null;
  const source = await db.prepare(`SELECT t.round,previous.state->>'productionMerge' AS sha
    FROM tasks t JOIN task_delivery d ON d.task_id=t.id AND d.round=t.round ${productionResume} AND t.stage='needs_you' AND t.error IS NOT NULL`)
    .bind(taskId).first<{ round: number; sha: string }>();
  return source && { action: "resume-production", ...source };
}

type AgentDeliveryRequest = { daemonId: string; leaseId: string; sessionId: string; summary: string };

export async function resumePreviewDelivery(taskId: string, round: number, source: AgentDeliveryRequest) {
  const db = await getDb();
  const at = now();
  const detail = `智能体已请求继续预览部署。${source.summary}`;
  const result = await db.batchReturning([
    projectLock(db, taskId),
    db.prepare(`SELECT id FROM tasks WHERE id=? FOR UPDATE`).bind(taskId),
    notificationContext(db, taskId, detail),
    db.prepare(`WITH target AS (
      SELECT t.id,t.round,l.id AS lease_id FROM tasks t
      JOIN task_delivery d ON d.task_id=t.id AND d.round=t.round
      JOIN leases l ON l.task_id=t.id AND l.id=? AND l.daemon_id=t.machine_id
      WHERE t.id=? AND t.round=? AND t.stage IN ('running','needs_you') AND t.machine_id=?
        AND t.head_sha IS NULL AND t.pr_number IS NULL AND t.merge_sha IS NULL
        AND l.released=0 AND l.expires_at>?
        AND d.state->>'previewMerge' IS NULL AND d.state->>'includedPreviewMerge' IS NOT NULL
        AND d.state->>'productionMerge' IS NULL
        AND d.state->'recovery' @> '[{"environment":"preview","action":"repair"}]'::jsonb
        AND EXISTS (SELECT 1 FROM sessions s WHERE s.id=? AND s.state='idle' AND s.id=(
          SELECT id FROM sessions WHERE task_id=t.id ORDER BY created_at DESC LIMIT 1))
        AND NOT EXISTS (SELECT 1 FROM inbox i WHERE i.delivered_at IS NULL AND
          (i.task_id=t.id OR i.session_id IN (SELECT id FROM sessions WHERE task_id=t.id)))
      FOR UPDATE OF d,l
    ), saved AS (
      UPDATE task_delivery d SET next_at=0,state=d.state || jsonb_build_object(
        'previewMerge',d.state->'includedPreviewMerge','retryDeployment',?::text)
      FROM target x WHERE d.task_id=x.id AND d.round=x.round
    ), released AS (
      UPDATE leases SET released=1 WHERE id IN (SELECT lease_id FROM target)
    ), activity AS (
      INSERT INTO notifications(task_id,kind,body,created_at) SELECT id,'delivery_resume',?,? FROM target
    ) UPDATE tasks SET stage='preview_deploy',error=NULL,updated_at=? WHERE id IN (SELECT id FROM target)`)
      .bind(source.leaseId, taskId, round, source.daemonId, at, source.sessionId, newId(), detail, at, at),
  ]);
  return result[3].rowCount === 1;
}

export async function resumeProductionDelivery(taskId: string, round: number, source: string | AgentDeliveryRequest) {
  const db = await getDb();
  const at = now();
  const fromAgent = typeof source !== "string";
  const guard = fromAgent ? `AND t.stage IN ('running','needs_you') AND t.machine_id=?
    AND ?=(SELECT id FROM sessions WHERE task_id=t.id ORDER BY created_at DESC LIMIT 1)
    AND EXISTS (SELECT 1 FROM leases l WHERE l.task_id=t.id AND l.id=? AND l.daemon_id=t.machine_id
      AND l.released=0 AND l.expires_at>? FOR UPDATE OF l)`
    : `AND t.stage='needs_you' AND t.error IS NOT NULL AND previous.state->>'productionMerge'=?`;
  const params = fromAgent ? [source.daemonId, source.sessionId, source.leaseId, at] : [source];
  const detail = fromAgent ? `智能体已请求继续生产部署。${source.summary}` : "已安排继续生产部署，部署成功后会在原会话执行生产回归。";
  const statement = db.prepare(`WITH target AS (
    SELECT t.id,t.round,previous.state AS checkpoint FROM tasks t JOIN task_delivery d ON d.task_id=t.id AND d.round=t.round
    ${productionResume} AND t.round=? ${guard} FOR UPDATE OF d
  ), saved AS (
    UPDATE task_delivery d SET next_at=0,state=d.state || jsonb_build_object(
      'productionMerge',x.checkpoint->'productionMerge','productionSha',x.checkpoint->'productionSha','productionRun',x.checkpoint->'productionRun',
      'release',x.checkpoint->'release','productionApproval',x.checkpoint->'productionApproval','retryDeployment',?::text)
    FROM target x WHERE d.task_id=x.id AND d.round=x.round
  ), released AS (
    UPDATE leases SET released=1 WHERE task_id IN (SELECT id FROM target) AND released=0
  ), activity AS (
    INSERT INTO notifications(task_id,kind,body,created_at)
    SELECT id,'delivery_resume',?,? FROM target
  ) UPDATE tasks t SET stage='production_deploy',error=NULL,merge_sha=x.checkpoint->>'productionMerge',updated_at=?
    FROM target x WHERE t.id=x.id`).bind(taskId, round, ...params, newId(), detail, at, at);
  const result = await db.batchReturning([
    projectLock(db, taskId),
    // 等会话发消息或回传提交的事务结束后，再读取修复轮次与收件箱。
    db.prepare(`SELECT id FROM tasks WHERE id=? FOR UPDATE`).bind(taskId),
    notificationContext(db, taskId, detail),
    statement,
  ]);
  return result[3].rowCount === 1;
}

export async function deliveryAction(taskId: string, action: "merge" | "retry", head?: string, number?: number, tasks?: ReleaseTask[], expectedRound?: number) {
  const db = await getDb();
  if (action === "merge") {
    if (!head || !/^[a-f0-9]{40,64}$/.test(head) || !Number.isSafeInteger(number) || number! < 1) return false;
    const statement = db.prepare(`WITH target AS (
      SELECT t.id,t.round FROM tasks t JOIN task_delivery d ON d.task_id=t.id AND d.round=t.round
      WHERE t.id=? AND t.stage='production_review' AND d.state->'release'->>'head'=? AND d.state->'release'->>'number'=?
      AND d.state->>'productionMerge' IS NULL AND (?::integer IS NULL OR t.round=?)
      AND ((?::integer IS NULL AND NOT jsonb_path_exists(d.state,'$.release.tasks[*].verification')) OR d.state->'release'->'tasks'=?::jsonb) AND NOT EXISTS (
        SELECT 1 FROM tasks other JOIN task_delivery active ON active.task_id=other.id AND active.round=other.round
        WHERE other.project_id=t.project_id AND other.stage='production_deploy' AND active.repo=d.repo
        AND active.state->'release'->>'number'=d.state->'release'->>'number'
        AND active.state->>'productionMerge' IS NULL
      ) FOR UPDATE OF t,d
    ), saved AS (
      UPDATE task_delivery d SET state=d.state || jsonb_build_object('productionApproval',?::text),next_at=0
      FROM target x WHERE d.task_id=x.id AND d.round=x.round
    ) UPDATE tasks SET stage='production_deploy',error=NULL,updated_at=? WHERE id IN (SELECT id FROM target)`)
      .bind(taskId, head, String(number), expectedRound ?? null, expectedRound ?? null, expectedRound ?? null, JSON.stringify(tasks ?? null), head, now());
    const results = await db.batchReturning([projectLock(db, taskId), statement]);
    return results[1].rowCount === 1;
  }
  const result = await db.prepare(`WITH ready AS (
    UPDATE tasks SET error=NULL,updated_at=? WHERE id=? AND error IS NOT NULL
    AND (?::integer IS NULL OR round=?)
    AND stage IN ('preview_deploy','preview_test','production_review','production_deploy','production_test')
    AND EXISTS (SELECT 1 FROM task_delivery d WHERE d.task_id=tasks.id AND d.round=tasks.round)
    RETURNING id,round,stage
  ) UPDATE task_delivery d SET next_at=0,
    state=CASE WHEN (ready.stage='preview_deploy' AND d.state->>'previewMerge' IS NOT NULL)
      OR (ready.stage='production_deploy' AND d.state->>'productionMerge' IS NOT NULL)
      THEN d.state || jsonb_build_object('retryDeployment',?::text) ELSE d.state END
    FROM ready WHERE d.task_id=ready.id AND d.round=ready.round`)
    .bind(now(), taskId, expectedRound ?? null, expectedRound ?? null, newId()).run();
  return result.meta.changes === 1;
}
