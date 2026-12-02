import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { AgentConn, type AgentSpec } from "./acp/agent-conn.ts";
import { applyModelConfig, type ConfigOption } from "./agent-options.ts";

export interface ProjectInquiry {
  id: string;
  leaseId: string;
  repoPath: string;
  agent: string;
  model: string | null;
  effort: string | null;
  question: string;
}

/** 调查期间发给网关的信号。心跳让网关知道这台机器还在查；进度会转成一条飞书话题回复。 */
export interface InquiryHooks {
  /** 每隔 heartbeatMs 调用一次，用来续租约。返回 false 表示租约已经失效，应当停止。 */
  heartbeat?: () => Promise<boolean>;
  /** 每隔 progressMs 调用一次，带上到目前为止的摘要。 */
  progress?: (summary: string) => Promise<void>;
  heartbeatMs?: number;
  progressMs?: number;
  /** 连续这么久没有任何输出才算卡死。 */
  stallMs?: number;
}

const run = promisify(execFile);

export const INQUIRY_HEARTBEAT_MS = 30_000;
export const INQUIRY_PROGRESS_MS = 120_000;
export const INQUIRY_STALL_MS = 10 * 60_000;

/** 从已经输出的文字里取最近的一段，作为进度摘要。 */
export function progressSummary(output: string, limit = 400): string {
  const text = output.replace(/\s+/g, " ").trim();
  if (!text) return "";
  return text.length <= limit ? text : "…" + text.slice(-limit);
}

export async function investigateProject(
  inquiry: ProjectInquiry,
  spec: AgentSpec,
  shutdown?: AbortSignal,
  hooks: InquiryHooks = {},
) {
  // 不设总时限：只要 agent 还有输出就一直等。连续没有动静才算卡死，关机时立刻停止。
  const control = new AbortController();
  const stalled = Symbol("stalled");
  const lost = Symbol("lost");
  let reason: symbol | undefined;
  const stop = (why: symbol) => {
    reason ??= why;
    control.abort();
  };
  const signal = AbortSignal.any([control.signal, ...(shutdown ? [shutdown] : [])]);
  const stallMs = hooks.stallMs ?? INQUIRY_STALL_MS;
  const dir = await mkdtemp(join(tmpdir(), "loopd-inquiry-"));
  const checkout = join(dir, "code");
  const archive = join(dir, "code.tar");
  let connection: AgentConn | undefined;
  let stage = "仓库读取失败。请检查项目绑定的本地路径和 Git 提交。";
  let answer = "";
  let lastActivity = Date.now();
  let lastReported = "";
  const timers: ReturnType<typeof setInterval>[] = [];
  const touch = () => { lastActivity = Date.now(); };
  try {
    timers.push(setInterval(() => {
      if (Date.now() - lastActivity > stallMs) stop(stalled);
    }, Math.min(5_000, Math.max(10, Math.floor(stallMs / 4)))));
    if (hooks.heartbeat) {
      timers.push(setInterval(() => {
        void hooks.heartbeat!().then((alive) => { if (!alive) stop(lost); }).catch(() => undefined);
      }, hooks.heartbeatMs ?? INQUIRY_HEARTBEAT_MS));
    }
    if (hooks.progress) {
      timers.push(setInterval(() => {
        const summary = progressSummary(answer);
        // 没有新内容就不重复发，避免群里刷屏。
        if (!summary || summary === lastReported) return;
        lastReported = summary;
        void hooks.progress!(summary).catch(() => undefined);
      }, hooks.progressMs ?? INQUIRY_PROGRESS_MS));
    }
    const { stdout } = await run("git", ["rev-parse", "--verify", "HEAD^{commit}"], { cwd: inquiry.repoPath, signal });
    const commitSha = stdout.trim();
    await mkdir(checkout);
    await run("git", ["archive", "--format=tar", `--output=${archive}`, commitSha], { cwd: inquiry.repoPath, signal });
    await run("tar", ["-xf", archive, "-C", checkout], { signal });
    await rm(archive);
    stage = "项目 agent 没能完成调查。请确认该机器的智能体能正常运行，再试一次。";
    touch();
    connection = await AgentConn.open(spec, {
      cwd: checkout,
      signal,
      onUpdate: (_session, update) => {
        // 消息、思考、工具调用都算在工作，不只是文字回复。
        touch();
        if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
          answer = (answer + update.content.text).slice(0, 5800);
        }
      },
      onPermission: async (request) => {
        touch();
        const kind = request.toolCall.kind;
        const allow = kind === "read" || kind === "search" || kind === "think";
        const option = request.options.find(o => o.kind === (allow ? "allow_once" : "reject_once"));
        return option ? { optionId: option.optionId } : "cancelled";
      },
    });
    const { sessionId, configOptions } = await connection.newSession(checkout);
    await applyModelConfig(connection, sessionId, configOptions as ConfigOption[] | undefined, inquiry);
    touch();
    const outcome = await connection.prompt(sessionId, [
      "你负责回答这个项目本身的问题。依据项目材料和用户给出的上下文作出判断。需要查证时阅读目录里的代码与文档，并注明相对路径和行号。把确认的事实、推测和建议写清楚，证据不足时向用户问具体问题。调查期间保持目录内容不变，只使用只读文件和搜索工具。用中文回复。",
      "\n问题\n" + inquiry.question,
    ].join("\n"));
    signal.throwIfAborted();
    return outcome === "end_turn" && answer.trim()
      ? { answer: answer.trim(), commitSha }
      : { answer: stage, commitSha: null };
  } catch {
    if (reason === stalled) {
      return { answer: `项目 agent 连续 ${Math.round(stallMs / 60_000)} 分钟没有任何输出，已停止。可以缩小问题范围后重试。`, commitSha: null };
    }
    return { answer: shutdown?.aborted || reason === lost ? "代码调查被中断。" : stage, commitSha: null, interrupted: reason === lost || !!shutdown?.aborted };
  } finally {
    for (const timer of timers) clearInterval(timer);
    await connection?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
}
