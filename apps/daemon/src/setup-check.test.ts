import assert from "node:assert/strict";
import { test } from "node:test";
import { workflowPushMatches } from "./setup-check.ts";

test("push 不限分支时，dev 和 main 都会跑", () => {
  assert.equal(workflowPushMatches("on: push\n", "dev").ok, true);
  assert.equal(workflowPushMatches("on: [push, workflow_dispatch]\n", "main").ok, true);
});

test("只声明了分支列表时，按列表判断", () => {
  const source = "on:\n  push:\n    branches:\n      - dev\n";
  assert.equal(workflowPushMatches(source, "dev").ok, true);
  assert.equal(workflowPushMatches(source, "main").ok, false);
});

test("单行 branches 和排除规则", () => {
  assert.equal(workflowPushMatches("on:\n  push:\n    branches: [main, dev]\n", "dev").ok, true);
  assert.equal(workflowPushMatches("on:\n  push:\n    branches-ignore:\n      - dev\n", "dev").ok, false);
  assert.equal(workflowPushMatches("on:\n  workflow_dispatch:\n", "dev").ok, false);
});
