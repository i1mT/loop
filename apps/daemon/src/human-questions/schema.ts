import { NeedsYouRequest } from "@loop/core";

export const ASK_HUMAN = "ask_human";

/** 工具入参不携带任务、轮次或答题人。由 Loop 根据当前会话确定。 */
export function parseQuestion(raw: unknown) {
  const data = raw as Record<string, unknown> | null;
  if (!data || typeof data.evidence !== "string" || !data.evidence.trim() || data.evidence.length > 4000)
    throw new Error("请提供已查到的事实，最多 4000 字");
  const question = NeedsYouRequest.parse({
    reason: "agent", question: data.question, options: data.options, suggestion: data.suggestion,
  });
  if (!question.question.trim() || question.question.length > 500 || (question.suggestion?.length ?? 0) > 1000 ||
      question.options.length < 2 || new Set(question.options.map(o => o.id)).size !== question.options.length ||
      question.options.some(o => !/^[a-zA-Z0-9_-]{1,40}$/.test(o.id) || !o.label.trim() || o.label.length > 80 || (o.consequence?.length ?? 0) > 500))
    throw new Error("请提供一个简短问题和 2–6 个不同的选项，每个选项使用独立的英文 ID");
  return { ...question, evidence: data.evidence.trim() };
}
