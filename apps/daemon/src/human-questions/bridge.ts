import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { SessionMcpServers } from "../acp/agent-conn.ts";
import { parseQuestion } from "./schema.ts";

const script = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./tool.ts" : "./tool.js", import.meta.url));
const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\''") + "'";

export async function openQuestionBridge(submit: (question: ReturnType<typeof parseQuestion>) => string) {
  const token = randomUUID();
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/" + token) {
      res.writeHead(404).end();
      return;
    }
    try {
      let body = "";
      for await (const chunk of req) {
        body += chunk.toString();
        if (body.length > 32000) throw new Error("问题内容过长");
      }
      res.end(submit(parseQuestion(JSON.parse(body))));
    } catch (error) {
      res.writeHead(400).end((error as Error).message);
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  server.unref();
  const port = (server.address() as { port: number }).port;
  const args = [script, "http://127.0.0.1:" + port + "/" + token];
  const tools: SessionMcpServers = [{ name: "loop-human", command: process.execPath, args, env: [] }];
  const cli = [process.execPath, ...args, "submit"].map(shellQuote).join(" ");
  return {
    tools,
    instruction: "需要人做业务决定时调用 ask_human，提供 question、evidence、suggestion（可选）及 2–6 个 options（id、label、consequence）。成功后结束本轮，等待答复。工具不可见时，可在终端运行 " + cli + " 'JSON对象'。",
    close: () => { server.close(); server.closeAllConnections(); },
  };
}
