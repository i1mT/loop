import assert from "node:assert/strict";
import { test } from "node:test";
import { Db } from "./pg.ts";
import { useDb } from "./db.ts";
import { migrate } from "./migrations.ts";
import { createProject, createTask, getTask, updateProject } from "./tasks.ts";
import { hello } from "./machines.ts";
import { taskDaemonUpdate } from "./daemon-compatibility.ts";
import { ackInbox, claim, markTaskNeedsYou, reportHead } from "./daemon-api.ts";
import { deliveryAction, deliveryCandidates, getDelivery, getDeliveryRetry, previousProductionRecovery, reportDelivery, reservePipelineRetry, resumePreviewDelivery, resumeProductionDelivery } from "./delivery.ts";
import { acceptTechnicalPlan, approveTechnicalPlan, getTechnicalPlan } from "./task-plan/service.ts";
import { processTaskPlans } from "./task-plan/process.ts";

const url = process.env.DATABASE_URL;

for (const recovery of ["人工", "智能体"]) test(`交付流程：本地技术方案、预览合入、共享发布与${recovery}恢复`, { skip: !url }, async () => {
  const db = new Db(url!);
  await migrate(db);
  useDb(db);
  const id = crypto.randomUUID();
  await hello(db, { machineId: id, name: "测试机器", os: "linux", agents: [{ kind: "grok", installed: true, acp: true, version: null, note: null }] });
  const project = await createProject({ name: "测试仓库", githubRepo: "example/project", machineId: id, agent: "grok" });
  const legacy = await createTask({ projectId: project.id, title: "旧轮次" });
  const env = { url: "https://example.com", username: "tester", password: "demo password", workflow: "deploy.yml" };
  await updateProject(project.id, { deliverySettings: { preview: env, production: env } });
  assert.equal(await getDelivery(db, legacy.id, 1), null);
  await db.prepare("UPDATE tasks SET stage='published' WHERE id=?").bind(legacy.id).run();
  const task = await createTask({ projectId: project.id, title: "预览与生产", planReview: true, releaseReview: false });
  assert.equal(await claim(id, [], true, false), null);
  assert.deepEqual((await taskDaemonUpdate(db, task.id))?.missing, ["delivery"]);
  assert.equal(await taskDaemonUpdate(db, legacy.id), null);
  const work = (await claim(id, [], true, true))!;
  assert.equal(work.task.id, task.id);
  assert.equal(await taskDaemonUpdate(db, task.id), null);
  assert.equal(work.task.mainRef, "dev");
  assert.equal(work.task.job, "work");
  const sha = "a".repeat(40);
  const markdown = ["背景", "目标", "技术实现", "改动点", "验证方式", "风险与回滚"].map((section) => `## ${section}\n记录本阶段的验收与改动细节。`).join("\n");
  await acceptTechnicalPlan(db, { taskId: task.id, round: 1, daemonId: id, leaseId: work.leaseId, title: "交付流程验收", markdown, baselineHead: sha });
  await processTaskPlans(db, { syncWiki: false });
  assert.equal((await getTechnicalPlan(db, task.id))?.phase, "awaiting_review");
  assert.equal(await approveTechnicalPlan(db, task.id, 1), true);
  await db.prepare("UPDATE tasks SET stage='running' WHERE id=?").bind(task.id).run();
  await db.prepare("INSERT INTO sessions(id,task_id,agent,state,created_at,updated_at) VALUES(?,?,'grok','idle',?,?)").bind(id, task.id, Date.now(), Date.now()).run();
  const completion = { round: 1, summary: "已完成改动并验证" };
  const pr = { branch: "loop/demo", prNumber: 1 };
  assert.equal((await reportHead(id, work.leaseId, id, sha, pr, { ...completion, round: 2 })).status, 409);
  assert.equal((await reportHead(id, work.leaseId, id, sha, pr, completion)).ok, true);
  assert.equal((await reportHead(id, work.leaseId, id, sha, pr, completion)).ok, true);
  assert.equal((await db.prepare("SELECT count(*) AS count FROM notifications WHERE task_id=? AND kind='development_complete'").bind(task.id).first())?.count, 1);
  const preview = (await claim(id, [task.id], true, true))!;
  assert.equal(preview.leaseId, work.leaseId);
  assert.equal(preview.task.job, "delivery");
  const fromPreview = { daemonId: id, round: 1, stage: "preview_deploy" } as const;
  assert.equal(await reportDelivery(preview.leaseId, { ...fromPreview, next: "preview_test", state: { previewMerge: sha, previewSha: sha } }), true);
  assert.equal(await reportDelivery(preview.leaseId, { ...fromPreview, next: "preview_test", state: {} }), false);
  const validation = (await claim(id, [], true, true))!;
  const fromValidation = { ...fromPreview, stage: "preview_test" } as const;
  assert.equal(validation.task.sessionId, id);
  assert.equal(await reportDelivery(validation.leaseId, { ...fromValidation, next: "preview_test", state: { previewPassed: false }, error: "智能体没有返回明确的测试通过结果" }), true);
  assert.equal(await claim(id, [], true, true), null);
  const recovered = (await claim(id, [], true, true, [], undefined, true))!;
  assert.equal(recovered.task.sessionId, id);
  const repair = {
    ...fromValidation, next: "running", state: {
      previewPassed: false, previewMerge: null, includedPreviewMerge: sha,
      recovery: [{ environment: "preview", sha, action: "repair", reason: "预览未通过" }],
    }, repair: "修复预览字号后重新提交",
  } satisfies Parameters<typeof reportDelivery>[1];
  assert.equal(await reportDelivery(recovered.leaseId, repair), true);
  assert.equal(await reportDelivery(recovered.leaseId, repair), false);
  const fixing = (await claim(id, [], true, true, [], undefined, true))!;
  assert.equal(fixing.task.sessionId, id);
  assert.equal(fixing.task.round, 1);
  assert.equal(fixing.task.prNumber, null);
  const inbox = await db.prepare("SELECT id,body FROM inbox WHERE task_id=?").bind(task.id).all<{id: number; body: string}>();
  assert.deepEqual(inbox.results.map((message) => message.body), [repair.repair]);
  const resumePreview = { daemonId: id, leaseId: fixing.leaseId, sessionId: id, summary: "已验证环境恢复" };
  assert.equal(await resumePreviewDelivery(task.id, 1, resumePreview), false, "等原会话收到修复消息");
  await ackInbox(inbox.results[0].id);
  if (recovery === "智能体") {
    assert.equal(await resumePreviewDelivery(task.id, 2, resumePreview), false);
    assert.equal(await resumePreviewDelivery(task.id, 1, { ...resumePreview, leaseId: recovered.leaseId }), false);
    assert.equal(await resumePreviewDelivery(task.id, 1, resumePreview), true);
    assert.equal(await resumePreviewDelivery(task.id, 1, resumePreview), false);
    assert.equal((await getDelivery(db, task.id, 1))?.state.previewMerge, sha);
    assert.ok((await getDelivery(db, task.id, 1))?.state.retryDeployment);
  } else {
    assert.equal((await reportHead(id, fixing.leaseId, id, sha, { branch: "loop/demo", prNumber: 4 })).ok, true);
  }
  const redeploy = (await claim(id, [], true, true, [], undefined, true, false, true))!;
  assert.equal(await reportDelivery(redeploy.leaseId, { ...fromPreview, next: "preview_test", state: { previewMerge: sha, previewSha: sha, retryDeployment: null } }), true);
  const retest = (await claim(id, [], true, true))!;
  assert.equal(await reportDelivery(retest.leaseId, { ...fromValidation, next: "production_review", state: { previewPassed: true } }), true);
  const another = await createTask({ projectId: project.id, title: "共享发版" });
  await db.prepare("UPDATE tasks SET stage='preview_test' WHERE id=?").bind(another.id).run();
  await db.prepare("UPDATE task_delivery SET state=jsonb_build_object('previewMerge',?::text),next_at=? WHERE task_id=?")
    .bind(sha, Date.now() + 30000, another.id).run();
  const release = { number: 2, url: "https://example.com/release", head: sha, tasks: [{ id: task.id, round: 1, title: task.title, verification: "passed" as const }, { id: another.id, round: 1, title: another.title, verification: "pending" as const }] };
  const preparing = (await claim(id, [], true, true))!;
  assert.equal((await deliveryCandidates(preparing.leaseId, id))[0]?.sha, sha);
  assert.equal(await reportDelivery(preparing.leaseId, { ...fromPreview, stage: "production_review", next: "production_review", state: { release } }), true);
  assert.equal(await deliveryAction(task.id, "merge", "b".repeat(40), release.number), false);
  assert.equal(await deliveryAction(task.id, "merge", sha, release.number), false);
  assert.equal(await deliveryAction(task.id, "merge", sha, release.number, release.tasks.slice(0, 1)), false);
  const approved = await Promise.all([deliveryAction(task.id, "merge", sha, release.number, release.tasks), deliveryAction(task.id, "merge", sha, release.number, release.tasks)]);
  assert.deepEqual(approved.sort(), [false, true]);
  const production = (await claim(id, [], true, true))!;
  const fromProduction = { daemonId: id, round: 1, stage: "production_deploy" } as const;
  assert.equal(await reportDelivery(production.leaseId, { ...fromProduction, next: "production_test", state: { release, productionMerge: sha } }), true);
  assert.equal((await getDelivery(db, another.id, 1))?.state.productionMerge, sha);
  await db.prepare("UPDATE tasks SET stage='cancelled' WHERE id=?").bind(another.id).run();
  const regression = (await claim(id, [], true, true))!;
  assert.equal(await reportDelivery(regression.leaseId, { ...fromProduction, stage: "production_test", next: "production_test", state: {}, error: "回归失败" }), true);
  assert.equal(await claim(id, [], true, true), null);
  assert.equal((await getTask(task.id))?.merge_sha, sha);
  assert.deepEqual(await getDeliveryRetry(db, task.id), { action: "retry", round: 1 });
  assert.equal(await deliveryAction(task.id, "retry", undefined, undefined, undefined, 2), false);
  assert.equal(await deliveryAction(task.id, "retry"), true);
  const retry = (await claim(id, [], true, true))!;
  const repairProduction = {
    ...fromProduction, stage: "production_test", next: "running", repairProduction: true,
    repair: "生产回归失败，请到 dev 修复", state: {
      productionResult: "发现生产问题", repairCount: 2, repairReasons: ["same-report"],
      recovery: [{ environment: "production", sha, action: "repair", reason: "发现生产问题" }],
    },
  } satisfies Parameters<typeof reportDelivery>[1];
  assert.equal(await reportDelivery(retry.leaseId, repairProduction), true);
  assert.equal(await reportDelivery(retry.leaseId, repairProduction), false);
  const previousProduction = await previousProductionRecovery(db, task.id, 2);
  assert.equal(previousProduction?.sha, sha);
  assert.equal(previousProduction?.result, "发现生产问题");
  assert.deepEqual((await getDelivery(db, task.id, 2))?.state, { repairCount: 2, repairReasons: ["same-report"] });
  assert.equal((await getTask(task.id))?.merge_sha, null);
  const followUp = (await claim(id, [], true, true))!;
  assert.equal(followUp.task.round, 2);
  assert.equal(followUp.task.mainRef, "dev");
  assert.equal(followUp.task.sessionId, id);
  assert.equal(followUp.task.prNumber, null);
  assert.equal((await markTaskNeedsYou(task.id, followUp.leaseId, id, "本轮未生成提交")).ok, true);
  assert.equal(await getDeliveryRetry(db, task.id), null, "原会话还有待投递的修复消息");
  assert.equal(await resumeProductionDelivery(task.id, 2, sha), false);
  const repairMessage = await db.prepare("SELECT id FROM inbox WHERE task_id=? AND delivered_at IS NULL").bind(task.id).first<{ id: number }>();
  await ackInbox(repairMessage!.id);
  assert.deepEqual(await getDeliveryRetry(db, task.id), { action: "resume-production", round: 2, sha });
  assert.equal(await resumeProductionDelivery(task.id, 1, sha), false);
  assert.equal(await resumeProductionDelivery(task.id, 2, "b".repeat(40)), false);
  await db.prepare("UPDATE tasks SET head_sha=? WHERE id=?").bind("b".repeat(40), task.id).run();
  assert.equal(await resumeProductionDelivery(task.id, 2, sha), false, "修复已产生新提交时不能回到之前的版本");
  await db.prepare("UPDATE tasks SET head_sha=NULL WHERE id=?").bind(task.id).run();
  const agent = { daemonId: id, leaseId: followUp.leaseId, sessionId: id, summary: "已验证外部权限" };
  if (recovery === "智能体") {
    await db.prepare("UPDATE tasks SET stage='running',error=NULL WHERE id=?").bind(task.id).run();
    assert.equal(await resumeProductionDelivery(task.id, 1, agent), false);
    assert.equal(await resumeProductionDelivery(task.id, 2, { ...agent, leaseId: regression.leaseId }), false);
    assert.equal(await resumeProductionDelivery(task.id, 2, { ...agent, sessionId: crypto.randomUUID() }), false);
  }
  const request = recovery === "人工" ? sha : agent;
  const resumes = await Promise.all([resumeProductionDelivery(task.id, 2, request), resumeProductionDelivery(task.id, 2, request)]);
  assert.deepEqual(resumes.sort(), [false, true]);
  assert.equal((await markTaskNeedsYou(task.id, followUp.leaseId, id, "过期的修复结果")).ok, false);
  assert.equal(await claim(id, [], true, true), null, "旧守护进程不能接手手动重跑");
  assert.deepEqual((await taskDaemonUpdate(db, task.id))?.missing, ["deliveryRetry"]);
  const resumed = (await claim(id, [], true, true, [], undefined, true, false, true))!;
  assert.equal(resumed.task.sessionId, id);
  assert.equal(resumed.task.round, 2);
  assert.equal(resumed.task.job, "delivery");
  assert.notEqual(resumed.leaseId, followUp.leaseId);
  const checkpoint = (await getDelivery(db, task.id, 2))!.state;
  assert.equal(checkpoint.productionMerge, sha);
  assert.equal(checkpoint.productionApproval, sha);
  assert.ok(checkpoint.retryDeployment);
  assert.deepEqual(await previousProductionRecovery(db, task.id, 2), previousProduction);
  assert.equal(await reportDelivery(resumed.leaseId, { ...fromProduction, round: 2, next: "production_test", state: { retryDeployment: null, productionSha: sha } }), true);
  const finalTest = (await claim(id, [], true, true, [], undefined, true, false, true))!;
  assert.equal(await reportDelivery(finalTest.leaseId, { ...fromProduction, round: 2, stage: "production_test", next: "published", state: { productionResult: "发布通过" } }), true);
  assert.equal((await getTask(task.id))?.stage, "published");
  await db.close();
});


test("共享流水线同一失败只允许一次重跑，阻塞任务可在新版 daemon 上继续观察", { skip: !url }, async () => {
  const db = new Db(url!);
  await migrate(db);
  useDb(db);
  try {
    const machineId = crypto.randomUUID();
    await hello(db, { machineId, name: "测试机器", os: "linux", agents: [{ kind: "grok", installed: true, acp: true, version: null, note: null }] });
    const project = await createProject({ name: "共享部署", githubRepo: "example/shared", machineId, agent: "grok" });
    const env = { url: "https://example.com", username: "tester", password: "example", workflow: "deploy.yml" };
    await updateProject(project.id, { deliverySettings: { preview: env, production: env } });
    const tasks = await Promise.all(["第一项", "第二项"].map(title => createTask({ projectId: project.id, title })));
    const sha = "a".repeat(40);
    const run = { id: "123", status: "failed", url: "https://example.com/run/123" };
    for (const task of tasks) {
      await db.prepare("UPDATE tasks SET stage='production_deploy',error='旧部署失败' WHERE id=?").bind(task.id).run();
      await db.prepare("UPDATE task_delivery SET state=?::jsonb WHERE task_id=? AND round=1")
        .bind(JSON.stringify({ productionSha: sha, productionRun: run }), task.id).run();
    }
    assert.equal(await claim(machineId, [], true, true, [], "0.4.3-abcdef1", false, false, false, true), null);
    await db.prepare("UPDATE machines SET os='darwin' WHERE id=?").bind(machineId).run();
    const update = await taskDaemonUpdate(db, tasks[0].id, async (os, version) => {
      assert.equal(os, "darwin");
      assert.equal(version, "0.4.3-abcdef1");
      return "0.4.3-abcdef2";
    });
    assert.equal(update?.updateVersion, "0.4.3-abcdef2");
    assert.deepEqual(update?.missing, []);
    const observe = (holding: string[] = []) => claim(machineId, holding, true, true, holding, undefined, false, false, false, false, true);
    const first = (await observe())!;
    const second = (await observe([String(first.task.id)]))!;
    assert.deepEqual((first.task.delivery as { blockedError?: string }).blockedError, "旧部署失败");
    const retry = { daemonId: machineId, round: 1, branch: "main" as const, sha, runId: run.id, attempt: "456" };
    assert.equal(await reservePipelineRetry(first.leaseId, { ...retry, round: 2 }), "blocked");
    assert.deepEqual((await Promise.all([first, second].map(lease => reservePipelineRetry(lease.leaseId, retry)))).sort(), ["reserved", "waiting"]);
    const expireReservation = () => db.prepare("UPDATE delivery_pipeline_retries SET reserved_at=0 WHERE project_id=?").bind(project.id).run();
    await expireReservation();
    assert.equal(await reservePipelineRetry(second.leaseId, retry), "blocked", "同一次失败即使过了观察期也不会重跑第二次");
    assert.equal(await reservePipelineRetry(second.leaseId, { ...retry, attempt: "457" }), "reserved");
    await expireReservation();
    assert.equal(await reservePipelineRetry(first.leaseId, { ...retry, attempt: "458" }), "blocked", "重跑次数按提交共享");
    for (const lease of [first, second]) assert.equal(await reportDelivery(lease.leaseId, {
      daemonId: machineId, round: 1, stage: "production_deploy", next: "production_deploy", state: {}, error: "旧部署失败",
    }), true);
    assert.equal(await observe(), null, "阻塞阶段以较低频率观察");
  } finally { await db.close(); }
});
