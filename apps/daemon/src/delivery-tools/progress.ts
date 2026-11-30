import { createHash } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { SessionMcpServers } from "../acp/agent-conn.ts";
import { PROGRESS_TOOL } from "./result.ts";

export const reportScript = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./report-tool.ts" : "./report-tool.js", import.meta.url));
export const shellQuote = (arg: string) => `'${arg.replaceAll("'", "'\\''")}'`;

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
  const plan = [process.execPath, reportScript, dir, "submit-plan"].map(shellQuote).join(" ");
  return `\n\n## Loop 任务推进\n完成开发并验证改动后，调用 ${PROGRESS_TOOL}，传 action=development_complete，在 summary 写清楚改动和验证结果，然后结束本轮。Loop 会检查工作树、提交改动、创建 PR/MR，并进入项目配置的审核或部署流程。仅在聊天里说完成不会交接任务。方案分析阶段用 submit_technical_plan 提交方案，工具不可见时可执行 ${plan} '标题' 'Markdown 正文'。确实需要人提供条件时，传 action=blocked，在 summary 写清楚缺什么、下一步需要谁做什么，然后结束本轮。若本轮正在处理预览或生产环境的问题，且外部条件已修好并验证、工作树没有代码改动，按环境传 action=resume_preview 或 action=resume_production，写明验证结果。Loop 会接回已合入的版本并继续部署和测试。有代码改动时请用 development_complete。工具不可见时，可在终端执行 ${submit} ACTION '说明'。`;
}

export function clearProgress(dir: string): void {
  rmSync(join(dir, "result.json"), { force: true });
}
