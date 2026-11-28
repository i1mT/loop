import { fail, json, readJson, requireRole } from "@/lib/http.ts";
import { runIntegrations } from "@/lib/runtime/integrations.ts";
import { runsExternalIntegrationSweep } from "#loop-runtime-env";

// 补做反馈建任务、技术方案同步和飞书通知。只有 Cloudflare 网关需要 daemon 来叫；
// Node 网关自己有定时器，这里直接拒绝，避免两头一起扫。
export async function POST(req: Request) {
  const denied = await requireRole(req, "daemon");
  if (denied) return denied;
  if (!runsExternalIntegrationSweep) return fail(404, "这个网关自己处理后台任务");
  const body = await readJson<{ daemonId?: string }>(req);
  if (!body?.daemonId) return fail(400, "需要 daemonId");
  await runIntegrations();
  return json({ ok: true });
}
