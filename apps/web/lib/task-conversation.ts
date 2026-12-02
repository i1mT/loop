import { getDb, now } from "./db.ts";
import { stageChange } from "./feishu/jobs/context.ts";
import { canResumeWork, previousTaskStage, productionStarted, resumesClosedTask, revisesPreview, revisesReview, startsNewRound, type ReturnStage } from "./status.ts";
import { getTask, type TaskRow } from "./tasks.ts";

/** 阶段变化与消息一同保存。发送和发布领取同时发生时，以先写入的阶段为准。 */
async function updateConversation(task: TaskRow, action: "send" | ReturnStage | "after-publish" | "clear-request" | "resume-work", text?: string, key?: string) {
  const db = await getDb();
  const stage = task.stage;
  const newRound = startsNewRound(stage, !!task.merge_sha);
  const returned = action === "development" || action === "reviewing";
  const recovering = action === "resume-work";
  const sending = action === "send" || action === "after-publish";
  const intoDevelopment = action === "development" || recovering || (sending && (newRound || resumesClosedTask(stage) || revisesReview(stage)));
  const target = action === "reviewing" ? "reviewing" : action === "development" ? "needs_you" : intoDevelopment ? "running" : stage;
  const round = task.round + Number(newRound && intoDevelopment);
  const resetPr = round !== task.round || stage === "cancelled" || stage === "rejected";
  const release = round !== task.round || resumesClosedTask(stage) || (target === "needs_you" && returned);
  const at = now();
  const detail = returned
    ? `已回退到${target === "reviewing" ? "审核" : "开发"}${round !== task.round ? `，进入第 ${round} 轮` : ""}`
    : text ?? "发布已结束，继续处理等待中的会话消息";
  const result = await stageChange(db, db.prepare(`WITH moved AS (
    UPDATE tasks SET stage=?,round=?,updated_at=?,
      error=CASE WHEN ? THEN NULL ELSE error END,
      head_sha=CASE WHEN ? THEN NULL ELSE head_sha END,
      approved_sha=CASE WHEN ? THEN NULL ELSE approved_sha END,
      pr_number=CASE WHEN ? THEN NULL ELSE pr_number END,
      pr_url=CASE WHEN ? THEN NULL ELSE pr_url END,
      merged_at=CASE WHEN ? THEN NULL ELSE merged_at END,
      merge_sha=CASE WHEN ? THEN NULL ELSE merge_sha END,
      plan_approved=CASE WHEN ? THEN 0 ELSE plan_approved END,
      archived_at=CASE WHEN ? THEN NULL ELSE archived_at END,
      release_review=CASE WHEN ? THEN 1 ELSE release_review END,
      paused_at=CASE WHEN ? THEN NULL ELSE paused_at END
    WHERE id=? AND stage=? AND round=? AND (NOT ? OR updated_at=?)
      AND (NOT ? OR EXISTS (SELECT 1 FROM inbox WHERE task_id=tasks.id AND after_publish=1 AND delivered_at IS NULL))
    RETURNING id,project_id,round
  ), message AS (
    INSERT INTO inbox(task_id,kind,body,created_at,after_publish,dedupe_key)
    SELECT id,'message',?, ?, ?, ? FROM moved WHERE ?::text IS NOT NULL
      AND (NOT ? OR (EXISTS (SELECT 1 FROM sessions WHERE task_id=moved.id)
        AND NOT EXISTS (SELECT 1 FROM inbox WHERE task_id=moved.id AND delivered_at IS NULL AND dedupe_key LIKE ?)))
    ON CONFLICT DO NOTHING
  ), ready AS (
    UPDATE inbox SET after_publish=0, delivered_at=CASE WHEN kind='rewind' THEN ? ELSE delivered_at END
    WHERE task_id IN (SELECT id FROM moved) AND after_publish=1 AND ?
  ), released AS (
    UPDATE leases SET released=1 WHERE task_id IN (SELECT id FROM moved) AND released=0 AND ?
  ), delivery AS (
    INSERT INTO task_delivery(task_id,round,repo)
    SELECT a.id,a.round,p.github_repo FROM moved a JOIN projects p ON p.id=a.project_id
    WHERE a.round>? AND p.delivery_settings IS NOT NULL ON CONFLICT DO NOTHING
  ), plan AS (
    INSERT INTO task_plan_rounds(task_id,round,binding_id,wiki_url,updated_at)
    SELECT a.id,a.round,COALESCE(old.binding_id,b.id),COALESCE(old.wiki_url,b.wiki_url),?
    FROM moved a JOIN projects p ON p.id=a.project_id
    LEFT JOIN task_plan_rounds old ON old.task_id=a.id AND old.round=a.round-1
    LEFT JOIN space_feishu_bindings b ON b.space_id=p.space_id AND b.enabled=1
    WHERE ? AND (COALESCE(old.binding_id,b.id) IS NOT NULL OR p.delivery_settings IS NOT NULL OR EXISTS (SELECT 1 FROM tasks t WHERE t.id=a.id AND t.plan_review=1)) ON CONFLICT(task_id,round) DO NOTHING
  ), revise_plan AS (
    UPDATE task_plan_rounds r SET phase='analyzing',revision=r.revision+1,approved_revision=NULL,
      continuation_id=NULL,sync_error=NULL,retry_at=0,locked_until=0,updated_at=?
    FROM moved WHERE r.task_id=moved.id AND r.round=moved.round AND r.phase='awaiting_review' AND ?
  ), activity AS (
    INSERT INTO notifications(task_id,kind,body,created_at)
    SELECT id,?,?,? FROM moved WHERE ?
  ) SELECT round FROM moved`).bind(
    target, round, at, intoDevelopment || returned, intoDevelopment, intoDevelopment || returned,
    resetPr, resetPr, resetPr, resetPr, round !== task.round, intoDevelopment || returned, action === "reviewing",
    recovering || (sending && resumesClosedTask(stage)),
    task.id, stage, task.round, recovering, task.updated_at, action === "after-publish",
    text ?? null, at, Number(stage === "publishing"), key ?? null, text ?? null, recovering, `resume-work:${task.round}:%`,
    at, stage !== "publishing", release || recovering, task.round, at, round !== task.round, at, intoDevelopment,
    returned ? "rewind" : recovering ? "resumed" : "iterate",
    round !== task.round ? `继续开发（第 ${round} 轮）${task.pr_url ? `，上一轮 PR：${task.pr_url}` : ""}` : detail,
    at, returned || recovering || round !== task.round,
  ), task.id, detail);
  return result.rowCount === 1;
}

export async function sendTaskReply(taskId: string, text: string, key?: string) {
  // 并发的阶段转换完成后，按新的阶段重新决定怎么投递，避免消息留在旧发布轮次。
  for (let attempt = 0; attempt < 3; attempt++) {
    const task = await getTask(taskId);
    if (!task) return { ok: false, status: 404, error: "任务不存在" } as const;
    if (key && await (await getDb()).prepare("SELECT id FROM inbox WHERE task_id=? AND dedupe_key=?").bind(taskId, key).first())
      return { ok: true, deferred: task.stage === "publishing", round: task.round } as const;
    // 预览阶段提的意见：记下来，由执行机取走后回到开发，改完重新走预览。
    if (revisesPreview(task.stage)) {
      const saved = await saveFeedbackRequest(task, text, key);
      if (saved) return { ok: true, deferred: false, round: task.round, feedback: true } as const;
      continue;
    }
    // 已经在合入生产：版本已经确定，不打断。明确告诉用户，而不是悄悄存起来。
    if (productionStarted(task.stage)) {
      return { ok: false, status: 409, error: "已经开始合入生产，这一轮不能再改。生产发布完成后，可以再发消息开新一轮。" } as const;
    }
    if (await updateConversation(task, "send", text, key)) {
      const deferred = task.stage === "publishing";
      const round = task.round + Number(startsNewRound(task.stage, !!task.merge_sha));
      return { ok: true, deferred, round } as const;
    }
  }
  return { ok: false, status: 409, error: "任务状态刚刚发生变化，请再发送一次" } as const;
}

/**
 * 预览阶段的修改意见：消息、意见标记和唤醒在同一个事务里保存。
 * 标记写在发布状态里，执行机下一次推进发布时读到它，返回「回到开发」的步骤，
 * 之后和预览测试失败走同一条路径：工作树对齐最新 dev、原会话里改、重新合入 dev、部署预览、复测。
 * 同一时刻多条意见合并成一次返工，所有消息按顺序交给智能体。
 */
async function saveFeedbackRequest(task: TaskRow, text: string, key?: string) {
  const db = await getDb();
  const at = now();
  const result = await db.batchReturning([
    db.prepare(`SELECT pg_advisory_xact_lock(hashtextextended('delivery:' || project_id, 0)) FROM tasks WHERE id=?`).bind(task.id),
    db.prepare(`WITH target AS (
      SELECT t.id,t.round FROM tasks t JOIN task_delivery d ON d.task_id=t.id AND d.round=t.round
      WHERE t.id=? AND t.stage=? AND t.round=? AND d.state->>'productionMerge' IS NULL
      FOR UPDATE OF t,d
    ), message AS (
      INSERT INTO inbox(task_id,kind,body,created_at,after_publish,dedupe_key)
      SELECT id,'message',?,?,1,? FROM target ON CONFLICT DO NOTHING
    ), marked AS (
      UPDATE task_delivery d SET next_at=0,state=d.state || jsonb_build_object('feedbackRequest',
        COALESCE(d.state->'feedbackRequest',jsonb_build_object('id',?::text,'at',?::bigint)))
      FROM target x WHERE d.task_id=x.id AND d.round=x.round
    ), activity AS (
      INSERT INTO notifications(task_id,kind,body,created_at)
      SELECT id,'feedback','已收到你的修改意见，正在回到开发，改完会重新部署预览。',? FROM target
    ) SELECT id FROM target`)
      .bind(task.id, task.stage, task.round, text, at, key ?? null, crypto.randomUUID(), at, at),
  ]);
  return result[1].rowCount === 1;
}

/** 人工重试和会话留言使用同一条开发接续路径。已存在的会话必须接着用。 */
export async function resumeTaskWork(taskId: string) {
  const task = await getTask(taskId);
  if (!task) return { ok: false, status: 404, error: "任务不存在" } as const;
  const session = task.stage === "needs_you" ? await (await getDb()).prepare(
    "SELECT state FROM sessions WHERE task_id=? ORDER BY created_at DESC LIMIT 1",
  ).bind(taskId).first<{ state: string }>() : null;
  if (!canResumeWork(task, session?.state)) {
    return { ok: false, status: 409, error: "当前阶段无法继续开发或方案，请刷新任务" } as const;
  }
  const text = task.stage === "rejected"
    ? `上一次审核已驳回。请根据审核意见继续处理，完成后重新提交审核。${task.error ? `\n驳回原因：${task.error}` : ""}`
    : "请查看原会话和当前工作树，继续完成上一步尚未完成的工作。保留已有进展，避免重复已完成的操作。";
  if (!await updateConversation(task, "resume-work", text, `resume-work:${task.round}:${crypto.randomUUID()}`)) {
    return { ok: false, status: 409, error: "任务状态刚刚发生变化，请刷新后重试" } as const;
  }
  return { ok: true } as const;
}

export async function rewindTask(taskId: string, target: ReturnStage) {
  const task = await getTask(taskId);
  if (!task) return { ok: false, status: 404, error: "任务不存在" } as const;
  if (previousTaskStage(task.stage, !!task.merge_sha) === target) {
    if (task.stage === "publishing") {
      const db = await getDb();
      // 锁住任务行，确保发布结果落库前请求已经保存。重复点击只保留一条请求。
      const scheduled = await db.prepare(`WITH active AS (
        SELECT id FROM tasks WHERE id=? AND round=? AND stage='publishing' FOR UPDATE
      ), request AS (
        INSERT INTO inbox(task_id,kind,created_at,after_publish)
        SELECT id,'rewind',?,1 FROM active ON CONFLICT DO NOTHING
      ) SELECT id FROM active`).bind(task.id, task.round, now()).first();
      if (scheduled) return { ok: true, deferred: true } as const;
    } else if (await updateConversation(task, target)) {
      return { ok: true, deferred: false } as const;
    }
  }
  return { ok: false, status: 409, error: "当前阶段无法回退到这里，请刷新任务" } as const;
}

/** 发布过程中收到的修改意见，等发布结果落库后再进入开发。旧守护进程也能通过领取继续。 */
export async function resumeAfterPublish(machineId: string): Promise<void> {
  const db = await getDb();
  const task = await db.prepare(`SELECT t.*,
    EXISTS (SELECT 1 FROM inbox WHERE task_id=t.id AND after_publish=1 AND delivered_at IS NULL AND kind='message') AS "hasMessage"
    FROM tasks t WHERE t.machine_id=? AND t.stage IN ('published','publish_review','failed','reviewing','running')
      AND EXISTS (SELECT 1 FROM inbox WHERE task_id=t.id AND after_publish=1 AND delivered_at IS NULL)
    ORDER BY t.updated_at LIMIT 1`).bind(machineId).first<TaskRow & { hasMessage: boolean }>();
  if (!task) return;
  if (task.hasMessage || task.stage === "running" || task.stage === "reviewing") {
    await updateConversation(task, task.hasMessage ? "after-publish" : "clear-request");
  } else {
    await updateConversation(task, "reviewing");
  }
}

/** 工作会话同时读取已有收件箱与任务创建后发来的消息。 */
export async function pendingConversation(taskId: string, sessionId: string | null) {
  const db = await getDb();
  return (await db.prepare(`SELECT id, kind, body, option_id AS "optionId", created_at AS "createdAt"
    FROM inbox WHERE (session_id=? OR task_id=?) AND delivered_at IS NULL ORDER BY id ASC`)
    .bind(sessionId, taskId).all()).results;
}

/** 暂停只作用于开发，保留工作树、会话与人工提问。释放租约让 daemon 本地停止。 */
export async function setTaskPaused(taskId: string, round: number, pause: boolean, key: string) {
  const db = await getDb();
  const at = now();
  const result = await db.prepare(
    "WITH current AS (SELECT id,stage,paused_at AS old_pause FROM tasks WHERE id=? AND round=? " +
      "AND stage IN ('queued','running','needs_you') AND archived_at IS NULL FOR UPDATE), " +
    "updated AS (UPDATE tasks t SET paused_at=?,updated_at=? FROM current c WHERE t.id=c.id RETURNING t.id,c.stage,c.old_pause), " +
    "released AS (UPDATE leases SET released=1 WHERE ? AND released=0 AND task_id IN (SELECT id FROM updated)), " +
    "resume AS (INSERT INTO inbox(task_id,kind,body,created_at,dedupe_key) " +
      "SELECT u.id,'message',?, ?, ? FROM updated u WHERE NOT ? AND u.old_pause IS NOT NULL AND u.stage='running' AND NOT EXISTS (" +
      "SELECT 1 FROM human_questions q WHERE q.task_id=u.id AND q.round=? AND q.answer IS NULL) ON CONFLICT DO NOTHING) SELECT id FROM updated",
  ).bind(taskId, round, pause ? at : null, at, pause, "任务已解除暂停。请检查工作树和原会话，接续完成尚未完成的工作。",
    at, key, pause, round).first();
  return result ? { ok: true } as const : { ok: false, error: "当前阶段无法暂停或恢复。" } as const;
}
