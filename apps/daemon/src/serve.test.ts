import { test } from "node:test";
import assert from "node:assert/strict";
import { BUSY_TICK_MS, IDLE_TICK_MS, WAITING_TICK_MS, nextTickMs } from "./serve.ts";

test("没有任何任务：每 60 秒一次", () => {
  assert.equal(nextTickMs([], false), 60_000);
  assert.equal(IDLE_TICK_MS, 60_000);
});

test("会话都空闲（等人审核或评论）：20 秒，且必须小于 60 秒的租约", () => {
  assert.equal(nextTickMs(["idle", "idle"], false), WAITING_TICK_MS);
  assert.ok(WAITING_TICK_MS < 60_000 / 2, "租约 60 秒，续租间隔要留出余量");
});

test("有会话在运行、等权限、启动中或有发布任务：每秒一次", () => {
  assert.equal(nextTickMs(["running"], false), BUSY_TICK_MS);
  assert.equal(nextTickMs(["idle", "needs_you"], false), BUSY_TICK_MS);
  assert.equal(nextTickMs(["starting"], false), BUSY_TICK_MS);
  assert.equal(nextTickMs(["idle"], true), BUSY_TICK_MS, "发布中要快速上报结果");
});

import { buildPrompt } from "./serve.ts";

test("提示词：项目全局指令放在任务之前；没有指令时不出现该段；超长截断", () => {
  const withIns = buildPrompt("改标题", "说明", false, "  这个项目用 pnpm，不要改 legacy/ 目录。 ");
  assert.match(withIns, /## 项目说明/);
  assert.ok(withIns.indexOf("这个项目用 pnpm") < withIns.indexOf("## 任务"), "指令在任务之前");
  assert.doesNotMatch(buildPrompt("改标题", "说明", false, "   "), /## 项目说明/);
  assert.doesNotMatch(buildPrompt("改标题", "说明"), /## 项目说明/);
  assert.ok(buildPrompt("t", "b", false, "x".repeat(20000)).length < 20000);
});

test("提示词：从已有提交继续时写明不要重做", () => {
  const sha = "c".repeat(40);
  const text = buildPrompt("接着做", "方案", false, null, { branch: "feat/login", headSha: sha });
  assert.match(text, /feat\/login/);
  assert.ok(text.indexOf("已有实现") < text.indexOf("## 任务"));
  assert.doesNotMatch(buildPrompt("接着做", "方案"), /已有实现/);
});


import { createServer } from "node:http";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { LoopDaemon } from "./daemon.ts";
import { serve } from "./serve.ts";
import { FakeForge } from "./testing/fake-forge.ts";
import { FAKE_SPEC, git, tempDir } from "./testing/fixtures.ts";

test("重新接管时先投递冲突处理消息，不能先回传旧提交供审核", async () => {
  const forge = new FakeForge();
  const dataDir = tempDir("loopd-inbox-order-");
  const repo = await forge.ensureCheckout({githubRepo:"o/r",dataDir});
  const d = new LoopDaemon({dataDir,specs:{fake:FAKE_SPEC}});
  const sid = await d.start({taskId:"repair",repo,agent:"fake",prompt:"你好",mainRef:"origin/main"});
  await d.waitFor(sid);
  const meta=d.store.getMeta(sid)!;
  writeFileSync(join(meta.cwd,"task.txt"),"old task change\n");
  git(meta.cwd,"add","-A");git(meta.cwd,"commit","-m","old task");
  await d.close();
  const controller=new AbortController();
  const requests:string[]=[];
  let claimed=false;
  const server=createServer((req,res)=>{
    requests.push(req.url!);
    let result:unknown={ok:true};
    if(req.url==="/api/daemon/claim"){
      result={claim:claimed?null:{leaseId:"lease",task:{id:"repair",title:"repair",body:"",agent:"fake",githubRepo:"o/r",repoPath:repo,mainRef:"main",sessionId:sid,reattach:true,job:"work",prNumber:7,prUrl:"https://fake/pr/7"}}};
      claimed=true;
    }else if(req.url?.includes("/inbox?"))result={items:[{id:1,kind:"message",body:"sleep",requestId:null,optionId:null}]};
    else if(req.url==="/api/daemon/inbox/1/ack")controller.abort();
    res.writeHead(200,{"content-type":"application/json"});res.end(JSON.stringify(result));
  });
  server.listen(0,"127.0.0.1");await once(server,"listening");
  const timer=setTimeout(()=>controller.abort(),15000);
  try{
    await serve({gateway:`http://127.0.0.1:${(server.address() as {port:number}).port}`,token:"fixture",daemonId:"fixture",dataDir,specs:{fake:FAKE_SPEC},forge,tickMs:1,signal:controller.signal,log:()=>{}});
    assert.ok(requests.includes("/api/daemon/inbox/1/ack"),"修复消息已经投递并确认");
    assert.equal(requests.some(p=>p.endsWith("/head")),false,"开始处理之前不能回传旧提交");
    assert.equal(forge.remoteHead(meta.branch),null,"处理消息之前不能重新推送旧分支");
  } finally {
    clearTimeout(timer);
    server.close();
    await once(server, "close");
  }
});

test("任务 PR 使用网关返回的公开地址，daemon 仍通过原地址回传", async () => {
  const forge = new FakeForge();
  const dataDir = tempDir("loopd-public-url-");
  const repo = await forge.ensureCheckout({ githubRepo: "example/demo", dataDir });
  const daemon = new LoopDaemon({ dataDir, specs: { fake: FAKE_SPEC } });
  const sid = await daemon.start({ taskId: "demo", repo, agent: "fake", prompt: "你好", mainRef: "origin/main" });
  await daemon.waitFor(sid);
  const { cwd } = daemon.store.getMeta(sid)!;
  writeFileSync(join(cwd, "task.txt"), "task change\n");
  git(cwd, "add", "task.txt");
  git(cwd, "commit", "-m", "task change");
  await daemon.close();

  const controller = new AbortController();
  let claimed = false;
  let reported = false;
  let republishDelivered = false;
  const server = createServer((req, res) => {
    let data: unknown = { ok: true };
    if (req.url === "/api/daemon/claim") {
      data = { publicUrl: "https://loop.example.com", claim: claimed ? null : { leaseId: "lease", task: {
        id: "demo", stage: "reviewing", title: "演示任务", body: "说明", githubRepo: "example/demo", mainRef: "main", sessionId: sid, reattach: true, job: "work",
      } } };
      claimed = true;
    } else if (req.url?.includes("/inbox?")) {
      data = { items: republishDelivered ? [] : [{ id: 1, kind: "republish" }] };
    } else if (req.url?.endsWith("/ack")) {
      republishDelivered = true;
    } else if (req.url?.endsWith("/head")) {
      reported = true;
      controller.abort();
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(data));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const { port } = server.address() as { port: number };
    await serve({ gateway: `http://127.0.0.1:${port}`, token: "fixture", daemonId: "fixture", dataDir, specs: { fake: FAKE_SPEC }, forge, tickMs: 10, signal: controller.signal, log: () => {} });
    assert.equal(reported, true);
    assert.match(forge.prs[0].body, /https:\/\/loop\.example\.com\/tasks\/demo/);
  } finally {
    clearTimeout(timer);
    server.close();
    await once(server, "close");
  }
});

test("只有 Cloudflare 网关要求时，daemon 才触发后台补做", async () => {
  const controller = new AbortController();
  const calls: string[] = [];
  const server = createServer((req, res) => {
    calls.push(req.url ?? "");
    if (req.url === "/api/daemon/integrations") controller.abort();
    const integrationSweep = !req.url?.includes("node");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, claim: null, integrationSweep }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const timer = setTimeout(() => controller.abort(), 8_000);
  try {
    const { port } = server.address() as { port: number };
    await serve({
      gateway: `http://127.0.0.1:${port}`,
      token: "fixture",
      daemonId: "fixture",
      dataDir: tempDir("loopd-sweep-"),
      specs: { fake: FAKE_SPEC },
      forge: new FakeForge(),
      tickMs: 20,
      integrationSweepMs: 60_000,
      signal: controller.signal,
      log: () => {},
    });
    assert.equal(calls.filter((url) => url === "/api/daemon/integrations").length, 1);
  } finally {
    clearTimeout(timer);
    server.close();
    await once(server, "close");
  }
});

for (const mode of ["tool", "text"] as const) test(`旧流程发布结果由工具决定：${mode}`, async () => {
  const forge = new FakeForge();
  const dataDir = tempDir("loopd-pub-forward-");
  const repo = await forge.ensureCheckout({ githubRepo: "example/demo", dataDir });
  const mergeSha = git(repo, "rev-parse", "HEAD").trim();
  const daemon = new LoopDaemon({ dataDir, specs: { fake: FAKE_SPEC } });
  const sid = await daemon.start({ taskId: "publish", repo, agent: "fake", prompt: "你好", mainRef: "origin/main" });
  await daemon.waitFor(sid);
  await daemon.close();

  const controller = new AbortController();
  const calls: string[] = [];
  let claimed = false;
  const server = createServer(async (req, res) => {
    const url = req.url ?? "";
    let data: unknown = { ok: true };
    if (url === "/api/daemon/claim") {
      data = { claim: claimed ? null : { leaseId: "publish-lease", task: { id: "publish", title: "演示发布", githubRepo: "example/demo", mainRef: "main", job: "publish", sessionId: sid, mergeSha } } };
      claimed = true;
    } else if (url.includes("/inbox?")) {
      data = { items: [{ id: 1, kind: "message", body: `publish-progress ${mode === "text" ? "publish-text-only" : ""}` }] };
    } else if (url.endsWith("/events")) {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString()) as {
        leaseId: string;
        events: { payload: { role?: string; text?: string } }[];
      };
      const replies = body.events.filter((event) => event.payload.role === "agent");
      if (body.leaseId === "publish-lease" && replies.some((event) => event.payload.text?.includes("发布步骤 1"))) {
        calls.push("progress");
      }
      if (replies.some((event) => event.payload.text?.includes("发布结果：成功"))) calls.push("result-event");
    } else if (url.endsWith("/complete")) {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const { outcome } = JSON.parse(Buffer.concat(chunks).toString());
      calls.push(outcome);
      controller.abort();
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(data));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    await serve({ gateway: `http://127.0.0.1:${(server.address() as { port: number }).port}`, token: "fixture", daemonId: "fixture", dataDir, specs: { fake: FAKE_SPEC }, forge, tickMs: 10, signal: controller.signal, log: () => {} });
    assert.deepEqual(calls, ["progress", "result-event", mode === "text" ? "agent_done" : "published"]);
  } finally {
    clearTimeout(timer);
    server.close();
    await once(server, "close");
  }
});

for (const scenario of ["production", "preview-failed", "text-only", "cli"] as const) {
  const preview = scenario !== "production";
  test(`原会话提交环境测试结论：${scenario}`, async () => {
    const forge = new FakeForge();
    const dataDir = tempDir("loopd-regression-");
    const repo = await forge.ensureCheckout({ githubRepo: "example/demo", dataDir });
    const sha = git(repo, "rev-parse", "HEAD").trim();
    if (preview) git(repo, "push", "origin", "HEAD:dev");
    const specs = { fake: { ...FAKE_SPEC, env: {
      FAKE_DELIVERY: "1",
      ...(scenario === "preview-failed" ? { FAKE_PREVIEW_FAILURE: "1" } : {}),
      ...(scenario === "text-only" ? { FAKE_TEST_TEXT_ONLY: "1" } : {}),
      ...(scenario === "cli" ? { FAKE_TEST_CLI: "1", FAKE_RESUME_ONLY: "1" } : {}),
    } } };
    const daemon = new LoopDaemon({ dataDir, specs });
    const sid = await daemon.start({ taskId: "regression", repo, agent: "fake", prompt: "你好", mainRef: "origin/main" });
    await daemon.waitFor(sid);
    await daemon.close();

    const controller = new AbortController();
    const environment = { url: "https://example.com", username: "tester", password: "fixture password", workflow: "deploy.yml" };
    let claimed = false;
    let result: { next: string; state: { productionResult?: string; previewPassed?: boolean }; repair?: string; error?: string } | undefined;
    const server = createServer(async (req, res) => {
      let payload: unknown = { ok: true };
      if (req.url === "/api/daemon/claim") {
        payload = { claim: claimed ? null : { leaseId: "regression-lease", task: {
          id: "regression", sessionId: sid, job: "delivery", githubRepo: "example/demo",
          delivery: {
            stage: preview ? "preview_test" : "production_test",
            settings: { preview: environment, production: environment },
            state: preview ? { previewSha: sha } : { productionSha: sha },
          },
        } } };
        claimed = true;
      } else if (req.url?.endsWith("/delivery")) {
        const chunks: Buffer[] = [];
        for await (const part of req) chunks.push(Buffer.from(part));
        result = JSON.parse(Buffer.concat(chunks).toString());
        controller.abort();
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      const { port } = server.address() as { port: number };
      await serve({ gateway: `http://127.0.0.1:${port}`, token: "fixture", daemonId: "fixture", dataDir, specs, forge, tickMs: 10, signal: controller.signal, log: () => {} });
      assert.ok(result);
      switch (scenario) {
        case "preview-failed":
          assert.equal(result.next, "running");
          assert.equal(result.state.previewPassed, false);
          assert.match(result.repair ?? "", /预览字号仍不正确/);
          break;
        case "text-only":
          // 没有提交结论先自动重测，不立刻停下等人；反复没有结论的情形由 delivery.test.ts 覆盖。
          assert.equal(result.next, "preview_test");
          assert.equal(result.state.previewPassed, false);
          assert.equal((result.state as { unclearTests?: number }).unclearTests, 1);
          assert.equal(result.error, undefined);
          break;
        case "cli":
          assert.equal(result.next, "production_review");
          assert.equal(result.state.previewPassed, true);
          break;
        case "production":
          assert.equal(result.next, "published");
          assert.match(result.state.productionResult ?? "", /已执行环境测试/);
          break;
      }
    } finally {
      clearTimeout(timer);
      server.close();
      await once(server, "close");
    }
  });
}

for (const scenario of ["blocked", "resume", "dirty", "complete", "text-only"] as const) {
  test(`工作会话通过 MCP 报告进度：${scenario}`, async () => {
    const forge = new FakeForge();
    const dataDir = tempDir("loopd-progress-");
    const repo = await forge.ensureCheckout({ githubRepo: "example/demo", dataDir });
    const controller = new AbortController();
    const specs = { fake: FAKE_SPEC };
    const daemon = new LoopDaemon({ dataDir, specs });
    const sid = scenario === "blocked" ? null : await daemon.start({ taskId: "progress", repo, agent: "fake", prompt: "原会话", mainRef: "origin/main" });
    if (sid) await daemon.waitFor(sid);
    await daemon.close();
    let claimed = false;
    let delivered = false;
    let completion: { round: number; summary: string } | undefined;
    let reported: unknown;
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const part of req) chunks.push(Buffer.from(part));
      let payload: unknown = { ok: true };
      if (req.url === "/api/daemon/claim") {
        payload = { claim: claimed ? null : { leaseId: "work-lease", task: {
          id: "progress", title: scenario === "blocked" ? "fixture-progress:blocked" : "继续部署",
          body: "示例", agent: "fake", githubRepo: "example/demo", repoPath: repo, mainRef: "main",
          sessionId: sid, job: "work", round: sid ? 2 : 1,
          ...(sid ? { delivery: { stage: "running", state: {}, settings: null } } : {}),
        } } };
        claimed = true;
      } else if (req.url?.includes("/inbox?")) {
        payload = { items: sid && !delivered ? [{ id: 1, kind: "message", body: `fixture-progress:${scenario}` }] : [] };
      } else if (req.url?.endsWith("/ack")) {
        delivered = true;
      } else if (req.url?.endsWith("/progress")) {
        reported = JSON.parse(Buffer.concat(chunks).toString());
        controller.abort();
      } else if (req.url?.endsWith("/head")) {
        completion = JSON.parse(Buffer.concat(chunks).toString()).completion;
        controller.abort();
      } else if (req.url?.endsWith("/needs-you")) {
        controller.abort();
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const timer = setTimeout(() => controller.abort(), 12_000);
    try {
      const { port } = server.address() as { port: number };
      await serve({ gateway: `http://127.0.0.1:${port}`, token: "fixture", daemonId: "fixture", dataDir, specs, forge, tickMs: 10, signal: controller.signal, log: () => {} });
      if (scenario === "complete") {
        assert.equal(reported, undefined);
        assert.deepEqual(completion, { round: 2, summary: "独立测试任务的说明" });
        assert.equal(forge.prs.length, 1);
        assert.match(daemon.store.getMeta(sid!)!.branch, /^feat\/.*-r2$/);
      } else if (scenario === "dirty" || scenario === "text-only") {
        assert.equal(completion, undefined);
        assert.equal(forge.prs.length, 0);
        assert.equal((reported as { action?: string } | undefined)?.action, "blocked");
      } else {
        const action = scenario === "blocked" ? "blocked" : "resume_production";
        assert.deepEqual(reported, {
          daemonId: "fixture", leaseId: "work-lease", sessionId: sid ?? daemon.store.listMetas()[0].id,
          round: sid ? 2 : 1, action, summary: "独立测试任务的说明",
        });
      }
    } finally {
      clearTimeout(timer);
      server.close();
      await once(server, "close");
    }
  });
}

for (const mode of ["tool", "text"] as const) test(`技术方案由工具交接：${mode}`, async () => {
  const forge = new FakeForge();
  const dataDir = tempDir("loopd-plan-handoff-");
  const repo = await forge.ensureCheckout({ githubRepo: "example/demo", dataDir });
  const specs = { fake: { ...FAKE_SPEC, env: { FAKE_DELIVERY: "1", ...(mode === "text" ? { FAKE_PLAN_TEXT_ONLY: "1" } : {}) } } };
  const controller = new AbortController();
  let claimed = false;
  let outcome: { endpoint: string; body: { title?: string; action?: string; round?: number; markdown?: string } } | undefined;
  const server = createServer(async (req, res) => {
    let result: unknown = { ok: true };
    const endpoint = req.url ?? "";
    if (endpoint === "/api/daemon/claim") {
      result = { claim: claimed ? null : { leaseId: "plan-lease", task: {
        id: "plan", title: "技术方案", body: "示例任务", githubRepo: "example/demo", mainRef: "main",
        repoPath: repo, agent: "fake", job: "work", round: 1, technicalPlan: { required: true, phase: "analyzing" },
      } } };
      claimed = true;
    } else if (endpoint.includes("/technical-plan?")) {
      result = { plan: { phase: "analyzing" } };
    } else if (endpoint.endsWith("/technical-plan") || endpoint.endsWith("/progress")) {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      outcome = { endpoint, body: JSON.parse(Buffer.concat(chunks).toString()) };
      controller.abort();
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(result));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const { port } = server.address() as { port: number };
    await serve({ gateway: `http://127.0.0.1:${port}`, token: "fixture", daemonId: "fixture", dataDir, specs, forge, tickMs: 10, signal: controller.signal, log: () => {} });
    assert.ok(outcome);
    assert.equal(forge.prs.length, 0);
    if (mode === "tool") {
      assert.ok(outcome.endpoint.endsWith("/technical-plan"));
      assert.equal(outcome.body.title, "交付流程验证");
      assert.equal(outcome.body.round, 1);
      assert.match(outcome.body.markdown ?? "", /## 验证方式/);
    } else {
      assert.ok(outcome.endpoint.endsWith("/progress"));
      assert.equal(outcome.body.action, "blocked");
    }
  } finally {
    clearTimeout(timer);
    server.close();
    await once(server, "close");
  }
});

test("交接前的检查命令弄脏了工作树：先让智能体处理一次，仍然没有交接才交给人", async () => {
  const forge = new FakeForge();
  const dataDir = tempDir("loopd-dirty-check-");
  const repo = await forge.ensureCheckout({ githubRepo: "example/demo", dataDir });
  writeFileSync(join(repo, "AGENTS.md"), "- 测试：`touch generated-by-check.txt`\n");
  git(repo, "add", "AGENTS.md");
  git(repo, "commit", "-m", "add test command");
  git(repo, "push", "origin", "HEAD:main");
  const controller = new AbortController();
  const specs = { fake: FAKE_SPEC };
  const daemon = new LoopDaemon({ dataDir, specs });
  const sid = await daemon.start({ taskId: "dirty-check", repo, agent: "fake", prompt: "原会话", mainRef: "origin/main" });
  await daemon.waitFor(sid);
  await daemon.close();
  let claimed = false;
  let delivered = false;
  let blocked: { action?: string; summary?: string } | undefined;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const part of req) chunks.push(Buffer.from(part));
    let payload: unknown = { ok: true };
    if (req.url === "/api/daemon/claim") {
      payload = { claim: claimed ? null : { leaseId: "work-lease", task: {
        id: "dirty-check", title: "继续开发", body: "示例", agent: "fake", githubRepo: "example/demo", repoPath: repo, mainRef: "main",
        sessionId: sid, job: "work", round: 2, delivery: { stage: "running", state: {}, settings: null },
      } } };
      claimed = true;
    } else if (req.url?.includes("/inbox?")) {
      payload = { items: !delivered ? [{ id: 1, kind: "message", body: "fixture-progress:complete" }] : [] };
    } else if (req.url?.endsWith("/ack")) {
      delivered = true;
    } else if (req.url?.endsWith("/progress")) {
      blocked = JSON.parse(Buffer.concat(chunks).toString());
      controller.abort();
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(payload));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const { port } = server.address() as { port: number };
    await serve({ gateway: `http://127.0.0.1:${port}`, token: "fixture", daemonId: "fixture", dataDir, specs, forge, tickMs: 10, signal: controller.signal, log: () => {} });
    const messages = new LoopDaemon({ dataDir, specs }).store.read(sid)
      .flatMap((event) => event.kind === "message" && event.payload.role === "user" ? [event.payload.text] : []);
    const first = messages.findIndex((text) => text.includes("交接前的测试或预览命令改动了工作树"));
    assert.ok(first >= 0, "先把问题和当前改动发给智能体");
    assert.match(messages[first], /generated-by-check\.txt/);
    assert.equal(blocked?.action, "blocked", "智能体仍然没有交接时才请求人处理");
    assert.equal(forge.prs.length, 0);
  } finally {
    clearTimeout(timer);
    server.close();
    await once(server, "close");
  }
});

test("预览阶段收到修改意见：回到开发时工作树对齐最新 dev，旧分支删除，且不发多余的说明", async () => {
  const forge = new FakeForge();
  const dataDir = tempDir("loopd-feedback-");
  const repo = await forge.ensureCheckout({ githubRepo: "example/demo", dataDir });
  git(repo, "push", "origin", "HEAD:dev");
  const specs = { fake: FAKE_SPEC };
  const daemon = new LoopDaemon({ dataDir, specs });
  const sid = await daemon.start({ taskId: "feedback", repo, agent: "fake", prompt: "你好", mainRef: "origin/main" });
  await daemon.waitFor(sid);
  const meta = daemon.store.getMeta(sid)!;
  // 任务分支上有一个提交并已推送，dev 随后前进：模拟「已合入 dev、预览通过」后别人又合了新内容。
  writeFileSync(join(meta.cwd, "mine.txt"), "我的改动\n");
  git(meta.cwd, "add", ".");
  git(meta.cwd, "commit", "-m", "我的改动");
  git(meta.cwd, "push", "origin", `HEAD:refs/heads/${meta.branch}`);
  const mine = git(meta.cwd, "rev-parse", "HEAD").trim();
  git(meta.cwd, "push", "origin", "HEAD:refs/heads/dev", "--force");
  const latestDev = forge.remoteHead("dev")!;
  await daemon.close();

  const controller = new AbortController();
  const environment = { url: "https://example.com", username: "tester", password: "fixture", workflow: "deploy.yml" };
  let claimed = false;
  let reported: { next: string; repair?: string; error?: string; state: { previewMerge?: string | null; feedbackRequest?: unknown; recovery?: { action: string }[] } } | undefined;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const part of req) chunks.push(Buffer.from(part));
    let payload: unknown = { ok: true };
    if (req.url === "/api/daemon/claim") {
      payload = { claim: claimed ? null : { leaseId: "feedback-lease", task: {
        id: "feedback", sessionId: sid, job: "delivery", githubRepo: "example/demo", prNumber: 1, headSha: mine,
        delivery: {
          stage: "production_review",
          settings: { preview: environment, production: environment },
          state: { previewMerge: mine, previewSha: mine, previewPassed: true, feedbackRequest: { id: "feedback-1", at: 1 } },
        },
      } } };
      claimed = true;
    } else if (req.url?.endsWith("/delivery")) {
      reported = JSON.parse(Buffer.concat(chunks).toString());
      controller.abort();
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(payload));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const { port } = server.address() as { port: number };
    await serve({ gateway: `http://127.0.0.1:${port}`, token: "fixture", daemonId: "fixture", dataDir, specs, forge, tickMs: 10, signal: controller.signal, log: () => {} });
    assert.ok(reported, "执行机回报了结果");
    assert.equal(reported.next, "running");
    assert.equal(reported.repair, undefined, "不额外发说明，用户的原话就是指令");
    assert.equal(reported.state.previewMerge, null);
    assert.equal(reported.state.feedbackRequest, null);
    assert.equal(reported.state.recovery?.at(-1)?.action, "feedback");
    const after = new LoopDaemon({ dataDir, specs });
    const updated = after.store.getMeta(sid)!;
    assert.equal(updated.base, latestDev, "工作树基线对齐到最新 dev");
    assert.equal(git(updated.cwd, "rev-parse", "HEAD").trim(), latestDev, "工作树真的被重置到最新 dev，不是只改了记录");
    assert.equal(forge.remoteHead(meta.branch), null, "旧的远端任务分支已删除，改完重新提 PR");
  } finally {
    clearTimeout(timer);
    server.close();
    await once(server, "close");
  }
});
