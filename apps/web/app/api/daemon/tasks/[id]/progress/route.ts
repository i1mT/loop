import { fail, json, readJson, requireRole } from "@/lib/http.ts";
import { markTaskNeedsYou } from "@/lib/daemon-api.ts";
import { resumePreviewDelivery, resumeProductionDelivery } from "@/lib/delivery.ts";

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const denied = await requireRole(req, "daemon");
  if (denied) return denied;
  const { id } = await params;
  const body = await readJson<{ daemonId?: unknown; leaseId?: unknown; sessionId?: unknown; round?: unknown; action?: unknown; summary?: unknown }>(req);
  if (!body) return fail(400, "缺少任务推进请求");
  const { daemonId, leaseId, sessionId, round, action, summary } = body;
  if (typeof daemonId !== "string" || !daemonId || typeof leaseId !== "string" || !leaseId ||
    typeof sessionId !== "string" || !sessionId || typeof round !== "number" || !Number.isSafeInteger(round) || round < 1 ||
    typeof summary !== "string" || !summary.trim() || summary.length > 1500) {
    return fail(400, "缺少有效的会话、轮次或说明");
  }
  if (action === "blocked") {
    const result = await markTaskNeedsYou(id, leaseId, daemonId, summary.trim(), { round, sessionId });
    return result.ok ? json({ ok: true }) : fail(result.status, result.error ?? "任务状态已变化");
  }
  if (action === "resume_production" || action === "resume_preview") {
    const resume = action === "resume_production" ? resumeProductionDelivery : resumePreviewDelivery;
    const ok = await resume(id, round, { daemonId, leaseId, sessionId, summary: summary.trim() });
    return ok ? json({ ok: true }) : fail(409, "当前会话无法接回已合入的部署版本");
  }
  return fail(400, "未知的任务推进动作");
}
