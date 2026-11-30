import { test } from "node:test";
import assert from "node:assert/strict";
import { isTransientModelError } from "./model-errors.ts";

test("模型服务暂时故障可以自动重试", () => {
  for (const message of [
    "Internal error: API Error: 503 ppapi: Failed to get available channel for model gpt-6.1-sol under group auto(auto) (distributor): no available channel",
    'API Error: 502 ppapi: Post "https://app.ppapi.us/v1/messages?beta=true": EOF. This is a server-side issue, usually temporary',
    "API Error: 529 overloaded_error",
    "API Error: 429 rate limit exceeded",
    "read ECONNRESET",
    "socket hang up",
  ]) assert.equal(isTransientModelError(message), true, message);
});

test("凭证、额度、权限和普通代码错误不重试", () => {
  for (const message of [
    "API Error: 401 invalid api key",
    "API Error: 403 permission denied",
    "API Error: 429 insufficient quota, check your billing details",
    "Your credit balance is too low to access the API",
    "TypeError: Cannot read properties of undefined",
    "会话没有在运行",
  ]) assert.equal(isTransientModelError(message), false, message);
});
