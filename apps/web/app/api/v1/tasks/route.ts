import { fail, json, readJson } from "@/lib/http.ts";
import { getDb } from "@/lib/db.ts";
import { rateLimited } from "@/lib/integrations.ts";
import { projectFromApiKey } from "@/lib/project-key-auth.ts";
import { daemonSupportsSeed, readTaskRequest } from "@/lib/skill-handoff.ts";
import { submitFeedback } from "@/lib/batch.ts";

// API 接入：用项目 API 密钥把任务直接推送进来。POST /api/v1/tasks
// 请求头 Authorization: Bearer lp_…。continuation 表示从用户已经推送的提交接着做。
export async function POST(req: Request) {
  const auth = await projectFromApiKey(req);
  if (!auth) return fail(401, "API 密钥无效或已撤销");
  const limited = await rateLimited(await getDb(), auth.projectId, "api");
  if (limited) return fail(429, limited);
  const raw = await readJson<Record<string, unknown>>(req);
  let draft;
  try {
    draft = readTaskRequest(raw);
  } catch (e) {
    return fail(400, (e as Error).message);
  }
  try {
    const r = await submitFeedback({
      projectId: auth.projectId,
      title: draft.title,
      body: draft.body,
      priority: draft.priority,
      planReview: draft.planReview,
      releaseReview: draft.releaseReview,
      agent: draft.agent,
      source: "api",
      sourceRef: {
        keyId: auth.keyId,
        externalRef: draft.externalRef,
        ...(draft.seed ? { continuation: draft.seed } : {}),
      },
      idempotencyKey: draft.idempotencyKey,
      seed: draft.seed,
    });
    const t = r.task;
    let continuationReady: boolean | undefined;
    if (t && draft.seed) {
      const machine = await (await getDb())
        .prepare(`SELECT capabilities FROM machines WHERE id=?`)
        .bind(t.machine_id)
        .first<{ capabilities: unknown }>();
      continuationReady = daemonSupportsSeed(machine?.capabilities ?? null);
    }
    return json({
      ok: true,
      feedbackId: r.feedback.id,
      pooled: r.pooled,
      task: t
        ? {
            id: t.id,
            stage: t.stage,
            url: `${new URL(req.url).origin}/tasks/${t.id}`,
            ...(continuationReady === undefined ? {} : { continuationReady }),
          }
        : null,
    }, 201);
  } catch (e) {
    return fail(400, (e as Error).message);
  }
}
