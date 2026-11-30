import { fail, json, readJson, requireRole } from "@/lib/http.ts";
import { enqueueForTask } from "@/lib/daemon-api.ts";
import { getDb } from "@/lib/db.ts";
import { getHumanQuestion, respondToHumanQuestion } from "@/lib/human-questions.ts";
import { requestUserId } from "@/lib/machine-access/request.ts";

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const denied = await requireRole(req, "admin");
  if (denied) return denied;
  const { id } = await params;
  const body = await readJson<{ requestId?: string; optionId?: string; responseKind?: string; text?: string }>(req);
  if (typeof body?.requestId === "string") {
    const db = await getDb();
    const q = await getHumanQuestion(db, body.requestId);
    if (q) {
      const userId = requestUserId(req);
      if (!userId || q.taskId !== id) return fail(404, "问题不存在");
      const text = typeof body.text === "string" ? body.text : "";
      const response = typeof body.optionId === "string"
        ? { kind: "choose" as const, optionId: body.optionId, text }
        : { kind: body.responseKind === "clarify" ? "clarify" as const : "answer" as const, text };
      const result = await respondToHumanQuestion(db, q, userId, q.spaceId, response, "web:" + crypto.randomUUID());
      return result.ok ? json(result, 202) : fail(409, result.error);
    }
    if (body.responseKind) return fail(404, "问题不存在");
  }
  if (typeof body?.optionId !== "string" || !body.optionId) return fail(400, "需要 optionId");
  const r = await enqueueForTask(id, { kind: "decision", requestId: body.requestId, optionId: body.optionId });
  return r.ok ? json({ ok: true }, 202) : fail(409, r.error ?? "失败");
}
