import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { claim, ingestEvents, undeliveredInbox, ackInbox } from "../../daemon-api.ts";
import { useDb } from "../../db.ts";
import { getHumanQuestion, respondToHumanQuestion } from "../../human-questions.ts";
import { hello } from "../../machines.ts";
import { migrate } from "../../migrations.ts";
import { Db } from "../../pg.ts";
import { setTaskPaused } from "../../task-conversation.ts";
import { createProject, createTask } from "../../tasks.ts";
import { saveBinding } from "../bindings.ts";
import { claimProjectInquiry, finishProjectInquiry, heartbeatProjectInquiry, reportProjectInquiryProgress } from "../manager/inquiries.ts";
import { scanDailySummaries } from "../manager/preferences.ts";
import { enqueue } from "../jobs/store.ts";
import { processFeishuCallbackJob, processFeishuJobs } from "../jobs/runner.ts";

const database = process.env.DATABASE_URL;
const key = Buffer.alloc(32, 7).toString("base64");
const origin = "https://loop.example.com";

test("飞书经理消费原会话选项题，并逐项拒绝已变化的审核", { skip: !database }, async () => {
  const db = new Db(database!);
  await migrate(db);
  useDb(db);
  const suffix = crypto.randomUUID();
  const space = "manager-space-" + suffix;
  const user = "manager-user-" + suffix;
  const machine = "manager-machine-" + suffix;
  const sid = "manager-session-" + suffix;
  await db.prepare("INSERT INTO spaces(id,name,created_at) VALUES(?,?,0)").bind(space, "示例团队").run();
  await db.prepare('INSERT INTO "user"(id,name,email) VALUES(?,?,?)').bind(user, "示例成员", user + "@example.com").run();
  await db.prepare("INSERT INTO space_members(space_id,user_id,role,created_at) VALUES(?,?,'owner',0)").bind(space, user).run();
  await hello(db, { machineId: machine, agents: [{ kind: "grok", installed: true, acp: true, version: "test", note: null }] });
  await db.prepare("UPDATE machines SET owner_user_id=? WHERE id=?").bind(user, machine).run();
  await db.prepare("INSERT INTO space_machines(space_id,machine_id,created_at,shared) VALUES(?,?,0,1)").bind(space, machine).run();
  const project = await createProject({ name: "订单", spaceId: space, githubRepo: "example/orders", machineId: machine, agent: "grok" });
  const binding = await saveBinding(db, space, { appId: "cli_" + suffix.replaceAll("-", ""), appSecret: "example", verificationToken: "example",
    encryptKey: "example", wikiUrl: "https://test.feishu.cn/wiki/example", enabled: true }, key);
  await db.prepare("INSERT INTO feishu_identities(binding_id,open_id,user_id) VALUES(?,'example-user',?)").bind(binding.id, user).run();
  const task = await createTask({ projectId: project.id, title: "导出格式" });
  const lease = await claim(machine, [], true);
  assert.ok(lease);
  const questionId = crypto.randomUUID();
  const events = [
    { seq: 0, kind: "needs_you", payload: { reason: "agent", question: "要保留旧格式吗", options: [
      { id: "keep", label: "保留" }, { id: "replace", label: "替换" },
    ], business: { id: questionId, round: 1, evidence: "有客户通过列号导入数据。" } }, at: Date.now() },
    { seq: 1, kind: "status", payload: { state: "needs_you" }, at: Date.now() },
  ];
  let denyTypingReaction = false;
  const calls: { url: string; method: string; body: { content?: string; uuid?: string } }[] = [];
  // 被引用消息的内容：测试里按消息号设置。没设置的消息读取会失败，对应飞书拒绝读取的情形。
  const quoted = new Map<string, string>();
  const fetchImpl: typeof fetch = async (url, init) => {
    if (String(url).includes("/auth/")) return Response.json({ code: 0, tenant_access_token: "example-token" });
    const read = String(url).match(/\/im\/v1\/messages\/([^/?]+)$/);
    if (read && (init?.method ?? "GET") === "GET") {
      const text = quoted.get(decodeURIComponent(read[1]));
      return text === undefined ? Response.json({ code: 230002 }, { status: 400 })
        : Response.json({ code: 0, data: { items: [{ msg_type: "text", body: { content: JSON.stringify({ text }) } }] } });
    }
    const body = JSON.parse(String(init?.body));
    calls.push({ url: String(url), method: init?.method ?? "GET", body });
    if (denyTypingReaction && String(url).endsWith("/reactions")) return Response.json({ code: 99991672 });
    return Response.json({ code: 0, data: { message_id: "om_" + body.uuid } });
  };
  const drain = () => processFeishuJobs(db, key, origin, 50, fetchImpl);
  const queueMessage = async (id: string, text: string, parent_id?: string) => {
    const jobKey = "manager-test:" + suffix + ":" + id;
    await enqueue(db, binding.id, "inbox", jobKey, {
      sender: { sender_id: { open_id: "example-user" }, sender_type: "user" },
      message: { message_id: id, chat_id: "oc_private", chat_type: "p2p", message_type: "text", content: JSON.stringify({ text }), parent_id },
    });
    return jobKey;
  };
  const send = async (id: string, text: string, parentId?: string) => {
    await queueMessage(id, text, parentId);
    assert.equal((await drain()).failed, 0);
  };
  try {
    for (let i = 0; i < 2; i++) assert.equal((await ingestEvents(sid, lease.leaseId, machine, events)).ok, true);
    assert.equal((await drain()).failed, 0);
    const card = await db.prepare("SELECT remote_message_id FROM feishu_jobs WHERE dedupe_key=?").bind("question:" + questionId + ":notice").first<{ remote_message_id: string }>();
    assert.ok(card?.remote_message_id);
    assert.ok(calls.some(call => call.url.includes("open_id") && call.body.content?.includes(questionId)));
    await send("ask", "有多少客户受影响？", card.remote_message_id);
    let entries = await undeliveredInbox(sid, 0, "work");
    assert.equal(entries.length, 1);
    assert.equal(entries[0].optionId, "clarify");
    assert.equal((await getHumanQuestion(db, questionId))?.answer, null);
    await ackInbox(entries[0].id);
    await ingestEvents(sid, lease.leaseId, machine, [{ seq: 2, kind: "question_followup", at: Date.now(), payload: { round: 1, inboxId: entries[0].id, text: "两位客户。" } }]);
    await drain();
    assert.ok(calls.some(call => call.url.endsWith("/ask/reply") && call.body.content?.includes("两位客户")));
    await enqueue(db, binding.id, "question-action", "manager-test-button:" + suffix, {
      operator: { open_id: "example-user" }, action: { value: { questionId, optionId: "keep" } },
      context: { open_message_id: card.remote_message_id, open_chat_id: "oc_private" },
    });
    assert.equal((await drain()).failed, 0);
    assert.equal((await getHumanQuestion(db, questionId))?.answer, "保留");
    entries = await undeliveredInbox(sid, 0, "work");
    assert.equal(entries.length, 1);
    assert.equal(entries[0].optionId, "resolved");
    assert.match(entries[0].body ?? "", /保留/);
    await ackInbox(entries[0].id);
    await drain();
    assert.ok(calls.some(call => call.method === "PATCH" && call.body.content?.includes("原会话已处理")));

    const q2 = crypto.randomUUID();
    await ingestEvents(sid, lease.leaseId, machine, [{ ...events[0], seq: 3, payload: { ...events[0].payload, business: { id: q2, round: 1, evidence: "版本不同。" } } }]);
    const q = (await getHumanQuestion(db, q2))!;
    const decisions = await Promise.all(["A", "B"].map(text => respondToHumanQuestion(db, q, user, space, { kind: "answer", text }, "race-" + q2 + text)));
    assert.equal(decisions.filter(result => result.ok).length, 1);
    await db.prepare("UPDATE tasks SET round=2 WHERE id=?").bind(task.id).run();
    assert.equal((await undeliveredInbox(sid, 0, "work")).length, 0);

    const other = await createTask({ projectId: project.id, title: "订单筛选" });
    await db.prepare("UPDATE tasks SET stage='reviewing',head_sha='aaaaaaaa',updated_at=0 WHERE id IN (?,?)").bind(task.id, other.id).run();
    await send("review", "列出待审核");
    assert.ok(calls.some(call => call.body.content?.includes("批准改动") && call.body.content?.includes("订单筛选")));
    await db.prepare("UPDATE tasks SET head_sha='bbbbbbbb' WHERE id=?").bind(task.id).run();
    await send("approve", "前两项通过");
    assert.ok(calls.some(call => call.body.content?.includes("审核对象已变化") && call.body.content?.includes("已批准改动")));
    const result = await db.prepare("SELECT approved_sha FROM tasks WHERE id=?").bind(other.id).first<{ approved_sha: string }>();
    assert.equal(result?.approved_sha, "aaaaaaaa");

    const held = await createTask({ projectId: project.id, title: "暂停中的需求", dependencies: [{ taskId: other.id, round: 1 }] });
    assert.equal((await setTaskPaused(held.id, 1, true, "hold-" + suffix)).ok, true);
    assert.equal((await claim(machine, [task.id, other.id], true, false, [task.id, other.id]))?.task.id, undefined);
    assert.equal((await setTaskPaused(held.id, 1, false, "resume-" + suffix)).ok, true);
    assert.equal((await claim(machine, [task.id, other.id], true, false, [task.id, other.id]))?.task.id, undefined);
    await db.prepare("UPDATE tasks SET stage='published' WHERE id=?").bind(other.id).run();
    assert.equal((await claim(machine, [task.id, other.id], true, false, [task.id, other.id]))?.task.id, held.id);

    const projects = [project];
    for (let i = 1; i <= 11; i++) projects.push(await createProject({ name: "示例项目 " + i, spaceId: space, githubRepo: "example/project-" + i, machineId: machine, agent: "grok" }));
    const nextProject = projects[1];
    const peer = await createTask({ projectId: nextProject.id, title: "导出格式" });
    const peerLease = await claim(machine, [task.id, other.id, held.id], true, false, [task.id, other.id, held.id]);
    assert.equal(peerLease?.task.id, peer.id);
    const peerQuestion = crypto.randomUUID();
    await ingestEvents("peer-" + sid, peerLease!.leaseId, machine, [
      { ...events[0], payload: { ...events[0].payload, business: { id: peerQuestion, round: 1, evidence: "另一套格式。" } } }, events[1],
    ]);
    await send("pending", "我的待处理");
    assert.ok(calls.some(call => call.body.content?.includes(peerQuestion) && call.body.content?.includes("待我回答")));
    assert.equal((await getHumanQuestion(db, peerQuestion))?.answer, null);

    let modelReply: unknown;
    let onModelRequest: ((payload: { messages: { role: string; content: string }[] }) => void) | undefined;
    const model = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const payload = JSON.parse(body);
      assert.equal(payload.model, "example-model");
      onModelRequest?.(payload);
      res.setHeader("content-type", "application/json").end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(modelReply) } }] }));
    });
    await new Promise<void>(resolve => model.listen(0, "127.0.0.1", resolve));
    const modelPort = (model.address() as { port: number }).port;
    const previousEnvironment = [process.env.LOOP_MANAGER_MODEL, process.env.LOOP_MANAGER_BASE_URL];
    process.env.LOOP_MANAGER_MODEL = "example-model";
    process.env.LOOP_MANAGER_BASE_URL = "http://127.0.0.1:" + modelPort + "/v1";
    try {
      await db.prepare("UPDATE project_machines SET local_path=? WHERE project_id=? AND machine_id=?")
        .bind("/example/checkout/orders", project.id, machine).run();
      await db.prepare("UPDATE machines SET capabilities=?::jsonb WHERE id=?")
        .bind(JSON.stringify({ projectInquiry: true }), machine).run();
      modelReply = { intent: "investigate", projectId: project.id, question: "在哪里解析 CSV 导出列？" };
      await send("inquiry", "订单项目在哪里解析 CSV 导出列？");
      assert.ok(calls.some(call => call.body.content?.includes("这个项目的 agent")));
      assert.equal(await claimProjectInquiry(db, "another-machine"), null);
      const inquiry = await claimProjectInquiry(db, machine) as { id: string; leaseId: string; repoPath: string; agent: string; question: string } | null;
      assert.ok(inquiry);
      assert.equal(inquiry.repoPath, "/example/checkout/orders");
      assert.equal(inquiry.agent, "grok");
      assert.equal(inquiry.question, "订单项目在哪里解析 CSV 导出列？");
      assert.equal(await claimProjectInquiry(db, machine), null);

      // 调查还在进行：心跳顺延租约，进度作为话题回复发出，换了机器或租约就不行。
      const lease = { id: inquiry.id, daemonId: machine, leaseId: inquiry.leaseId };
      const until = async () => Number((await db.prepare("SELECT lease_until FROM feishu_project_inquiries WHERE turn_id=?")
        .bind(inquiry.id).first<{ lease_until: number }>())!.lease_until);
      await db.prepare("UPDATE feishu_project_inquiries SET lease_until=? WHERE turn_id=?").bind(Date.now() + 1_000, inquiry.id).run();
      assert.equal(await heartbeatProjectInquiry(db, { ...lease, leaseId: "expired-lease" }), false);
      assert.equal(await heartbeatProjectInquiry(db, { ...lease, daemonId: "another-machine" }), false);
      assert.equal(await heartbeatProjectInquiry(db, lease), true);
      assert.ok(await until() > Date.now() + 60_000, "心跳把租约顺延到之后");
      assert.deepEqual(await reportProjectInquiryProgress(db, { ...lease, leaseId: "expired-lease", summary: "不该发" }), { status: "stale" });
      const first = await reportProjectInquiryProgress(db, { ...lease, summary: "已经读完 src/export.ts，正在对照 CSV 列定义。" });
      assert.equal(first.status, "sent");
      const second = await reportProjectInquiryProgress(db, { ...lease, summary: "解析逻辑在第 24 行，正在确认调用方。" });
      assert.equal(second.status, "sent");
      assert.notEqual((first as { key: string }).key, (second as { key: string }).key, "每条进度是独立的一条回复");
      await drain();
      const progress = calls.filter(call => call.url.endsWith("/inquiry/reply") && call.body.content?.includes("还在查"));
      assert.equal(progress.length, 2);
      assert.ok(progress[0].body.content!.includes("正在对照 CSV 列定义"));
      assert.ok(progress[1].body.content!.includes("正在确认调用方"));
      assert.ok(!calls.some(call => call.body.content?.includes("未在规定时间内")));
      // 防刷屏：同一次调查的进度有上限。
      for (let i = 0; i < 30; i++) await reportProjectInquiryProgress(db, { ...lease, summary: "还在查 " + i });
      assert.deepEqual(await reportProjectInquiryProgress(db, { ...lease, summary: "再发一条" }), { status: "limit" });

      const result = { id: inquiry.id, daemonId: machine, leaseId: inquiry.leaseId, answer: "src/export.ts:24 定义了 CSV 列。", commitSha: "c".repeat(40) };
      assert.equal(await finishProjectInquiry(db, { ...result, leaseId: "expired-lease" }), false);
      assert.equal(await finishProjectInquiry(db, result), true);
      assert.equal(await finishProjectInquiry(db, result), false);
      assert.equal(await heartbeatProjectInquiry(db, lease), false, "调查结束后不再续租约");
      assert.deepEqual(await reportProjectInquiryProgress(db, { ...lease, summary: "迟到的进度" }), { status: "stale" });
      await drain();
      assert.equal(calls.filter(call => call.url.endsWith("/inquiry/reply") && call.body.content?.includes("src/export.ts:24")).length, 1);
      modelReply = { intent: "investigate" };
      const inquiryReplyId = await db.prepare("SELECT remote_message_id FROM feishu_jobs WHERE dedupe_key=?")
        .bind("project-inquiry:" + inquiry.id).first<{ remote_message_id: string }>();
      assert.ok(inquiryReplyId?.remote_message_id);
      const chatKey = await queueMessage("chat", "能再解释一下你刚才的判断吗？", inquiryReplyId.remote_message_id);
      onModelRequest = payload => {
        assert.ok(!JSON.stringify(payload.messages).includes("src/export.ts:24"));
        const reaction = calls.filter(call => call.url.endsWith("/chat/reactions"));
        assert.equal(reaction.length, 1);
        assert.deepEqual(reaction[0].body, { reaction_type: { emoji_type: "Typing" } });
        assert.ok(!calls.some(call => call.url.endsWith("/chat/reply")));
      };
      await Promise.all([
        processFeishuCallbackJob(db, key, origin, chatKey, fetchImpl),
        processFeishuCallbackJob(db, key, origin, chatKey, fetchImpl),
      ]);
      assert.equal(calls.filter(call => call.url.endsWith("/chat/reply") && call.body.content?.includes("转给这个项目的 agent")).length, 1);
      const continued = await claimProjectInquiry(db, machine);
      assert.ok(continued);
      assert.ok(continued.question.startsWith("能再解释一下你刚才的判断吗？"));
      assert.ok(continued.question.includes(result.answer));
      assert.equal(await finishProjectInquiry(db, { ...result, ...continued, daemonId: machine }), true);
      denyTypingReaction = true;
      onModelRequest = () => {
        assert.ok(calls.some(call => call.url.endsWith("/fallback/reply") && call.body.content?.includes("正在处理")));
      };
      modelReply = { intent: "investigate", projectId: project.id };
      await processFeishuCallbackJob(db, key, origin, await queueMessage("fallback", "能一起聊下导出体验吗"), fetchImpl);
      assert.ok(calls.some(call => call.url.endsWith("/fallback/reply") && call.body.content?.includes("转给这个项目的 agent")));
      denyTypingReaction = false;
      onModelRequest = undefined;
      modelReply = { intent: "chat", reply: "模型生成的项目结论" };
      await send("unsupported", "没说哪个项目的问题");
      assert.ok(calls.some(call => call.url.endsWith("/unsupported/reply")));
      assert.ok(!calls.some(call => call.url.endsWith("/unsupported/reply") && call.body.content?.includes("模型生成的项目结论")));
      // 引用项目 agent 的长答复说「根据这个回答创建任务」：原文必须随任务交给执行的 agent，而不是被模型概括成一句。
      const analysis = "## 一、数据是不是过时\nbackend/app/overview.py:28-72 里近 14 天的统计口径是全平台。\n\n## 二、图表\nweb/src/routes/_workspace/overview.tsx:7 直接从 recharts 导入，第 40 行手写内联 contentStyle。\n" + "补充证据。".repeat(300);
      const taskBodyOf = async (title: string) => (await db.prepare("SELECT body FROM tasks WHERE project_id=? AND title=?").bind(project.id, title).first<{ body: string }>())?.body ?? "";
      quoted.set(inquiryReplyId.remote_message_id, "Orders · 项目 agent\n\n" + analysis);
      modelReply = { intent: "create", tasks: [{ projectId: project.id, title: "总览页对齐图表规范", body: "根据项目 agent 上一轮的分析，把总览图表改成项目自己的封装。" }] };
      await send("evidence-read", "根据这个回答，创建一个任务，去做", inquiryReplyId.remote_message_id);
      const readBody = await taskBodyOf("总览页对齐图表规范");
      assert.ok(readBody.startsWith("根据项目 agent 上一轮的分析"), "模型写的需求说明在前");
      assert.ok(readBody.includes("overview.tsx:7 直接从 recharts 导入"), "引用的原文进了任务正文");
      assert.ok(readBody.length > analysis.length, "附的是完整原文，不是摘要");

      // 飞书读不到被引用消息时，回退到 Loop 自己保存的项目 agent 答复。
      quoted.delete(inquiryReplyId.remote_message_id);
      modelReply = { intent: "create", tasks: [{ projectId: project.id, title: "回退读取依据", body: "按项目 agent 的结论处理 CSV 列。" }] };
      await send("evidence-fallback", "根据这个回答，创建一个任务，去做", inquiryReplyId.remote_message_id);
      const fallbackBody = await taskBodyOf("回退读取依据");
      assert.ok(fallbackBody.includes("src/export.ts:24 定义了 CSV 列。"), "读不到引用时用 Loop 保存的答复");

      // 没有引用时不凭空附任何东西。
      modelReply = { intent: "create", tasks: [{ projectId: project.id, title: "没有引用的任务", body: "只有这一句。" }] };
      await send("evidence-none", "创建一个任务，只有这一句");
      assert.equal(await taskBodyOf("没有引用的任务"), "只有这一句。");

      modelReply = { intent: "create", tasks: [
        { projectId: project.id, title: "整理报表接口", body: "保证旧接口兼容" },
        { projectId: nextProject.id, title: "接入报表界面", body: "等待报表接口发布", after: [0] },
      ] };
      await send("dispatch", "按刚说的让这两个项目都开始做");
      assert.ok(calls.some(call => call.body.content?.includes("等前置任务发布后开始")));
      assert.ok(await db.prepare("SELECT 1 FROM task_dependencies d JOIN tasks t ON t.id=d.task_id WHERE t.project_id=? AND t.title='接入报表界面'").bind(nextProject.id).first());
      modelReply = { intent: "watch", taskId: task.id };
      await send("watch", "导出上线后告诉我");
      await db.prepare("UPDATE tasks SET stage='published' WHERE id=?").bind(task.id).run();
      await drain();
      assert.ok(calls.some(call => call.url.endsWith("/watch/reply") && call.body.content?.includes("已发布")));
      modelReply = { intent: "notifications", mode: "daily", hour: 0 };
      await send("preference", "每天给我进度汇总");
      const before = calls.filter(call => call.body.content?.includes("Loop 进度汇总")).length;
      const when = new Date("2026-12-20T11:00:00Z");
      await scanDailySummaries(db, when);
      await scanDailySummaries(db, when);
      await drain();
      assert.equal(calls.filter(call => call.body.content?.includes("Loop 进度汇总")).length - before, 1);
    } finally {
      for (const [i, name] of ["LOOP_MANAGER_MODEL", "LOOP_MANAGER_BASE_URL"].entries()) {
        const value = previousEnvironment[i];
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
      await new Promise<void>(resolve => model.close(() => resolve()));
    }
  } finally {
    await db.prepare("UPDATE space_feishu_bindings SET enabled=0 WHERE id=?").bind(binding.id).run();
    await db.close();
  }
});
