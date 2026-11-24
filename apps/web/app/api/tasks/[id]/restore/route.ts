import { fail, json, requireRole } from "@/lib/http.ts";
import { resumeTaskWork } from "@/lib/task-conversation.ts";

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const denied = await requireRole(req, "admin");
  if (denied) return denied;
  const result = await resumeTaskWork((await params).id);
  return result.ok ? json(result, 202) : fail(result.status, result.error);
}
