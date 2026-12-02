import { getDb } from "@/lib/db.ts";
import { getEnv } from "@/lib/env.ts";
import { fail, json, readJson, requireRole } from "@/lib/http.ts";
import { heartbeatProjectInquiry, reportProjectInquiryProgress } from "@/lib/feishu/manager/inquiries.ts";
import { processFeishuCallbackJob } from "@/lib/feishu/jobs/runner.ts";
import { configuredPublicOrigin } from "@/lib/public-url.ts";
import { waitUntil } from "#loop-runtime-env";

/**
 * 项目问答的调查还在进行：续租约，必要时带上进度摘要发一条话题回复。
 * 不带 summary 只续租约。租约已经失效时返回 409，执行机应当停手。
 */
export async function POST(req: Request) {
  const denied = await requireRole(req, "daemon");
  if (denied) return denied;
  const input = await readJson<{ id?: string; leaseId?: string; daemonId?: string; summary?: string }>(req);
  if (typeof input?.id !== "string" || typeof input.leaseId !== "string" || typeof input.daemonId !== "string" ||
      (input.summary !== undefined && (typeof input.summary !== "string" || input.summary.length > 2000))) {
    return fail(400, "进度格式不正确");
  }
  const db = await getDb();
  const lease = { id: input.id, leaseId: input.leaseId, daemonId: input.daemonId };
  if (!await heartbeatProjectInquiry(db, lease)) return fail(409, "调查已结束、租约已过期，或项目权限已变化");
  if (!input.summary?.trim()) return json({ ok: true });
  const result = await reportProjectInquiryProgress(db, { ...lease, summary: input.summary.trim() });
  const encryptionKey = getEnv().FEISHU_ENCRYPTION_KEY;
  const origin = configuredPublicOrigin();
  if (result.status === "sent" && origin && encryptionKey) {
    waitUntil(processFeishuCallbackJob(db, encryptionKey, origin, result.key)
      .catch(() => console.error("feishu_project_inquiry_progress_failed")));
  }
  return json({ ok: true, status: result.status });
}
