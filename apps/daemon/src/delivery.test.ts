import assert from "node:assert/strict";
import test from "node:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DeploymentRun, DeliveryStage, DeliveryState, ReleaseTask } from "@loop/core";
import { advanceDelivery, type EnvironmentTestResult } from "./delivery.ts";
import { FakeForge } from "./testing/fake-forge.ts";
import { git, tempDir } from "./testing/fixtures.ts";
import { createWorktree } from "./worktree.ts";
import { publishBranch } from "./pr-flow.ts";
import type { Forge, PipelineFailure, PipelineQuery } from "./forge.ts";

class DeploymentForge extends FakeForge {
  runs = new Map<string, DeploymentRun>();
  mergedReleases?: Forge["mergedReleases"];
  successfulDeployments?: Forge["successfulDeployments"];
  failure: PipelineFailure = { retryKey: "job-1", reason: "部署", logs: "HTTP 503", kind: "transient" };
  retryCalls = 0;
  async pipelineFailure() { return this.failure; }
  async retryPipeline() { this.retryCalls++; }
  async pipeline({ branch, sha }: PipelineQuery) {
    return this.runs.get(`${branch}:${sha}`) ?? null;
  }
}

test("预览失败修复后重新合入 dev，通过才准备生产 PR", async () => {
  const forge = new DeploymentForge();
  const githubRepo = "example/demo";
  const dataDir = tempDir("loop-delivery-test-");
  const repoDir = await forge.ensureCheckout({ githubRepo, dataDir });
  git(repoDir, "push", "origin", "HEAD:dev");
  await forge.fetch(repoDir);
  const wt = await createWorktree({ repo: repoDir, dataDir, taskId: "one", mainRef: "origin/dev" });
  writeFileSync(join(wt.path, "change.txt"), "change");
  git(wt.path, "add", ".");
  git(wt.path, "commit", "-m", "change");
  const pub = (await publishBranch({ forge, githubRepo, repoDir, wt, mainBranch: "dev", title: "改动", body: "", pr: null }))!;
  const env = { url: "https://example.com", username: "tester", password: "demo password", workflow: "deploy.yml" };
  const tests: string[] = [];
  const settings = { preview: env, production: { ...env, url: "https://prod.example.com" } };
  const candidates: (ReleaseTask & { sha: string })[] = [{ id: "one", round: 1, title: "改动", sha: "" }];
  let currentPr = pub;
  let reply: EnvironmentTestResult = { verdict: "failed", output: "字号仍不对。" };
  const run = (stage: DeliveryStage, state: DeliveryState) => advanceDelivery({
    stage, state, settings, forge, githubRepo, repoDir, wt, prNumber: currentPr.pr.number, head: currentPr.head,
    candidates: async () => candidates, reserveRetry: async () => "reserved", check: async () => {}, active: () => true,
    test: async (prompt) => { tests.push(prompt); return reply; },
  });
  let previewMerge = (await run("preview_deploy", {})).state.previewMerge!;
  candidates[0].sha = previewMerge;
  assert.equal(forge.remoteHead("dev"), previewMerge);
  assert.equal((await run("preview_deploy", { previewMerge })).delay, true);
  assert.equal(forge.mergeCalls, 1);
  assert.deepEqual(tests, []);
  const success = { status: "success", id: "1", url: "https://example.com/run/1" } as const;
  forge.runs.set(`dev:${previewMerge}`, { ...success, status: "failed", attempt: "1" });
  const scheduled = await run("preview_deploy", { previewMerge });
  assert.equal(scheduled.state.recovery?.[0]?.action, "retry");
  assert.equal(forge.retryCalls, 0);
  const sent = await run("preview_deploy", { previewMerge, ...scheduled.state });
  assert.equal(forge.retryCalls, 1);
  assert.ok(sent.state.recovery?.[0]?.sentAt);
  await run("preview_deploy", { previewMerge, ...sent.state });
  assert.equal(forge.retryCalls, 1, "观察到同一次失败时，不重复请求重跑");
  forge.runs.set(`dev:${previewMerge}`, { ...success, status: "failed", attempt: "2" });
  const scheduledAgain = await run("preview_deploy", { previewMerge, ...sent.state });
  const sentAgain = await run("preview_deploy", { previewMerge, ...scheduledAgain.state });
  assert.equal(forge.retryCalls, 2);
  forge.runs.set(`dev:${previewMerge}`, { ...success, status: "failed", attempt: "3" });
  const exhausted = await run("preview_deploy", { previewMerge, ...sentAgain.state });
  assert.match(exhausted.error ?? "", /自动重跑 2 次/);
  forge.failure = { ...forge.failure, kind: "blocked", logs: `${"部署准备中\n".repeat(900)}关键失败：镜像拉取被拒绝` };
  const blocked = await run("preview_deploy", { previewMerge });
  assert.match(blocked.error ?? "", /镜像拉取被拒绝$/);
  assert.ok(blocked.error && blocked.error.length <= 3000, "真正的失败原因不会被网关截掉");
  forge.failure = { ...forge.failure, kind: "code", logs: "error TS2304: Cannot find name" };
  const codeFailure = await run("preview_deploy", { previewMerge });
  assert.equal(codeFailure.next, "running");
  assert.match(codeFailure.repair ?? "", /TS2304/);
  forge.runs.set(`dev:${previewMerge}`, success);
  const queued = await run("preview_deploy", { previewMerge });
  assert.equal(queued.next, "preview_test");
  const failed = await run("preview_test", { ...queued.state, previewMerge });
  assert.equal(failed.next, "running");
  assert.match(failed.repair ?? "", /字号仍不对/);
  assert.equal(failed.state.previewMerge, null);
  assert.equal(forge.prs.length, 1);
  assert.match(tests[0], /demo password/);

  await forge.deleteRemoteBranch({ repoDir, branch: wt.branch });
  writeFileSync(join(wt.path, "change.txt"), "fixed");
  git(wt.path, "add", ".");
  git(wt.path, "commit", "-m", "fix preview");
  currentPr = (await publishBranch({ forge, githubRepo, repoDir, wt, mainBranch: "dev", title: "修复", body: "", pr: null }))!;
  previewMerge = (await run("preview_deploy", failed.state)).state.previewMerge!;
  candidates[0].sha = previewMerge;
  assert.equal(forge.remoteHead("dev"), previewMerge);
  assert.equal((await run("preview_deploy", { previewMerge })).delay, true);
  forge.runs.set(`dev:${previewMerge}`, success);
  const retest = await run("preview_deploy", { previewMerge });
  reply = { verdict: "passed", output: "修复后复测通过。" };
  assert.equal((await run("preview_test", { ...retest.state, previewMerge })).next, "production_review");
  candidates[0].verification = "passed";
  const release = (await run("production_review", { previewMerge })).state.release!;
  assert.equal((await run("production_review", { previewMerge })).state.release?.number, release.number);
  assert.equal(forge.mergeCalls, 2);
  assert.equal((await run("production_deploy", { release, productionApproval: "0".repeat(40) })).next, "production_review");
  candidates[0].verification = "repairing";
  const changed = await run("production_deploy", { previewMerge, release, productionApproval: release.head });
  assert.equal(changed.next, "production_review");
  assert.equal(changed.state.productionApproval, null);
  assert.equal(changed.state.release?.tasks[0].verification, "repairing");
  assert.equal(forge.mergeCalls, 2);
  candidates[0].verification = "passed";
  const prod = (await run("production_deploy", { previewMerge, release, productionApproval: release.head })).state;
  assert.equal(forge.mergeCalls, 3);
  assert.equal(forge.remoteHead("main"), prod.productionMerge);
  forge.failure = { ...forge.failure, kind: "blocked", logs: "permission denied" };
  const manual = { ...prod, retryDeployment: "fixed-credentials" };
  forge.runs.set(`main:${prod.productionMerge}`, { ...success, status: "failed", attempt: "1" });
  const requested = await run("production_deploy", manual);
  assert.equal(requested.next, "production_deploy");
  assert.equal(requested.state.recovery?.at(-1)?.requestId, manual.retryDeployment);
  assert.equal(forge.retryCalls, 2, "先记录用户请求，再调用托管平台");
  const dispatched = await run("production_deploy", { ...manual, ...requested.state });
  assert.equal(forge.retryCalls, 3);
  await run("production_deploy", { ...manual, ...requested.state, ...dispatched.state });
  assert.equal(forge.retryCalls, 3, "重复看到已重跑的失败尝试时不再触发");
  forge.runs.set(`main:${prod.productionMerge}`, { ...success, status: "failed", attempt: "2" });
  const observed = await run("production_deploy", { ...manual, ...dispatched.state });
  assert.equal(observed.state.retryDeployment, null, "手动请求只重跑一次");
  assert.equal(forge.retryCalls, 3);
  forge.runs.set(`main:${prod.productionMerge}`, success);
  const ready = await run("production_deploy", { ...manual, ...dispatched.state });
  assert.equal(ready.state.retryDeployment, null);
  assert.equal(ready.next, "production_test");
  assert.equal(forge.mergeCalls, 3);
  assert.equal((await run("production_test", { ...prod, ...ready.state })).next, "published");
  assert.match(tests[2], /https:\/\/prod\.example\.com/);
  reply = { verdict: "failed", output: "生产回归异常。" };
  const repairProduction = await run("production_test", { ...prod, ...ready.state });
  assert.equal(repairProduction.next, "running");
  assert.equal(repairProduction.repairProduction, true);
  assert.match(repairProduction.state.productionResult ?? "", /生产回归异常/);
  const fingerprint = repairProduction.state.repairReasons?.[0];
  assert.ok(fingerprint);
  const repeated = await run("production_test", {
    ...prod, ...ready.state, repairCount: 3, repairReasons: [fingerprint, fingerprint, fingerprint],
  });
  assert.equal(repeated.next, "production_test");
  assert.match(repeated.error ?? "", /同一问题已自动修复 3 次/);
  assert.equal(forge.mergeCalls, 3, "生产修复不会直接更新 main");
});

test("外部合并进入生产部署，多任务能识别包含各自改动的同一次成功部署", async () => {
  const forge = new DeploymentForge();
  const githubRepo = "example/demo";
  const dataDir = tempDir("loop-delivery-external-");
  const repoDir = await forge.ensureCheckout({ githubRepo, dataDir });
  git(repoDir, "push", "origin", "HEAD:dev");
  await forge.fetch(repoDir);
  const wt = await createWorktree({ repo: repoDir, dataDir, taskId: "external", mainRef: "origin/dev" });
  const env = { url: "https://example.com", username: "tester", password: "example", workflow: "deploy.yml" };
  const scope = { githubRepo, cwd: repoDir };
  const candidates: (ReleaseTask & { sha: string })[] = [];
  for (const id of ["one", "two"]) {
    writeFileSync(join(wt.path, id), id);
    git(wt.path, "add", id);
    git(wt.path, "commit", "-m", id);
    candidates.push({ id, round: 1, title: id, sha: git(wt.path, "rev-parse", "HEAD").trim() });
  }
  git(wt.path, "push", "origin", "HEAD:dev");
  const release = await forge.createPr({ ...scope, head: "dev", base: "main", title: "发布", body: "" });
  const head = forge.remoteHead("dev")!;
  await forge.mergePr({ number: release.number, matchHead: head });
  const productionMerge = forge.remoteHead("main")!;
  assert.notEqual(productionMerge, head, "外部 squash 合并改变了提交号");
  forge.mergedReleases = async () => [{ ...release, head, mergeSha: productionMerge }];
  const success = { status: "success", id: "42", url: "https://example.com/run/42" } as const;
  const deployedSha = forge.advanceMain("readme", "updated");
  const failedSha = forge.advanceMain("other", "failure");
  forge.runs.set(`main:${failedSha}`, { ...success, id: "43", status: "failed" });
  forge.successfulDeployments = async () => [{ sha: deployedSha, run: success }];
  const run = (stage: DeliveryStage, state: DeliveryState, taskHead: string) => advanceDelivery({
    stage, state, forge, githubRepo, repoDir, wt, prNumber: null, head: taskHead,
    settings: { preview: env, production: env }, candidates: async () => candidates,
    blockedError: "之前的步骤失败", check: async () => {}, active: () => true,
    reserveRetry: async () => { throw new Error("观察阶段不得请求部署或重跑"); },
    test: async () => { throw new Error("部署完成前不能开始回归"); },
  });
  for (const candidate of candidates) {
    const observed = await run("preview_deploy", {}, candidate.sha);
    assert.equal(observed.next, "production_deploy");
    assert.equal(observed.state.previewMerge, candidate.sha);
    assert.equal(observed.state.productionMerge, productionMerge);
    assert.deepEqual(observed.state.release?.tasks.map((task) => task.id), ["one", "two"]);
    const next = await run("production_deploy", observed.state, candidate.sha);
    assert.equal(next.next, "production_test");
    assert.equal(next.state.productionSha, deployedSha);
    assert.equal(next.state.productionRun?.id, "42");
  }
  assert.equal(forge.mergeCalls, 1, "只有外部操作执行了合并");
});

test("测试智能体没有提交结论：自动重测，反复没有结论才停下等人", async () => {
  const forge = new DeploymentForge();
  const githubRepo = "example/demo";
  const dataDir = tempDir("loop-delivery-unclear-");
  const repoDir = await forge.ensureCheckout({ githubRepo, dataDir });
  git(repoDir, "push", "origin", "HEAD:dev");
  await forge.fetch(repoDir);
  const wt = await createWorktree({ repo: repoDir, dataDir, taskId: "unclear", mainRef: "origin/dev" });
  writeFileSync(join(wt.path, "change.txt"), "change");
  git(wt.path, "add", ".");
  git(wt.path, "commit", "-m", "change");
  git(wt.path, "push", "origin", "HEAD:dev");
  await forge.fetch(repoDir);
  const sha = forge.remoteHead("dev")!;
  const env = { url: "https://example.com", username: "tester", password: "demo password", workflow: "deploy.yml" };
  let reply: EnvironmentTestResult = { verdict: "unclear", output: "" };
  let tests = 0;
  const run = (state: DeliveryState) => advanceDelivery({
    stage: "preview_test", state, settings: { preview: env, production: env }, forge, githubRepo, repoDir, wt, prNumber: 1, head: sha,
    candidates: async () => [], reserveRetry: async () => "reserved", check: async () => {}, active: () => true,
    test: async () => { tests++; return reply; },
  });
  let state: DeliveryState = { previewMerge: sha, previewSha: sha };
  for (const count of [1, 2]) {
    const step = await run(state);
    assert.equal(step.error, undefined, "前两次没有结论时自动重测");
    assert.equal(step.delay, true);
    assert.equal(step.next, "preview_test");
    assert.equal(step.state.unclearTests, count);
    state = { ...state, ...step.state };
  }
  const stopped = await run(state);
  assert.match(stopped.error ?? "", /没有调用工具提交测试结论/);
  assert.equal(tests, 3);
  reply = { verdict: "passed", output: "通过" };
  const passed = await run(state);
  assert.equal(passed.next, "production_review");
  assert.equal(passed.state.unclearTests, 0, "有结论后清零，下一次不再受之前次数影响");
  reply = { verdict: "blocked", output: "缺少测试账号" };
  const blocked = await run({ ...state, unclearTests: 0 });
  assert.equal(blocked.error, "缺少测试账号", "测试智能体明确报告被阻塞时仍然交给人");
});
