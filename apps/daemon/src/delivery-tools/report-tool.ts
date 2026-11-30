// ACP 启动的 MCP 服务。未注入 MCP 的适配器可以用同一个入口提交结构化结果。
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { PROGRESS_ACTIONS, PROGRESS_TOOL, REPORT_TOOL, submitReport, submitResult, validateProgress, VERDICTS } from "./result.ts";

const [dir, mode, value, ...summary] = process.argv.slice(2);
if (!dir) throw new Error("缺少结果目录");
const progress = mode === "progress" || mode === "submit-progress";
const field = progress ? "action" : "verdict";
const name = progress ? PROGRESS_TOOL : REPORT_TOOL;
const message = progress ? "已记录推进请求。会话本轮结束后，Loop 会处理此请求。" : "已记录本次测试结论。";
const submit = (input: unknown) => progress ? submitResult(dir, input, validateProgress) : submitReport(dir, input);

if (mode === "submit" || mode === "submit-progress") {
  submit({ [field]: value, summary: summary.join(" ") });
  console.log(message);
} else {
  const server = new Server({ name: "loop", version: "1.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [{
      name,
      description: progress ? "交接已完成的开发、报告阻碍，或请求继续生产部署。" : "提交本次 Loop 环境测试的最终结论。待测试完成后调用。",
      inputSchema: {
        type: "object",
        properties: {
          [field]: { type: "string", enum: [...(progress ? PROGRESS_ACTIONS : VERDICTS)] },
          summary: {
            type: "string", minLength: 1, maxLength: progress ? 1500 : 8000,
            description: progress ? "说明改动和验证结果、需要谁做什么，或已验证的外部修复。请勿包含凭证。" : "测试内容、结果及未验证的项目。失败时包含复现步骤，受阻时说明所需条件。",
          },
        },
        required: [field, "summary"],
        additionalProperties: false,
      },
    }],
  }));
  server.setRequestHandler(CallToolRequestSchema, ({ params }) => {
    try {
      if (params.name !== name) throw new Error("未知工具");
      submit(params.arguments);
      return { content: [{ type: "text", text: message }] };
    } catch (error) {
      const message = (error as NodeJS.ErrnoException).code === "ENOENT" ? "本轮提交入口已关闭" : (error as Error).message;
      return { isError: true, content: [{ type: "text", text: message }] };
    }
  });
  await server.connect(new StdioServerTransport());
}
