import { fail, json, requireRole } from "@/lib/http.ts";
import { getDb } from "@/lib/db.ts";
import { requestUserId } from "@/lib/machine-access/request.ts";
import { requestSetupChecks } from "@/lib/project-setup.ts";
import { getProject } from "@/lib/tasks.ts";

export async function POST(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const denied = await requireRole(_req, "admin");
  if (denied) return denied;
  const { id } = await ctx.params;
  const project = await getProject(id, requestUserId(_req));
  if (!project) return fail(404, "项目不存在");
  await requestSetupChecks(await getDb(), id, (project.bindings ?? []).map((binding) => binding.machineId));
  return json({ ok: true });
}
