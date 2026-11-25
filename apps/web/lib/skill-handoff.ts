import { parseSeed, type SeedRef } from "@loop/core";

export interface TaskDraft {
  title: string;
  body: string;
  priority: "low" | "normal" | "urgent";
  planReview: boolean;
  releaseReview: boolean;
  agent?: string;
  externalRef: unknown;
  idempotencyKey?: string;
  seed: SeedRef | null;
}

/** 项目 API 创建任务的请求体。continuation 表示从用户已经推送的提交接着做。 */
export function readTaskRequest(body: Record<string, unknown> | null): TaskDraft {
  if (!body) throw new Error("请求体不是合法 JSON");
  const title = typeof body.title === "string" ? body.title.trim() : "";
  if (!title) throw new Error("缺少 title");
  if (title.length > 200) throw new Error("title 最长 200 字");
  const priority = body.priority == null || body.priority === "" ? "normal" : String(body.priority);
  if (priority !== "low" && priority !== "normal" && priority !== "urgent") {
    throw new Error("priority 只能是 low、normal、urgent");
  }
  const text = body.body == null ? "" : String(body.body);
  if (text.length > 20000) throw new Error("body 最长 20000 字");
  let idempotencyKey: string | undefined;
  if (body.idempotencyKey != null && body.idempotencyKey !== "") {
    idempotencyKey = String(body.idempotencyKey);
    if (!/^[A-Za-z0-9:._-]{1,200}$/.test(idempotencyKey)) {
      throw new Error("idempotencyKey 只能包含字母、数字、冒号、点、下划线和短横线，最长 200");
    }
  }
  const agent = body.agent == null || body.agent === "" ? undefined : String(body.agent);
  return {
    title,
    body: text,
    priority,
    planReview: body.planReview === true,
    releaseReview: body.releaseReview !== false,
    agent,
    externalRef: body.externalRef ?? null,
    idempotencyKey,
    seed: parseSeed(body.continuation ?? null),
  };
}

export function daemonSupportsSeed(capabilities: unknown): boolean {
  const value = typeof capabilities === "string" ? JSON.parse(capabilities) as unknown : capabilities;
  return !!value && typeof value === "object" && (value as { seed?: unknown }).seed === true;
}
