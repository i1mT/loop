// 假 ACP 智能体，仅用于测试。按提示词里的关键字触发场景：
//   write:<相对路径>:<内容>  编辑文件（需要权限）
//   danger                    执行一个非安全命令（需要权限）
//   sleep                     启动孙进程并长时间运行，直到被取消（孙进程 pid 写入 FAKE_PID_FILE）
//   crash                     发出一条消息后直接退出（模拟崩溃）
//   silent                    不输出任何内容就 end_turn（模拟被适配器吞掉的模型报错）
//   fixture-transient:N       前 N 次提示抛出模型服务暂时错误（503），之后正常；fixture-transient-after-output:N 先输出一段再抛出
//   fixture-fatal             抛出凭证无效错误（不应自动重试）
//   fixture-slow-inquiry:N    每 100ms 输出一段文字，共 N 段后结束（模拟一直在工作的长调查）
//   fixture-silent-inquiry    不输出任何内容，直到被取消（模拟卡死）
//   其它                      回显
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { PLAN_TOOL, PROGRESS_TOOL, PUBLISH_TOOL, REPORT_TOOL, type WorkReport, type TestReport } from "../delivery-tools/result.ts";

const cwds = new Map<string, string>();
const cancelled = new Set<string>();
const transientSeen = new Map<string, number>();
const servers = new Map<string, acp.LoadSessionRequest["mcpServers"]>();

async function reportToLoop(sessionId: string, input: TestReport | WorkReport): Promise<void> {
  const server = servers.get(sessionId)?.find((entry) => entry.name === "loop");
  if (!server || !("command" in server)) throw new Error("Loop 测试工具没有注入到原会话");
  const toolName = "action" in input ? input.action === "submit_plan" ? PLAN_TOOL : PROGRESS_TOOL : server.args.includes("publish") ? PUBLISH_TOOL : REPORT_TOOL;
  if (process.env.FAKE_TEST_CLI && "verdict" in input) {
    execFileSync(server.command, [...server.args.slice(0, 2), "submit", input.verdict, input.summary]);
    return;
  }
  const transport = new StdioClientTransport({ command: server.command, args: server.args });
  const mcp = new McpClient({ name: "fake-agent", version: "1.0.0" });
  try {
    await mcp.connect(transport);
    const { tools } = await mcp.listTools();
    if (!tools.some((tool) => tool.name === toolName)) throw new Error("找不到结果工具");
    const result = await mcp.callTool({ name: toolName, arguments: { ...input } });
    if (result.isError) throw new Error(JSON.stringify(result.content));
  } finally {
    await mcp.close();
  }
}
const OPTIONS = [
  { optionId: "allow", name: "允许", kind: "allow_once" },
  { optionId: "reject", name: "拒绝", kind: "reject_once" },
];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Client = { notify: (m: string, p: unknown) => Promise<void>; request: (m: string, p: unknown) => Promise<any> };

async function say(client: Client, sessionId: string, text: string): Promise<void> {
  await client.notify("session/update", { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } });
}

async function ask(client: Client, sessionId: string, toolCall: Record<string, unknown>): Promise<boolean> {
  const r = await client.request("session/request_permission", { sessionId, toolCall, options: OPTIONS });
  return r.outcome?.outcome === "selected" && r.outcome.optionId === "allow";
}

async function runPrompt(sessionId: string, text: string, client: Client): Promise<{ stopReason: acp.StopReason }> {
  const cwd = cwds.get(sessionId) ?? process.cwd();

  const transient = text.match(/fixture-transient(-after-output)?:(\d+)/);
  if (transient) {
    const seen = transientSeen.get(sessionId) ?? 0;
    if (seen < Number(transient[2])) {
      transientSeen.set(sessionId, seen + 1);
      if (transient[1]) await say(client, sessionId, "先做了一部分");
      throw acp.RequestError.internalError({}, "API Error: 503 service unavailable: no available channel. This is a server-side issue, usually temporary");
    }
  }
  if (text.includes("fixture-fatal")) throw acp.RequestError.internalError({}, "API Error: 401 invalid api key");

  const progress = text.match(/fixture-progress:(blocked|resume|dirty|complete|text-only)/)?.[1];
  if (progress) {
    if (["dirty", "complete", "text-only"].includes(progress)) {
      writeFileSync(join(cwd, "progress-fixture.txt"), "待发布的改动\n");
    }
    if (progress === "text-only") {
      await say(client, sessionId, "开发已完成，可以部署。");
    } else {
      const action = progress === "complete" ? "development_complete" : progress === "blocked" ? "blocked" : "resume_production";
      await reportToLoop(sessionId, { action, summary: "独立测试任务的说明" });
      if (progress !== "complete") await say(client, sessionId, "已提交任务推进请求。");
    }
    return { stopReason: "end_turn" };
  }

  const slow = text.match(/fixture-slow-inquiry:(\d+)/);
  if (slow) {
    for (let i = 1; i <= Number(slow[1]); i++) {
      if (cancelled.has(sessionId)) { cancelled.delete(sessionId); return { stopReason: "cancelled" }; }
      await say(client, sessionId, `第${i}段发现。`);
      await sleep(100);
    }
    return { stopReason: "end_turn" };
  }
  if (text.includes("fixture-silent-inquiry")) {
    for (let i = 0; i < 400; i++) {
      if (cancelled.has(sessionId)) { cancelled.delete(sessionId); return { stopReason: "cancelled" }; }
      await sleep(50);
    }
    return { stopReason: "end_turn" };
  }

  if (text.includes("fixture-read-project")) {
    const value = readFileSync(join(cwd, "a.txt"), "utf8").trim();
    const workingTreeOnly = existsSync(join(cwd, "draft.txt"));
    await say(client, sessionId, `a.txt:1 ${value}。未提交草稿：${workingTreeOnly ? "有" : "无"}`);
    return { stopReason: "end_turn" };
  }

  if (text.startsWith("business-question")) {
    const server = servers.get(sessionId)?.find((entry) => entry.name === "loop-human");
    if (!server || !("command" in server)) throw new Error("缺少业务提问工具");
    const mcp = new McpClient({ name: "fake-agent", version: "1.0.0" });
    try {
      await mcp.connect(new StdioClientTransport({ command: server.command, args: server.args }));
      for (let retry = 0; retry < 2; retry++) {
        const response = await mcp.callTool({ name: "ask_human", arguments: {
          question: "是否保留旧导出格式？", evidence: "旧版用固定列序号读取。",
          options: [{ id: "keep", label: "保留" }, { id: "replace", label: "替换" }],
        } });
        if (response.isError) throw new Error(JSON.stringify(response.content));
      }
    } finally {
      await mcp.close();
    }
    return { stopReason: "end_turn" };
  }
  if (process.env.FAKE_DELIVERY === "1") {
    if (text.includes("本轮要求：先形成技术方案")) {
      const plan = ["背景", "目标", "技术实现", "改动点", "验证方式", "风险与回滚"]
        .map((section) => `## ${section}\n说明在一次性仓库里的实现、验证与维护步骤。`).join("\n");
      if (process.env.FAKE_PLAN_TEXT_ONLY) await say(client, sessionId, `<loop-technical-plan>\n# 交付流程验证\n${plan}\n</loop-technical-plan>`);
      else await reportToLoop(sessionId, { action: "submit_plan", title: "交付流程验证", markdown: plan });
      return { stopReason: "end_turn" };
    }
    if (text.includes("【Loop 方案执行")) {
      writeFileSync(join(cwd, "delivery-fixture.txt"), "example\n");
      await reportToLoop(sessionId, { action: "development_complete", summary: "已完成一次性仓库的改动。" });
      return { stopReason: "end_turn" };
    }
    if (process.env.FAKE_PRODUCTION_REPAIR && text.startsWith("生产验证失败")) {
      writeFileSync(join(cwd, "production-fix.txt"), "fixed\n");
      await reportToLoop(sessionId, { action: "development_complete", summary: "已完成生产回归修复。" });
      return { stopReason: "end_turn" };
    }
    if (text.includes("环境流水线已成功") && text.includes("fixture password")) {
      if (process.env.FAKE_PRODUCTION_REPAIR && text.startsWith("生产") && !existsSync(join(cwd, "production-fix.txt"))) {
        await reportToLoop(sessionId, { verdict: "failed", summary: "生产回归发现功能异常。" });
        await say(client, sessionId, "已经通过工具提交生产回归结果。");
        return { stopReason: "end_turn" };
      }
      if (!process.env.FAKE_TEST_TEXT_ONLY && !process.env.FAKE_PREVIEW_FAILURE) {
        await reportToLoop(sessionId, { verdict: "passed", summary: "已执行环境测试。" });
      }
      await say(client, sessionId, "环境测试完成。\n测试结果:通过");
      return { stopReason: "end_turn" };
    }
    if (text.includes("请提交刚完成的测试结论")) {
      if (process.env.FAKE_PREVIEW_FAILURE) {
        await reportToLoop(sessionId, { verdict: "failed", summary: "预览字号仍不正确。" });
      }
      await say(client, sessionId, "测试结果:通过");
      return { stopReason: "end_turn" };
    }
  }

  const w = text.match(/write:([^:]+):(.*)/s);
  if (w) {
    const [, rel, content] = w;
    const path = join(cwd, rel);
    const toolCall = { toolCallId: `tc-${randomUUID().slice(0, 8)}`, title: `编辑 ${rel}`, kind: "edit", status: "pending", locations: [{ path }], rawInput: { file_path: path } };
    await client.notify("session/update", { sessionId, update: { sessionUpdate: "tool_call", ...toolCall } });
    if (await ask(client, sessionId, toolCall)) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `${content}\n`);
      await client.notify("session/update", { sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: toolCall.toolCallId, status: "completed" } });
      await say(client, sessionId, `已写入 ${rel}`);
    } else {
      await client.notify("session/update", { sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: toolCall.toolCallId, status: "failed" } });
      await say(client, sessionId, "编辑被拒绝");
    }
    return { stopReason: "end_turn" };
  }

  // commitfile:<路径>:<内容> 写入文件并提交到任务分支（用于测试主分支前进后的自愈）
  const c = text.match(/commitfile:([^:]+):(.*)/s);
  if (c) {
    const [, rel, content] = c;
    mkdirSync(dirname(join(cwd, rel)), { recursive: true });
    writeFileSync(join(cwd, rel), `${content}\n`);
    execFileSync("git", ["add", "-A"], { cwd });
    execFileSync("git", ["commit", "-q", "-m", `fake: ${rel}`], { cwd });
    await say(client, sessionId, `已提交 ${rel}`);
    return { stopReason: "end_turn" };
  }

  if (text.includes("danger")) {
    const toolCall = { toolCallId: `tc-${randomUUID().slice(0, 8)}`, title: "执行 rm", kind: "execute", status: "pending", rawInput: { command: "rm -rf build" } };
    if (await ask(client, sessionId, toolCall)) await say(client, sessionId, "已执行");
    else await say(client, sessionId, "命令被拒绝");
    return { stopReason: "end_turn" };
  }

  if (text.includes("sleep")) {
    const gc = spawn("sleep", ["300"], { stdio: "ignore" });
    if (process.env.FAKE_PID_FILE) writeFileSync(process.env.FAKE_PID_FILE, String(gc.pid));
    for (let i = 0; i < 400; i++) {
      if (cancelled.has(sessionId)) {
        cancelled.delete(sessionId);
        return { stopReason: "cancelled" };
      }
      await sleep(50);
    }
    return { stopReason: "end_turn" };
  }

  if (text.includes("publish-progress")) {
    for (let i = 0; i < 8; i++) {
      await say(client, sessionId, `发布步骤 ${i + 1}\n`);
      await sleep(50);
    }
    if (text.includes(PUBLISH_TOOL) && !text.includes("publish-text-only")) {
      await reportToLoop(sessionId, { verdict: "passed", summary: "已验证发布成功" });
    }
    await say(client, sessionId, "发布结果：成功");
    return { stopReason: "end_turn" };
  }

  if (text.includes("stall")) {
    // 不输出任何内容，直到被取消（模拟卡住）
    for (let i = 0; i < 400; i++) {
      if (cancelled.has(sessionId)) {
        cancelled.delete(sessionId);
        return { stopReason: "cancelled" };
      }
      await sleep(50);
    }
    return { stopReason: "end_turn" };
  }

  if (text.includes("silent")) return { stopReason: "end_turn" };

  if (text.includes("crash")) {
    await say(client, sessionId, "即将崩溃");
    await sleep(100);
    process.exit(9);
  }

  await say(client, sessionId, `回显：${text}`);
  return { stopReason: "end_turn" };
}

const app = acp
  .agent({ name: "fake-agent" })
  // FAKE_RESUME_ONLY=1：模拟 dsh——没有 session/load，只有不重放历史的 session/resume
  .onRequest("initialize", async () => ({
    protocolVersion: 1,
    agentCapabilities: process.env.FAKE_RESUME_ONLY ? { sessionCapabilities: { resume: {} } } : { loadSession: true },
  }))
  .onRequest("session/new", async ({ params }) => {
    const sessionId = randomUUID();
    cwds.set(sessionId, params.cwd);
    servers.set(sessionId, params.mcpServers);
    return { sessionId };
  })
  .onRequest("session/set_mode", async () => ({}))
  .onRequest("session/resume", async ({ params }) => {
    if (!process.env.FAKE_RESUME_ONLY) throw new Error("resume 不可用");
    cwds.set(params.sessionId, params.cwd);
    servers.set(params.sessionId, params.mcpServers ?? []);
    return {};
  })
  .onRequest("session/load", async ({ params, client }) => {
    cwds.set(params.sessionId, params.cwd);
    servers.set(params.sessionId, params.mcpServers);
    // 模拟历史重放：守护进程必须丢弃它
    await say(client as unknown as Client, params.sessionId, "（历史重放）");
    return {};
  })
  .onNotification("session/cancel", async ({ params }) => {
    cancelled.add(params.sessionId);
  })
  .onRequest("session/prompt", async ({ params, client }) => runPrompt(params.sessionId, params.prompt.map((b) => ("text" in b ? b.text : "")).join(""), client as unknown as Client));

await app.connectWith(
  acp.ndJsonStream(Writable.toWeb(process.stdout) as WritableStream<Uint8Array>, Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>),
  async () => {
    await new Promise<void>((r) => process.stdin.on("end", r));
  },
);
