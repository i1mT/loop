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

// ---- main 前进后与 dev 冲突：先把 main 合入 dev、解决冲突，再重新发布 ----

async function syncFixture(options: { conflict: boolean } = { conflict: true }) {
  const forge = new DeploymentForge();
  const githubRepo = "example/demo";
  const dataDir = tempDir("loop-delivery-sync-");
  const repoDir = await forge.ensureCheckout({ githubRepo, dataDir });
  const wt = await createWorktree({ repo: repoDir, dataDir, taskId: "sync", mainRef: "origin/main" });
  writeFileSync(join(wt.path, "shared.txt"), "dev line\n");
  git(wt.path, "add", ".");
  git(wt.path, "commit", "-m", "dev change");
  git(wt.path, "push", "origin", "HEAD:dev");
  const prompts: string[] = [];
  const env = { url: "https://example.com", username: "tester", password: "demo password", workflow: "deploy.yml" };
  let resolver: (prompt: string) => Promise<EnvironmentTestResult> = async () => ({ verdict: "blocked", output: "没有设置处理方式" });
  const advance = (stage: DeliveryStage, state: DeliveryState) => advanceDelivery({
    stage, state, settings: { preview: env, production: env }, forge, githubRepo, repoDir, wt, prNumber: 1, head: null,
    candidates: async () => [], reserveRetry: async () => "reserved", check: async () => {}, active: () => true,
    test: async (prompt) => { prompts.push(prompt); return resolver(prompt); },
  });
  const resolveByHand: () => Promise<EnvironmentTestResult> = async () => {
    writeFileSync(join(wt.path, "shared.txt"), "dev line\nmain line\n");
    git(wt.path, "add", "shared.txt");
    git(wt.path, "commit", "--no-edit");
    return { verdict: "passed", output: "已合并两边的改动，测试通过" };
  };
  const advanceMain = () => forge.advanceMain(options.conflict ? "shared.txt" : "other.txt", "main line\n");
  const isAncestor = (ancestor: string, of: string) => { try { git(repoDir, "merge-base", "--is-ancestor", ancestor, of); return true; } catch { return false; } };
  return { forge, repoDir, wt, prompts, advance, advanceMain, resolveByHand, isAncestor, setResolver: (next: typeof resolver) => { resolver = next; } };
}

test("发布 MR 与 main 冲突：确认之前就把 main 合入 dev，由原会话解决冲突并推送", async () => {
  const f = await syncFixture();
  const main = f.advanceMain();
  await f.forge.fetch(f.repoDir);
  const devBefore = f.forge.remoteHead("dev")!;
  f.setResolver(f.resolveByHand);
  const step = await f.advance("production_review", { previewMerge: devBefore });
  assert.equal(step.error, undefined);
  assert.equal(step.delay, true);
  const devAfter = f.forge.remoteHead("dev")!;
  assert.notEqual(devAfter, devBefore);
  await f.forge.fetch(f.repoDir);
  assert.equal(f.isAncestor(main, devAfter), true, "dev 带上了 main 的历史，之后不会再冲突");
  assert.equal(git(f.repoDir, "show", `${devAfter}:shared.txt`), "dev line\nmain line\n");
  assert.equal(f.prompts.length, 1);
  assert.match(f.prompts[0], /shared\.txt/);
  assert.match(f.prompts[0], /git commit --no-edit/);
  const next = await f.advance("production_review", { previewMerge: devAfter });
  assert.equal(next.error, undefined);
  assert.equal(next.state.release?.number, 1, "冲突解决后才创建发布 MR");
  assert.equal(f.prompts.length, 1, "没有冲突就不再打扰智能体");
});

test("用户确认后合并才发现冲突：合入 main 解决冲突，dev 变了所以要重新确认", async () => {
  const f = await syncFixture();
  const devHead = f.forge.remoteHead("dev")!;
  const created = await f.advance("production_review", { previewMerge: devHead });
  const release = created.state.release!;
  assert.equal(release.head, devHead);
  const main = f.advanceMain();
  f.setResolver(f.resolveByHand);
  const step = await f.advance("production_deploy", { previewMerge: devHead, release, productionApproval: devHead });
  assert.equal(step.next, "production_review");
  assert.equal(step.error, undefined);
  assert.equal(step.state.productionApproval, null);
  assert.equal(f.prompts.length, 1);
  await f.forge.fetch(f.repoDir);
  assert.equal(f.isAncestor(main, f.forge.remoteHead("dev")!), true);
});

test("main 前进但能自动合并：不动 dev，也不打扰智能体", async () => {
  const f = await syncFixture({ conflict: false });
  f.advanceMain();
  await f.forge.fetch(f.repoDir);
  const devBefore = f.forge.remoteHead("dev")!;
  const step = await f.advance("production_review", { previewMerge: devBefore });
  assert.equal(step.state.release?.number, 1);
  assert.equal(f.prompts.length, 0);
  assert.equal(f.forge.remoteHead("dev"), devBefore);
});

test("冲突没有解决干净：带着原因再让智能体处理，用尽次数才交给人，dev 保持不变", async () => {
  const f = await syncFixture();
  f.advanceMain();
  await f.forge.fetch(f.repoDir);
  const devBefore = f.forge.remoteHead("dev")!;
  f.setResolver(async () => ({ verdict: "passed", output: "我觉得解决了" }));
  const step = await f.advance("production_review", { previewMerge: devBefore });
  assert.match(step.error ?? "", /处理 3 次仍未完成/);
  assert.match(step.error ?? "", /冲突还没有解决：shared\.txt/);
  assert.equal(f.prompts.length, 3);
  assert.match(f.prompts[1], /上一次处理没有通过检查/);
  assert.equal(f.forge.remoteHead("dev"), devBefore, "没有完成的合并不能推到 dev");
});

test("第一次验证没通过、第二次解决：自动继续", async () => {
  const f = await syncFixture();
  f.advanceMain();
  await f.forge.fetch(f.repoDir);
  let calls = 0;
  f.setResolver(async (prompt) => {
    calls++;
    if (calls === 1) return { verdict: "failed", output: "单元测试 2 项失败" };
    assert.match(prompt, /单元测试 2 项失败/);
    return f.resolveByHand();
  });
  const step = await f.advance("production_review", { previewMerge: f.forge.remoteHead("dev")! });
  assert.equal(step.error, undefined);
  assert.equal(calls, 2);
});

test("智能体判断需要人决定（两边规则互相矛盾）：停下并说明原因", async () => {
  const f = await syncFixture();
  f.advanceMain();
  await f.forge.fetch(f.repoDir);
  const devBefore = f.forge.remoteHead("dev")!;
  f.setResolver(async () => ({ verdict: "blocked", output: "两边对同一字段的取值规则互相矛盾" }));
  const step = await f.advance("production_review", { previewMerge: devBefore });
  assert.match(step.error ?? "", /需要人工判断：两边对同一字段的取值规则互相矛盾/);
  assert.equal(f.prompts.length, 1);
  assert.equal(f.forge.remoteHead("dev"), devBefore);
});

test("托管平台拒绝合并但没有冲突：先重试几次，仍然失败才交给人", async () => {
  const f = await syncFixture({ conflict: false });
  const devHead = f.forge.remoteHead("dev")!;
  const created = await f.advance("production_review", { previewMerge: devHead });
  const release = created.state.release!;
  f.forge.mergePr = async () => ({ ok: false, output: "GitLab 操作失败（HTTP 422）：Branch cannot be merged" });
  let state: DeliveryState = { previewMerge: devHead, release, productionApproval: devHead };
  for (const tries of [1, 2, 3]) {
    const step = await f.advance("production_deploy", state);
    assert.equal(step.next, "production_deploy");
    assert.equal(step.error, undefined);
    assert.equal(step.delay, true);
    assert.equal(step.state.productionMergeRetries, tries);
    state = { ...state, ...step.state };
  }
  const stopped = await f.advance("production_deploy", state);
  assert.equal(stopped.next, "production_review");
  assert.match(stopped.error ?? "", /Branch cannot be merged/);
  assert.equal(stopped.state.productionMergeRetries, 0);
  assert.equal(f.prompts.length, 0);
});

// ---- 用户在预览阶段提了修改意见：回到开发，改完重新走预览 ----

async function feedbackFixture(stage: DeliveryStage) {
  const forge = new DeploymentForge();
  const githubRepo = "example/demo";
  const dataDir = tempDir("loop-delivery-feedback-");
  const repoDir = await forge.ensureCheckout({ githubRepo, dataDir });
  const wt = await createWorktree({ repo: repoDir, dataDir, taskId: "feedback", mainRef: "origin/main" });
  writeFileSync(join(wt.path, "change.txt"), "change");
  git(wt.path, "add", ".");
  git(wt.path, "commit", "-m", "change");
  git(wt.path, "push", "origin", "HEAD:dev");
  await forge.fetch(repoDir);
  const sha = forge.remoteHead("dev")!;
  const env = { url: "https://example.com", username: "tester", password: "demo password", workflow: "deploy.yml" };
  const tested: string[] = [];
  const run = (state: DeliveryState, at: DeliveryStage = stage) => advanceDelivery({
    stage: at, state, settings: { preview: env, production: env }, forge, githubRepo, repoDir, wt, prNumber: 1, head: null,
    candidates: async () => [], reserveRetry: async () => "reserved", check: async () => {}, active: () => true,
    test: async (prompt) => { tested.push(prompt); return { verdict: "passed", output: "通过" }; },
  });
  return { forge, sha, run, tested };
}

for (const stage of ["production_review", "preview_test", "preview_deploy"] as const) {
  test(`${stage} 收到修改意见：回到开发，形状与预览失败一致，复用同一条返工路径`, async () => {
    const f = await feedbackFixture(stage);
    const request = { id: "feedback-1", at: 1_700_000_000_000 };
    const step = await f.run({ previewMerge: f.sha, previewSha: f.sha, previewPassed: true, feedbackRequest: request });
    assert.equal(step.next, "running");
    assert.equal(step.state.previewMerge, null, "清掉预览合入，网关据此重置 PR、daemon 据此重建工作树");
    assert.equal(step.state.includedPreviewMerge, f.sha);
    assert.equal(step.state.previewPassed, false);
    assert.equal(step.state.release, null);
    assert.equal(step.state.productionApproval, null);
    assert.equal(step.state.feedbackRequest, null, "标记用掉就清，同一条意见不会触发两次");
    assert.equal(step.repair, undefined, "不再额外发一条说明：用户的原话就是指令，说明排在原话之后还会打乱顺序");
    assert.ok(!step.repairProduction, "这是预览返工，不是生产返工");
    const recorded = step.state.recovery?.at(-1);
    assert.equal(recorded?.action, "feedback");
    assert.equal(recorded?.environment, "preview");
    assert.equal(recorded?.requestId, "feedback-1");
    assert.equal(f.tested.length, 0, "不会再拿旧版本去测一次");
  });
}

test("没有意见标记时不受影响：等待合入 main 的任务照常准备发布 MR", async () => {
  const f = await feedbackFixture("production_review");
  const step = await f.run({ previewMerge: f.sha, previewSha: f.sha, previewPassed: true });
  assert.notEqual(step.next, "running");
  assert.ok(step.state.release, "照常创建发布 MR");
});

test("已经合入生产的任务忽略意见标记，不会被退回开发", async () => {
  const f = await feedbackFixture("production_review");
  const step = await f.run({ previewMerge: f.sha, previewSha: f.sha, productionMerge: f.sha, feedbackRequest: { id: "late", at: 1 } }, "production_review");
  assert.equal(step.next, "production_deploy", "生产已合入，以事实为准");
  const deploying = await f.run({ previewMerge: f.sha, productionMerge: f.sha, productionSha: f.sha, feedbackRequest: { id: "late", at: 1 } }, "production_deploy");
  assert.notEqual(deploying.next, "running");
});
