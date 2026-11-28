import { fail, json, readJson, requireRole } from "@/lib/http.ts";
import { getDb } from "@/lib/db.ts";
import { saveSetupReport, type SetupResultItem } from "@/lib/project-setup.ts";

export async function POST(req: Request) {
  const denied = await requireRole(req, "daemon");
  if (denied) return denied;
  const body = await readJson<{ daemonId?: string; projectId?: string; items?: SetupResultItem[] }>(req);
  if (!body?.daemonId || !body.projectId || !Array.isArray(body.items)) return fail(400, "需要 daemonId、projectId 和 items");
  const items = body.items.filter((item) => item && typeof item.id === "string" && typeof item.ok === "boolean" && typeof item.detail === "string")
    .map((item) => ({ id: item.id, ok: item.ok, detail: item.detail.slice(0, 300) }));
  const saved = await saveSetupReport(await getDb(), body.projectId, body.daemonId, items);
  if (!saved) return fail(404, "这台机器没有绑定该项目");
  return json({ ok: true });
}
