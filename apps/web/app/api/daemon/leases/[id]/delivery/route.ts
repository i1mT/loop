import { fail, json, readJson, requireRole } from "@/lib/http.ts";
import { deliveryCandidates, reportDelivery, reservePipelineRetry, type DeliveryReport } from "@/lib/delivery.ts";

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const denied = await requireRole(req, "daemon");
  if (denied) return denied;
  const { id } = await params;
  const body = await readJson<DeliveryReport | { daemonId: string; candidates: true } | {
    daemonId: string; retry: Omit<Parameters<typeof reservePipelineRetry>[1], "daemonId">;
  }>(req);
  if (!body?.daemonId) return fail(400, "需要机器 ID");
  if ("candidates" in body) return json({ tasks: await deliveryCandidates(id, body.daemonId) });
  if ("retry" in body) {
    if (!body.retry || !Number.isInteger(body.retry.round)) return fail(400, "缺少重跑信息");
    return json({ status: await reservePipelineRetry(id, { ...body.retry, daemonId: body.daemonId }) });
  }
  if (!body.state || !Number.isInteger(body.round)) return fail(400, "缺少交付轮次或进度");
  return await reportDelivery(id, body) ? json({ ok: true }) : fail(409, "任务阶段或租约已变化");
}
