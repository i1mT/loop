import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionMcpServers } from "../acp/agent-conn.ts";
import type { LoopDaemon } from "../daemon.ts";
import type { EnvironmentTestResult } from "../delivery.ts";
import { runPublishInSession } from "../publish-agent.ts";
import { reportScript, shellQuote } from "./progress.ts";
import { PUBLISH_TOOL, REPORT_TOOL, readReport } from "./result.ts";

export async function runReportedStage(
  d: LoopDaemon, sid: string, prompt: string, timeoutMs: number, active: () => boolean, mode: "test" | "publish" = "test",
): Promise<EnvironmentTestResult> {
  const dir = mkdtempSync(join(tmpdir(), "loop-stage-result-"));
  const label = mode === "publish" ? "发布" : "测试";
  const tool = mode === "publish" ? PUBLISH_TOOL : REPORT_TOOL;
  const args = [reportScript, dir, mode];
  const submit = [process.execPath, reportScript, dir, "submit"].map(shellQuote).join(" ");
  const mcpServers: SessionMcpServers = [{ name: "loop", command: process.execPath, args, env: [] }];
  const how = `调用 Loop 的 ${tool} 工具，传入 verdict（passed、failed 或 blocked）和 summary（结果摘要）。若工具不可见，用终端执行 ${submit} VERDICT '结果摘要'，把 VERDICT 替换为对应的英文值。`;
  try {
    let run = await runPublishInSession(d, sid, `${prompt}\n\n${how}`, timeoutMs, { resetWaiting: mode === "test", mcpServers, reportDir: dir });
    if (!active()) return { verdict: "blocked", output: "任务租约已失效。" };
    let report = readReport(dir);
    if (!report && run.state === "idle" && mode === "test") {
      run = await runPublishInSession(d, sid, `请提交刚完成的${label}结论。请说明实际执行结果和需要的条件，不要重复执行已经完成的操作。${how}`, timeoutMs, { reportDir: dir });
      if (!active()) return { verdict: "blocked", output: "任务租约已失效。" };
      report = readReport(dir);
    }
    if (run.state !== "idle") await d.cancel(sid, { local: true }).catch(() => undefined);
    if (report && run.state === "idle") return { verdict: report.verdict, output: report.summary };
    return run.state === "idle"
      ? { verdict: "unclear", output: `智能体没有调用工具提交${label}结论。` }
      : { verdict: "blocked", output: `${label}会话中断，请查看会话。` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
