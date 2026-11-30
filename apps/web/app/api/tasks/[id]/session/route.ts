import { taskEventView } from "@/lib/session-fold.ts";
import { taskHumanQuestions } from "@/lib/human-questions.ts";
import { canOperateTask, requestUserId } from "@/lib/machine-access/request.ts";
import { fail, json, requireRole } from "@/lib/http.ts";
import { taskDaemonUpdate } from "@/lib/daemon-compatibility.ts";
import { getDelivery, getDeliveryRetry, previousProductionRecovery } from "@/lib/delivery.ts";
import { getDb } from "@/lib/db.ts";
import { pendingConversation } from "@/lib/task-conversation.ts";
import { requestSpace } from "@/lib/spaces.ts";
import { getTask, taskView } from "@/lib/tasks.ts";

// 会话视图的增量接口：返回最近会话 seq 之后的事件，以及尚未投递给守护进程的收件箱
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const denied = await requireRole(req, "admin");
  if (denied) return denied;
  const { id } = await params;
  const task = await getTask(id);
  if (!task) return fail(404, "任务不存在");
  const search = new URL(req.url).searchParams;
  const afterRaw = search.get("after");
  const beforeRaw = search.get("before");
  const after = afterRaw === null ? null : Number(afterRaw);
  const before = beforeRaw === null ? null : Number(beforeRaw);
  const limit = Math.min(Math.max(Number(search.get("limit") ?? 120) || 120, 1), 300);
  const db = await getDb();
  const [session, lease, deliveryRound, plan, daemonUpdate, project, canOperate] = await Promise.all([
    db.prepare(`SELECT id, agent, state, created_at, updated_at FROM sessions WHERE task_id=? ORDER BY created_at DESC LIMIT 1`)
      .bind(id).first<{ id: string; agent: string; state: string; created_at: number; updated_at: number }>(),
    db.prepare(`SELECT 1 FROM leases WHERE task_id=? AND daemon_id=? AND released=0 AND expires_at>? LIMIT 1`)
      .bind(id, task.machine_id, Date.now()).first(),
    getDelivery(db, id, task.round),
    db.prepare(`SELECT phase FROM task_plan_rounds WHERE task_id=? AND round=?`).bind(id, task.round).first<{phase: string}>(),
    taskDaemonUpdate(db, id),
    db.prepare(`SELECT id,name,github_repo FROM projects WHERE id=?`).bind(task.project_id)
      .first<{ id: string; name: string; github_repo: string | null }>(),
    canOperateTask(db, id, requestUserId(req), requestSpace(req)!),
  ]);
  const leaseActive = !!lease;
  const delivery = deliveryRound ? {
    state: deliveryRound.state,
    retry: canOperate && task.error ? await getDeliveryRetry(db, id) : null,
    planPhase: plan?.phase ?? (task.round > 1 && deliveryRound.state.repairCount ? "implementing" : null),
    previousProduction: task.round > 1 ? await previousProductionRecovery(db, id, task.round) : null,
  } : null;
  const notifications = (await db.prepare(`SELECT id, kind, body, created_at AS "createdAt" FROM notifications WHERE task_id=? ORDER BY id DESC LIMIT 30`).bind(id).all()).results.reverse();
  const review = {
    releaseReview: !!task.release_review,
    planReview: !!task.plan_review && !task.plan_approved,
    headSha: task.head_sha,
    approvedSha: task.approved_sha,
    error: task.error,
  };
  const pending = await pendingConversation(id, session?.id ?? null);
  if (!session) return json({ ok: true, task: taskView(task), project, delivery, planPhase: plan?.phase ?? null, daemonUpdate: canOperate ? daemonUpdate : null, canOperate, stage: task.stage, leaseActive, session: null, events: [], pending, review, notifications, hasMore: false });
  // 增量轮询：只取游标之后的少量事件。
  // 首次进入或向上翻页：从最新（或 before 之前）倒序取一页，再按 seq 升序返回。
  let events: { seq: number; kind: string; payload: unknown; at: number }[];
  let hasMore = false;
  if (after !== null && Number.isFinite(after)) {
    events = (
      await db
        .prepare(`SELECT seq, kind, payload, at FROM session_events WHERE session_id=? AND seq>? ORDER BY seq ASC LIMIT 300`)
        .bind(session.id, after)
        .all<{ seq: number; kind: string; payload: string; at: number }>()
    ).results.map((e) => ({ ...e, payload: JSON.parse(e.payload) }));
  } else {
    const rows = (
      await db
        .prepare(
          `SELECT seq, kind, payload, at FROM session_events WHERE session_id=?${before !== null && Number.isFinite(before) ? " AND seq<?" : ""} ORDER BY seq DESC LIMIT ?`,
        )
        .bind(session.id, ...(before !== null && Number.isFinite(before) ? [before, limit] : [limit]))
        .all<{ seq: number; kind: string; payload: string; at: number }>()
    ).results;
    hasMore = rows.length === limit;
    events = rows.reverse().map((e) => ({ ...e, payload: JSON.parse(e.payload) }));
    if (hasMore && events.length) {
      const oldest = events[0].seq;
      hasMore = !!(await db
        .prepare(`SELECT 1 FROM session_events WHERE session_id=? AND seq<? LIMIT 1`)
        .bind(session.id, oldest)
        .first());
    }
  }
  const questions = await taskHumanQuestions(db, id, task.round);
  return json({ ok: true, task: taskView(task), project, delivery, planPhase: plan?.phase ?? null, daemonUpdate: canOperate ? daemonUpdate : null, canOperate, stage: task.stage, leaseActive, session, events: events.map(taskEventView), pending, questions, review, notifications, hasMore });
}
