import type { ReleaseTask } from "@loop/core";
import { fail, json, readJson, requireRole } from "@/lib/http.ts";
import { deliveryAction, resumeProductionDelivery } from "@/lib/delivery.ts";

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const denied = await requireRole(req, "admin");
  if (denied) return denied;
  const body = await readJson<{ action?: "merge" | "retry" | "resume-production"; head?: string; number?: number; tasks?: ReleaseTask[]; round?: number; sha?: string }>(req);
  const { id } = await params;
  if (body?.action === "resume-production") {
    if (typeof body.round !== "number" || !Number.isSafeInteger(body.round) || body.round < 2 || typeof body.sha !== "string" || !/^[a-f0-9]{7,64}$/.test(body.sha)) {
      return fail(400, "缺少当前任务轮次或已合并的生产版本");
    }
    return await resumeProductionDelivery(id, body.round, body.sha)
      ? json({ ok: true }) : fail(409, "当前轮次已有新改动或会话消息，或任务阶段已变化。请刷新后再操作。");
  }
  if (body?.action !== "merge" && body?.action !== "retry") return fail(400, "请选择交付操作");
  if (body.round !== undefined && (!Number.isSafeInteger(body.round) || body.round < 1)) return fail(400, "任务轮次无效");
  return await deliveryAction(id, body.action, body.head, body.number, body.tasks, body.round)
    ? json({ ok: true }) : fail(409, "任务或待合并提交已变化，请刷新后重试");
}
