import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { ASK_HUMAN } from "./schema.ts";

const [address, mode, input] = process.argv.slice(2);
async function ask(args: unknown) {
  const response = await fetch(address, { method: "POST", body: JSON.stringify(args) });
  const result = await response.text();
  if (!response.ok) throw new Error(result);
  return result;
}

if (mode === "submit") {
  console.log(await ask(JSON.parse(input)));
} else {
  const server = new Server({ name: "loop-human", version: "1.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [{
    name: ASK_HUMAN,
    description: "需要人做产品取舍时，提交一道选择题。记录成功后停止本轮工作，等人回答。",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string" }, evidence: { type: "string" }, suggestion: { type: "string" },
        options: { type: "array", minItems: 2, maxItems: 6, items: {
          type: "object", properties: { id: { type: "string" }, label: { type: "string" }, consequence: { type: "string" } },
          required: ["id", "label"],
        } },
      },
      required: ["question", "evidence", "options"],
    },
  }] }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    try {
      if (params.name !== ASK_HUMAN) throw new Error("未知工具");
      return { content: [{ type: "text", text: await ask(params.arguments) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: (error as Error).message }] };
    }
  });
  await server.connect(new StdioServerTransport());
}
