import { fail, json, readJson, requireRole } from "@/lib/http.ts";
import { getTask } from "@/lib/tasks.ts";
import { setTaskPaused } from "@/lib/task-conversation.ts";

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const denied = await requireRole(req, "admin");
  if (denied) return denied;
  const body = await readJson<{ paused?: boolean }>(req);
  if (typeof body?.paused !== "boolean") return fail(400, "请选择暂停或继续");
  const task = await getTask((await params).id);
  if (!task) return fail(404, "任务不存在");
  const result = await setTaskPaused(task.id, task.round, body.paused, "pause:" + crypto.randomUUID());
  return result.ok ? json(result) : fail(409, result.error);
}
