// 写入接口成功后顺手补做飞书、方案同步和反馈补建。
// 没有新的写入时，由连到这个网关的 daemon 每 10 分钟唤醒一次，不再用定时任务把数据库一直叫醒。
import app from "vinext/server/fetch-handler";
import { runIntegrationsSafely } from "./lib/runtime/integrations.ts";

export default {
  ...app,
  async fetch(
    request: Request,
    env: unknown,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const response = await app.fetch(request, env, ctx);
    const pathname = new URL(request.url).pathname;
    if (
      request.method !== "GET" &&
      pathname.startsWith("/api/") &&
      response.ok
    ) {
      ctx.waitUntil(runIntegrationsSafely());
    }
    return response;
  },
};
