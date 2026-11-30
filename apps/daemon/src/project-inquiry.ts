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

const run = promisify(execFile);

export async function investigateProject(inquiry: ProjectInquiry, spec: AgentSpec, shutdown?: AbortSignal) {
  const signal = AbortSignal.any([AbortSignal.timeout(120_000), ...(shutdown ? [shutdown] : [])]);
  const dir = await mkdtemp(join(tmpdir(), "loopd-inquiry-"));
  const checkout = join(dir, "code");
  const archive = join(dir, "code.tar");
  let connection: AgentConn | undefined;
  let stage = "仓库读取失败。请检查项目绑定的本地路径和 Git 提交。";
  try {
    const { stdout } = await run("git", ["rev-parse", "--verify", "HEAD^{commit}"], { cwd: inquiry.repoPath, signal });
    const commitSha = stdout.trim();
    await mkdir(checkout);
    await run("git", ["archive", "--format=tar", `--output=${archive}`, commitSha], { cwd: inquiry.repoPath, signal });
    await run("tar", ["-xf", archive, "-C", checkout], { signal });
    await rm(archive);
    stage = "项目 agent 没能完成调查。请确认该机器的智能体能正常运行，再试一次。";
    let answer = "";
    connection = await AgentConn.open(spec, {
      cwd: checkout,
      signal,
      onUpdate: (_session, update) => {
        if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
          answer = (answer + update.content.text).slice(0, 5800);
        }
      },
      onPermission: async (request) => {
        const kind = request.toolCall.kind;
        const allow = kind === "read" || kind === "search" || kind === "think";
        const option = request.options.find(o => o.kind === (allow ? "allow_once" : "reject_once"));
        return option ? { optionId: option.optionId } : "cancelled";
      },
    });
    const { sessionId, configOptions } = await connection.newSession(checkout);
    await applyModelConfig(connection, sessionId, configOptions as ConfigOption[] | undefined, inquiry);
    const stop = await connection.prompt(sessionId, [
      "你负责回答这个项目本身的问题。依据项目材料和用户给出的上下文作出判断。需要查证时阅读目录里的代码与文档，并注明相对路径和行号。把确认的事实、推测和建议写清楚，证据不足时向用户问具体问题。调查期间保持目录内容不变，只使用只读文件和搜索工具。用中文回复。",
      "\n问题\n" + inquiry.question,
    ].join("\n"));
    signal.throwIfAborted();
    return stop === "end_turn" && answer.trim()
      ? { answer: answer.trim(), commitSha }
      : { answer: stage, commitSha: null };
  } catch {
    return { answer: signal.aborted ? "代码调查未在规定时间内完成。可以缩小问题范围后重试。" : stage, commitSha: null };
  } finally {
    await connection?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
}
