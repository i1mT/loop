import { test } from "node:test";
import assert from "node:assert/strict";
import { claimCompatibilitySql } from "./daemon-compatibility.ts";
import { daemonSupportsSeed, readTaskRequest } from "./skill-handoff.ts";

const sha = "b".repeat(40);

test("创建任务请求：带起始提交时单独成任务，坏请求被拒绝", () => {
  const draft = readTaskRequest({ title: "登录", body: "方案", continuation: { branch: "feat/login", headSha: sha } });
  assert.equal(draft.seed?.branch, "feat/login");
  assert.equal(draft.releaseReview, true);
  assert.equal(readTaskRequest({ title: "登录", releaseReview: false }).seed, null);
  assert.throws(() => readTaskRequest(null), /JSON/);
  assert.throws(() => readTaskRequest({ title: "登录", continuation: { branch: "main", headSha: sha } }), /branch/);
  assert.throws(() => readTaskRequest({ title: "登录", idempotencyKey: "有空格" }), /idempotencyKey/);
});

test("旧守护进程领不到带起始提交的任务", () => {
  assert.match(claimCompatibilitySql({ technicalPlan: true, delivery: true }), /seed_sha IS NOT NULL/);
  assert.doesNotMatch(claimCompatibilitySql({ technicalPlan: true, delivery: true, seed: true }), /seed_sha/);
  assert.equal(daemonSupportsSeed({ seed: true }), true);
  assert.equal(daemonSupportsSeed({ seed: false }), false);
  assert.equal(daemonSupportsSeed(null), false);
});
