import assert from "node:assert/strict";
import { test } from "node:test";
import { Db } from "./pg.ts";
import { useDb } from "./db.ts";
import { migrate } from "./migrations.ts";
import { createProject, createTask, getTask, updateProject } from "./tasks.ts";
import { hello } from "./machines.ts";
import { claim, undeliveredInbox } from "./daemon-api.ts";
import { getDelivery, reportDelivery } from "./delivery.ts";
import { sendTaskReply } from "./task-conversation.ts";

const url = process.env.DATABASE_URL;
const env = { url: "https://example.com", username: "tester", password: "demo password", workflow: "deploy.yml" };
const sha = "a".repeat(40);

/** 一个已经通过预览测试、正在等你合入 main 的任务，有原会话和租约。 */
async function atProductionReview(stage: "production_review" | "preview_test" | "preview_deploy" | "production_deploy" = "production_review") {
  const db = new Db(url!);
  await migrate(db);
  useDb(db);
  const id = crypto.randomUUID();
  await hello(db, { machineId: id, name: "测试机器", os: "linux", agents: [{ kind: "grok", installed: true, acp: true, version: null, note: null }] });
  const project = await createProject({ name: "测试仓库", githubRepo: "example/project", machineId: id, agent: "grok" });
  await updateProject(project.id, { deliverySettings: { preview: env, production: env } });
  const task = await createTask({ projectId: project.id, title: "预览阶段的意见", releaseReview: false });
  await db.prepare("INSERT INTO sessions(id,task_id,agent,state,created_at,updated_at) VALUES(?,?,'grok','idle',?,?)").bind(id, task.id, Date.now(), Date.now()).run();
  await db.prepare(`UPDATE tasks SET stage=?,branch='loop/demo',pr_number=1,pr_url='https://example.com/pr/1',head_sha=?,machine_id=? WHERE id=?`).bind(stage, sha, id, task.id).run();
  const state = JSON.stringify({ previewMerge: sha, previewSha: sha, previewPassed: true,
    release: { number: 7, url: "https://example.com/pr/7", head: sha, tasks: [] }, ...(stage === "production_deploy" ? { productionMerge: "b".repeat(40) } : {}) });
  await db.prepare(`INSERT INTO task_delivery(task_id,round,repo,state,next_at) VALUES(?,1,'example/project',?::jsonb,?) ON CONFLICT(task_id,round) DO UPDATE SET state=EXCLUDED.state,next_at=EXCLUDED.next_at`)
    .bind(task.id, state, 0).run();
  const lease = (await claim(id, [], true, true, [], undefined, true, true, true, true, true))!;
  assert.ok(lease, "执行机持有这个任务的租约");
  // 领取之后任务在等人：下一次推进排到一小时以后，意见要靠 next_at=0 把它叫醒。
  await db.prepare("UPDATE task_delivery SET next_at=? WHERE task_id=?").bind(Date.now() + 3_600_000, task.id).run();
  return { db, id, task, lease };
}

for (const stage of ["production_review", "preview_test", "preview_deploy"] as const) {
  test(`${stage} 提修改意见：记下意见并催执行机，回到开发后消息交给原会话，PR 信息重置`, { skip: !url }, async () => {
    const { db, id, task, lease } = await atProductionReview(stage);
    const sent = await sendTaskReply(task.id, "按钮颜色再深一点，另外标题别换行。");
    assert.equal(sent.ok, true);
    assert.equal((sent as { feedback?: boolean }).feedback, true);
    const state = (await getDelivery(db, task.id, 1))!.state;
    assert.ok(state.feedbackRequest?.id, "意见标记写进了发布状态");
    assert.equal((await db.prepare("SELECT next_at FROM task_delivery WHERE task_id=?").bind(task.id).first<{ next_at: number }>())?.next_at, 0, "催执行机立刻取走");
    assert.equal((await getTask(task.id))?.stage, stage, "阶段此时还没动，由执行机在持有租约时迁移");
    assert.equal((await undeliveredInbox(id, 0, "work")).length, 0, "回到开发之前，消息不会被当作开发消息取走");

    // 再补一句：合并成一次返工，标记只有一个，消息按顺序都在。
    assert.equal((await sendTaskReply(task.id, "对了，暗色主题也要看一下。")).ok, true);
    assert.equal((await getDelivery(db, task.id, 1))!.state.feedbackRequest?.id, state.feedbackRequest!.id);

    // 执行机读到标记，按「预览返工」的形状回报。
    const reported = await reportDelivery(lease.leaseId, {
      daemonId: id, round: 1, stage, next: "running",
      state: { ...state, feedbackRequest: null, previewMerge: null, includedPreviewMerge: sha, previewPassed: false, release: null, productionApproval: null,
        recovery: [{ environment: "preview", sha, action: "feedback", reason: "用户在预览阶段提了修改意见" }] },
    });
    assert.equal(reported, true);
    const after = (await getTask(task.id))!;
    assert.equal(after.stage, "running", "任务回到开发");
    assert.equal(after.round, 1, "还是这一轮，不是新一轮");
    assert.equal(after.pr_number, null, "旧 PR 信息清掉，改完重新提");
    assert.equal(after.head_sha, null);
    const inbox = await undeliveredInbox(id, 0, "work");
    const bodies = inbox.map((item) => item.body ?? "");
    const userMessages = bodies.filter((body) => body.includes("按钮颜色再深一点") || body.includes("暗色主题"));
    assert.equal(userMessages.length, 2, "两条原话都交给了原会话");
    assert.ok(bodies.findIndex((b) => b.includes("按钮颜色")) < bodies.findIndex((b) => b.includes("暗色主题")), "按发送顺序");
    assert.equal(inbox.length, 2, "只有用户的两条原话，没有额外的说明");
    assert.ok(!bodies.some((body) => body.includes("请基于最新 dev 修改")), "不再有「用户提了意见」这类多余的说明");
    const notes = (await db.prepare("SELECT body FROM notifications WHERE task_id=? AND kind='feedback'").bind(task.id).all<{ body: string }>()).results;
    assert.equal(notes.length, 2, "页面能看到“已收到意见”的提示");
  });
}

test("已经开始合入生产：不打断，明确告诉用户，消息不会悄悄堆在收件箱里", { skip: !url }, async () => {
  const { db, task } = await atProductionReview("production_deploy");
  const sent = await sendTaskReply(task.id, "再改一处。");
  assert.equal(sent.ok, false);
  assert.equal((sent as { status: number }).status, 409);
  assert.match((sent as { error: string }).error, /已经开始合入生产/);
  assert.equal((await db.prepare("SELECT count(*)::int AS n FROM inbox WHERE task_id=? AND kind='message' AND body='再改一处。'").bind(task.id).first<{ n: number }>())?.n, 0);
  assert.equal((await getTask(task.id))?.stage, "production_deploy");
});

test("同一个 key 重复发送只保存一次，不会重复触发返工", { skip: !url }, async () => {
  const { db, task } = await atProductionReview("production_review");
  const key = "feishu:" + crypto.randomUUID();
  assert.equal((await sendTaskReply(task.id, "只保存一次。", key)).ok, true);
  const marker = (await getDelivery(db, task.id, 1))!.state.feedbackRequest;
  assert.ok(marker?.id);
  assert.equal((await sendTaskReply(task.id, "只保存一次。", key)).ok, true);
  assert.equal((await db.prepare("SELECT count(*)::int AS n FROM inbox WHERE task_id=? AND dedupe_key=?").bind(task.id, key).first<{ n: number }>())?.n, 1);
  assert.equal((await getDelivery(db, task.id, 1))!.state.feedbackRequest?.id, marker.id, "标记没有被重复写入");
  assert.equal((await db.prepare("SELECT count(*)::int AS n FROM notifications WHERE task_id=? AND kind='feedback'").bind(task.id).first<{ n: number }>())?.n, 1, "提示也只有一条");
});
