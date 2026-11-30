import type { ReleaseRequest } from "@loop/core";
import type { Db } from "../../pg.ts";
import { projectAccessSql } from "../../routing/access.ts";
import { approveTask, decidePlan } from "../../daemon-api.ts";
import { deliveryAction } from "../../delivery.ts";
import { STAGE_LABEL } from "../../status.ts";

export interface ManagerScope {
  spaceId: string;
  userId: string;
  projectId: string | null;
  group: boolean;
}
export interface ManagerTask {
  id: string;
  projectId: string;
  projectName: string;
  title: string;
  stage: keyof typeof STAGE_LABEL;
  priority: string;
  paused: boolean;
  waitingDependency: boolean;
  round: number;
  head: string | null;
  prUrl: string | null;
  planUrl: string | null;
  revision: number | null;
  release: ReleaseRequest | null;
  previewResult: string | null;
  previewUrl: string | null;
  createdAt: number;
  productionResult: string | null;
  productionSha: string | null;
}
export function taskLine(task: ManagerTask) {
  const state = task.paused ? "已暂停" : task.waitingDependency ? "等前置工作" : STAGE_LABEL[task.stage] ?? task.stage;
  return task.projectName + " · " + task.title + "（" + state + "）";
}

export async function managerTasks(db: Db, scope: ManagerScope, options: { taskId?: string; filter?: "reviews" | "progress"; search?: string } = {}) {
  const { userId, spaceId, group, projectId } = scope;
  const { taskId, filter, search } = options;
  const rows = (await db.prepare(`SELECT t.id,t.project_id AS "projectId",p.name AS "projectName",t.title,t.stage,t.priority,(t.paused_at IS NOT NULL) AS paused,
    (t.stage='queued' AND EXISTS(SELECT 1 FROM task_dependencies dep JOIN tasks prev ON prev.id=dep.predecessor_id
      WHERE dep.task_id=t.id AND prev.round=dep.predecessor_round AND prev.stage<>'published')) AS "waitingDependency",
    t.round,t.created_at AS "createdAt",t.head_sha AS head,t.pr_url AS "prUrl",r.document_url AS "planUrl",r.revision,
    d.state->'release' AS release,p.delivery_settings->'preview'->>'url' AS "previewUrl",d.state->>'previewResult' AS "previewResult",
    d.state->>'productionResult' AS "productionResult",d.state->>'productionSha' AS "productionSha"
    FROM tasks t JOIN projects p ON p.id=t.project_id
    LEFT JOIN task_plan_rounds r ON r.task_id=t.id AND r.round=t.round
    LEFT JOIN task_delivery d ON d.task_id=t.id AND d.round=t.round
    LEFT JOIN machines m ON m.id=t.machine_id LEFT JOIN space_machines sm ON sm.machine_id=m.id AND sm.space_id=p.space_id
    WHERE p.space_id=? AND p.archived_at IS NULL AND t.archived_at IS NULL
      AND EXISTS(SELECT 1 FROM "user" u WHERE u.id=? AND (u.role='super' OR EXISTS(
        SELECT 1 FROM space_members mem WHERE mem.space_id=p.space_id AND mem.user_id=u.id))) AND ${projectAccessSql("p")}
      AND (t.machine_id IS NULL OR sm.shared=1 OR (NOT ? AND m.owner_user_id=?))
      ${projectId ? "AND p.id=?" : ""} ${taskId ? "AND t.id=?" : ""}
      ${filter === "reviews" ? "AND (t.stage IN ('plan_reviewing','production_review','publish_review') OR t.stage='reviewing' AND t.head_sha IS NOT NULL)" : ""}
      ${filter === "progress" ? "AND t.stage NOT IN ('published','rejected','cancelled')" : ""}
      ${search ? "AND (t.title ILIKE '%' || ? || '%' OR p.name ILIKE '%' || ? || '%')" : ""}
    ORDER BY CASE WHEN t.priority='urgent' THEN 0 ELSE 1 END, t.updated_at DESC, t.id LIMIT 30`)
    .bind(spaceId, userId, userId, group, userId, ...(projectId ? [projectId] : []), ...(taskId ? [taskId] : []), ...(search ? [search, search] : []))
    .all<ManagerTask>()).results;
  return rows;
}

export interface ReviewItem {
  taskId: string;
  round: number;
  title: string;
  head?: string;
  revision?: number;
  release?: ReleaseRequest;
  kind: "plan" | "review" | "production" | "publish_result";
  links: string[];
}

export async function reviewItems(db: Db, scope: ManagerScope) {
  const tasks = await managerTasks(db, scope, { filter: "reviews" });
  const seen = new Set<string>();
  const items: ReviewItem[] = [];
  for (const task of tasks) {
    const base = { taskId: task.id, round: task.round, title: taskLine(task) };
    if (task.stage === "plan_reviewing" && task.revision != null) {
      items.push({ ...base, kind: "plan", revision: task.revision, links: task.planUrl ? [task.planUrl] : [] });
    } else if (task.stage === "reviewing" && task.head) {
      items.push({ ...base, kind: "review", head: task.head, links: task.prUrl ? [task.prUrl] : [] });
    } else if (task.stage === "publish_review") {
      items.push({ ...base, kind: "publish_result", links: [] });
    } else if (task.stage === "production_review" && task.release && task.release.tasks.length) {
      const key = task.projectId + ":" + task.release.number + ":" + task.release.head;
      if (seen.has(key)) continue;
      const release = task.release;
      const visible = await Promise.all(release.tasks.map(entry => managerTasks(db, scope, { taskId: entry.id })));
      if (visible.some(rows => !rows.length)) continue;
      seen.add(key);
      items.push({ ...base, kind: "production", release, links: [release.url] });
    }
  }
  return items.slice(0, 12);
}

export function reviewText(item: ReviewItem, origin: string) {
  const details = item.release
    ? "生产合并「" + item.release.tasks.map(task => task.title).join("、") + "」 · " + item.release.head.slice(0, 8)
    : item.kind === "plan" ? "批准方案 · 第 " + item.revision + " 版" : item.kind === "publish_result" ? "发布结果待确认，请打开任务查看线上结果。" : "批准改动 · " + item.head?.slice(0, 8);
  return [item.title, details, ...(item.links.length ? item.links : [origin + "/tasks/" + item.taskId])].join("\n");
}

export async function readManagerTaskHistory(db: Db, task: ManagerTask, kind: "original" | "decision_history") {
  if (kind === "original") {
    const rows = (await db.prepare(`SELECT payload::jsonb->>'text' AS text FROM session_events WHERE session_id=(
      SELECT id FROM sessions WHERE task_id=? ORDER BY created_at DESC LIMIT 1)
      AND kind='message' AND payload::jsonb->>'role'='agent' ORDER BY seq DESC LIMIT 12`)
      .bind(task.id).all<{ text: string }>()).results;
    return rows.length ? "原智能体最近的回复\n" + rows.reverse().map(row => row.text).join("").slice(-4800) : "原智能体还没有发过回复。";
  }
  const rows = (await db.prepare(`SELECT payload::jsonb->>'question' AS question, answer,round FROM human_questions
    WHERE task_id=? AND answer IS NOT NULL ORDER BY created_at DESC LIMIT 8`).bind(task.id)
    .all<{ question: string; answer: string; round: number }>()).results;
  return rows.length ? rows.map(row => "第 " + row.round + " 轮 · " + row.question + "\n答复 · " + row.answer.slice(0, 500)).join("\n\n") : "这项工作还没有人工决定记录。";
}

export async function publishedVersions(db: Db, scope: ManagerScope, origin: string, sha?: string) {
  const rows = (await db.prepare(`SELECT d.task_id,d.round,t.title,p.name,d.state->>'productionSha' AS sha,d.state->'release' AS release
    FROM task_delivery d JOIN tasks t ON t.id=d.task_id JOIN projects p ON p.id=t.project_id
    JOIN machines m ON m.id=t.machine_id LEFT JOIN space_machines sm ON sm.machine_id=m.id AND sm.space_id=p.space_id
    WHERE p.space_id=? AND (sm.shared=1 OR (NOT ? AND m.owner_user_id=?)) AND (` + projectAccessSql("p") + `)
      AND (d.round=t.round AND t.stage='published' OR d.round<t.round AND EXISTS(
        SELECT 1 FROM feishu_stage_events se WHERE se.task_id=t.id AND se.round=d.round AND se.stage='published'))
      AND (d.state->>'productionSha' LIKE ? OR d.state->>'productionMerge' LIKE ?) AND (?::text IS NULL OR p.id=?)
    ORDER BY t.updated_at DESC,d.round DESC LIMIT 30`)
    .bind(scope.spaceId, scope.group, scope.userId, scope.userId, (sha ?? "") + "%", (sha ?? "") + "%", scope.projectId, scope.projectId)
    .all<{ task_id: string; round: number; title: string; name: string; sha: string; release: ReleaseRequest | null }>()).results;
  const releases = new Map<string, string>();
  for (const row of rows) {
    const key = row.name + ':' + row.sha;
    if (releases.has(key)) continue;
    const items = row.release?.tasks ?? [];
    const safe = await Promise.all(items.map(item => managerTasks(db, scope, { taskId: item.id })));
    const names = items.filter((_, index) => safe[index].length).map(item => item.title);
    releases.set(key, [row.name + " · " + row.sha?.slice(0, 10), names.length ? names.join("、") : row.title,
      row.release?.url ?? origin + "/tasks/" + row.task_id].join("\n"));
  }
  return releases.size ? [...releases.values()].slice(0, 8).join("\n\n") : "当前范围内没有找到已发布的对应版本。";
}

export async function approveReview(db: Db, scope: ManagerScope, item: ReviewItem) {
  const [current] = await managerTasks(db, scope, { taskId: item.taskId });
  if (!current || current.round !== item.round) return "任务或权限已变化";
  const note = "飞书审核 · " + scope.userId;
  if (item.kind === "plan" && item.revision != null) {
    if (current.stage === "plan_approved" && current.revision === item.revision) return "方案已批准";
    const result = await decidePlan(item.taskId, "approve", note, item.revision, item.round);
    return result.ok ? "已批准方案" : result.error ?? "方案未批准";
  }
  if (item.kind === "review" && item.head) {
    if (await db.prepare("SELECT id FROM tasks WHERE id=? AND round=? AND approved_sha=?").bind(item.taskId, item.round, item.head).first()) return "这份改动已批准";
    const result = await approveTask(item.taskId, "admin", note, { round: item.round, head: item.head });
    return result.ok ? "已批准改动，等待发布" : result.error ?? "改动未批准";
  }
  if (item.kind === "publish_result") {
    if (current.stage === "published") return "发布已确认成功";
    return "这项需要先查看线上结果，再点「确认发布成功」。";
  }
  const release = item.release;
  if (!release) return "缺少发布批次";
  const visible = await Promise.all(release.tasks.map(task => managerTasks(db, scope, { taskId: task.id })));
  if (visible.some(rows => !rows.length)) return "批次内有任务的权限已变化";
  if (await db.prepare("SELECT 1 FROM task_delivery WHERE task_id=? AND round=? AND state->>'productionApproval'=? AND state->'release'=?::jsonb")
    .bind(item.taskId, item.round, release.head, JSON.stringify(release)).first()) return "这批已批准合入生产";
  return await deliveryAction(item.taskId, "merge", release.head, release.number, release.tasks, item.round)
    ? "已批准整批合入生产，等待执行" : "发布清单或提交已变化，请重新查看";
}

/** “前两项”使用当时显示的顺序。只接受明确批准，附带变更条件时请先更新工作。 */
export function approvalSelection(text: string, size: number): number[] | null {
  const value = text.trim().replace(/[。！!]$/, "");
  if (/^(?:全部|这批)(?:都)?(?:通过|批准|同意)$/.test(value) || /^(?:批准|通过)(?:全部|这批)$/.test(value))
    return Array.from({ length: size }, (_, i) => i);
  const first = /^前([一二两三四五六七八九十]|\d+)(?:项|个)(?:都)?(?:通过|批准|同意|可以合并)$/.exec(value);
  const ordinal = /^第([一二两三四五六七八九十]|\d+)(?:项|个)(?:通过|批准|同意|可以合并)$/.exec(value);
  const list = /^(?:批准|通过)\s*([0-9]+(?:\s*[,，、]\s*[0-9]+)*)$/.exec(value);
  const index = (part: string) => part === "两" ? 2 : Number(part) || "一二三四五六七八九十".indexOf(part) + 1;
  const numbers = first ? Array.from({ length: Math.min(index(first[1]), size + 1) }, (_, i) => i + 1)
    : ordinal ? [index(ordinal[1])] : list ? list[1].split(/[,，、]/).map(Number) : null;
  return numbers && numbers.length && numbers.every(n => n > 0 && n <= size) ? [...new Set(numbers.map(n => n - 1))] : null;
}

export function splitReviewInstruction(text: string) {
  const parts = text.split(/[，；;。\n](?=\s*(?:第|前)[一二两三四五六七八九十\d]+(?:项|个))/).map(part => part.trim());
  return parts.map(part => {
    const revise = /^第([一二两三四五六七八九十]|\d+)(?:项|个)(?:先)?(?:返工|重做|补测|退回|修改)[：:\s]*(.*)$/.exec(part);
    return revise ? { kind: "revise" as const, ordinal: revise[1], detail: revise[2] || part }
      : { kind: "approve" as const, text: part };
  });
}
