import { createHash } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { SessionMcpServers } from "../acp/agent-conn.ts";
import { PROGRESS_TOOL } from "./result.ts";

const reportScript = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./report-tool.ts" : "./report-tool.js", import.meta.url));
const shellQuote = (arg: string) => `'${arg.replaceAll("'", "'\\''")}'`;

export function progressDirectory(dataDir: string, leaseId: string, round: number): string {
  const key = createHash("sha256").update(`${leaseId}:${round}`).digest("hex");
  const dir = resolve(dataDir, "task-progress", key);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function progressTools(dir: string): SessionMcpServers {
  return [{ name: "loop", command: process.execPath, args: [reportScript, dir, "progress"], env: [] }];
}

export function progressInstruction(dir: string): string {
  const submit = [process.execPath, reportScript, dir, "submit-progress"].map(shellQuote).join(" ");
  return `\n\n## Loop 任务推进\n确实需要人提供条件时，调用 ${PROGRESS_TOOL}，传 action=blocked，在 summary 写清楚缺什么、下一步需要谁做什么，然后结束本轮。若本轮正在处理上一轮生产部署或回归的问题，且外部条件已修好并验证、工作树没有代码改动，传 action=resume_production，写明验证结果。Loop 会接回已有生产版本并继续部署和回归。有代码改动时走正常提交和发布流程。工具不可见时，可在终端执行 ${submit} ACTION '说明'。`;
}

export function clearProgress(dir: string): void {
  rmSync(join(dir, "result.json"), { force: true });
}
