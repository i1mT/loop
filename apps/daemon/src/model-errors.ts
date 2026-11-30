/** 智能体一轮因模型服务暂时故障而失败时，在原会话里自动重试的间隔。 */
export const MODEL_RETRY_DELAYS_MS = [15_000, 60_000, 180_000];

/** 已经有输出之后才失败时，不能把原提示词再发一遍，只让智能体接着做。 */
export const MODEL_RETRY_CONTINUE_PROMPT =
  "刚才因为模型服务暂时出错，这一轮被中断了。请检查工作树的当前状态，从中断的地方继续完成上一条要求，不要重复已经完成的工作，完成后照常交接。";

// 凭证、额度、权限问题不会自己恢复，必须交给人。
const NEEDS_PERSON = /\b(?:401|402|403)\b|invalid[ _-]?(?:api[ _-]?)?key|invalid[ _-]?(?:token|credentials)|authentication|unauthori[sz]ed|permission denied|insufficient|quota|billing|credit balance|payment/i;

const TRANSIENT = new RegExp([
  String.raw`API Error:\s*(?:5\d\d|429|408)\b`,
  "overloaded",
  String.raw`rate[ _-]?limit`,
  "too many requests",
  "service unavailable",
  "bad gateway",
  "gateway time-?out",
  "no available channel",
  "Failed to get available channel",
  "usually temporary",
  "temporarily",
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "socket hang up",
  String.raw`\bEOF\b`,
  "stream (?:closed|ended) (?:unexpectedly|prematurely)",
].join("|"), "i");

/** 模型服务的暂时性故障（5xx、限流、网络中断），等一会儿重试就可能恢复。 */
export function isTransientModelError(message: string): boolean {
  return !NEEDS_PERSON.test(message) && TRANSIENT.test(message);
}
