import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { PLAN_TOOL, PROGRESS_ACTIONS, PROGRESS_TOOL, PUBLISH_TOOL, REPORT_TOOL, submitReport, submitResult, validateProgress, validateWork, VERDICTS } from "./result.ts";

const [dir, mode, value, ...body] = process.argv.slice(2);
if (!dir) throw new Error("缺少结果目录");
const submitWork = (input: unknown) => submitResult(dir, input, validateWork);
const submitProgress = (input: unknown) => submitWork(validateProgress(input));
const message = "已保存本轮交接。Loop 将按当前阶段处理。";

function schema(properties: Record<string, unknown>) {
  return { type: "object" as const, properties, required: Object.keys(properties), additionalProperties: false };
}

const summary = (maxLength: number) => ({ type: "string", minLength: 1, maxLength, description: "说明结果、验证内容和需要的人工操作。请勿包含凭证。" });
const workTools = [{
  name: PROGRESS_TOOL,
  description: "交接开发、报告阻碍，或恢复外部问题已解决的部署。",
  inputSchema: schema({ action: { type: "string", enum: [...PROGRESS_ACTIONS] }, summary: summary(1500) }),
  submit: submitProgress,
}, {
  name: PLAN_TOOL,
  description: "提交当前轮的技术方案。",
  inputSchema: schema({ title: { type: "string", minLength: 2, maxLength: 120 }, markdown: { type: "string", minLength: 100, maxLength: 60000 } }),
  submit: (input: unknown) => submitWork({ ...input as object, action: "submit_plan" }),
}];

if (mode === "submit" || mode === "submit-progress" || mode === "submit-plan") {
  if (mode === "submit-plan") submitWork({ action: "submit_plan", title: value, markdown: body.join(" ") });
  else if (mode === "submit-progress") submitProgress({ action: value, summary: body.join(" ") });
  else submitReport(dir, { verdict: value, summary: body.join(" ") });
  console.log(message);
} else {
  const tools = mode === "progress" ? workTools : [{
    name: mode === "publish" ? PUBLISH_TOOL : REPORT_TOOL,
    description: mode === "publish" ? "提交当前生产发布的结果。" : "提交当前环境测试的结果。",
    inputSchema: schema({ verdict: { type: "string", enum: [...VERDICTS] }, summary: summary(8000) }),
    submit: (input: unknown) => submitReport(dir, input),
  }];
  const server = new Server({ name: "loop", version: "1.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) }));
  server.setRequestHandler(CallToolRequestSchema, ({ params }) => {
    try {
      const tool = tools.find((item) => item.name === params.name);
      if (!tool) throw new Error("当前阶段没有这个工具");
      tool.submit(params.arguments);
      return { content: [{ type: "text", text: message }] };
    } catch (error) {
      const message = (error as NodeJS.ErrnoException).code === "ENOENT" ? "本轮提交入口已关闭" : (error as Error).message;
      return { isError: true, content: [{ type: "text", text: message }] };
    }
  });
  await server.connect(new StdioServerTransport());
}
