import { getDb } from "@/lib/db.ts";
import { getEnv } from "@/lib/env.ts";
import { fail, json, readJson, requireRole } from "@/lib/http.ts";
import { finishProjectInquiry, scanProjectInquiryReplies } from "@/lib/feishu/manager/inquiries.ts";
import { processFeishuCallbackJob } from "@/lib/feishu/jobs/runner.ts";
import { configuredPublicOrigin } from "@/lib/public-url.ts";
import { waitUntil } from "#loop-runtime-env";

export async function POST(req: Request) {
  const denied = await requireRole(req, "daemon");
  if (denied) return denied;
  const input = await readJson<{ id?: string; leaseId?: string; daemonId?: string; answer?: string; commitSha?: string | null }>(req);
  if (typeof input?.id !== "string" || typeof input.leaseId !== "string" || typeof input.daemonId !== "string" ||
      typeof input.answer !== "string" || !input.answer.trim() || input.answer.length > 6000 ||
      (input.commitSha !== null && (typeof input.commitSha !== "string" || !/^[a-f0-9]{40,64}$/.test(input.commitSha)))) {
    return fail(400, "调查结果格式不正确");
  }
  const db = await getDb();
  if (!await finishProjectInquiry(db, { id: input.id, daemonId: input.daemonId, leaseId: input.leaseId, answer: input.answer, commitSha: input.commitSha })) {
    return fail(409, "调查已结束、租约已过期，或项目权限已变化");
  }
  const encryptionKey = getEnv().FEISHU_ENCRYPTION_KEY;
  const origin = configuredPublicOrigin();
  if (origin && encryptionKey) {
    waitUntil(scanProjectInquiryReplies(db, input.id).then(() => processFeishuCallbackJob(db, encryptionKey, origin, "project-inquiry:" + input.id))
      .catch(() => console.error("feishu_project_inquiry_reply_failed")));
  }
  return json({ ok: true });
}
