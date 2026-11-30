import test from "node:test";
import assert from "node:assert/strict";
import { GitHubForge, GitLabForge, parseRemoteUrl } from "./forge.ts";

test("解析远端地址：scp、ssh、http(s) 与本地路径", () => {
  assert.deepEqual(parseRemoteUrl("git@github.com:o/r.git"), {
    host: "github.com",
    path: "o/r",
    protocol: "https",
  });
  assert.deepEqual(
    parseRemoteUrl("http://git.example.com/eval/Evaluation.git"),
    { host: "git.example.com", path: "eval/Evaluation", protocol: "http" },
  );
  assert.deepEqual(
    parseRemoteUrl("ssh://git@gitlab.example.com:2222/group/sub/repo.git"),
    {
      host: "gitlab.example.com",
      path: "group/sub/repo",
      protocol: "https",
    },
  );
  assert.equal(parseRemoteUrl("/tmp/fakeorigin/repo.git"), null);
  assert.equal(parseRemoteUrl(""), null);
});

function fakeGitLab(
  routes: Record<string, { status?: number; body: unknown }>,
) {
  const calls: { method: string; url: string; body: unknown }[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    calls.push({
      method,
      url: String(url),
      body: init?.body ? JSON.parse(String(init.body)) : null,
    });
    const match = Object.entries(routes).find(([key]) =>
      String(url).includes(key),
    );
    const hit = match?.[1] ?? { status: 404, body: { message: "not found" } };
    return new Response(JSON.stringify(hit.body), {
      status: hit.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

test("自建 GitLab：建 MR、按提交合并、状态映射与关闭", async () => {
  const created = {
    iid: 7,
    web_url: "http://gitlab.local/eval/Evaluation/-/merge_requests/7",
    state: "opened",
    sha: "head1",
    merge_commit_sha: null as string | null,
  };
  const calls: { method: string; url: string; body: unknown }[] = [];
  let mrState = "opened";
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ method, url: String(url), body });
    const u = String(url);
    if (method === "POST" && u.endsWith("/merge_requests")) {
      return Response.json(created);
    }
    if (method === "PUT" && u.endsWith("/merge_requests/7/merge")) {
      mrState = "merged";
      return Response.json({});
    }
    if (method === "POST" && u.endsWith("/notes")) return Response.json({});
    if (u.includes("/merge_requests?")) return Response.json([]);
    return Response.json({
      ...created,
      state: mrState,
      merge_commit_sha: mrState === "merged" ? "merged1" : null,
    });
  }) as unknown as typeof fetch;
  const forge = new GitLabForge({
    host: "gitlab.local",
    protocol: "http",
    token: "glpat-test",
    fetchImpl,
  });

  const pr = await forge.createPr({
    githubRepo: "eval/Evaluation",
    base: "main",
    head: "task-1",
    title: "标题",
    body: "说明",
    cwd: "/tmp",
  });
  assert.deepEqual(pr, {
    number: 7,
    url: "http://gitlab.local/eval/Evaluation/-/merge_requests/7",
  });
  const createCall = calls.find(
    (c) => c.method === "POST" && c.url.endsWith("/merge_requests"),
  );
  assert.ok(
    createCall?.url.endsWith("/api/v4/projects/eval%2FEvaluation/merge_requests"),
  );
  assert.deepEqual(createCall?.body, {
    source_branch: "task-1",
    target_branch: "main",
    title: "标题",
    description: "说明",
    remove_source_branch: false,
  });

  const merged = await forge.mergePr({
    githubRepo: "eval/Evaluation",
    number: 7,
    matchHead: "head1",
    cwd: "/tmp",
  });
  assert.equal(merged.ok, true);
  const mergeCall = calls.find((c) => c.url.endsWith("/merge_requests/7/merge"));
  assert.deepEqual(mergeCall?.body, {
    sha: "head1",
    should_remove_source_branch: false,
  });

  const info = await forge.prInfo({
    githubRepo: "eval/Evaluation",
    number: 7,
    cwd: "/tmp",
  });
  assert.deepEqual(info, { state: "MERGED", mergeSha: "merged1", head: "head1" });

  await forge.closePr({
    githubRepo: "eval/Evaluation",
    number: 7,
    comment: "驳回",
    cwd: "/tmp",
  });
  // 已合并的 MR 不重复关闭
  assert.ok(
    !calls.some((c) => c.method === "PUT" && c.url.endsWith("/merge_requests/7")),
  );
});

test("自建 GitLab：提交已变化时拒绝合并", async () => {
  const { fetchImpl } = fakeGitLab({
    "/merge_requests/3": {
      body: {
        iid: 3,
        web_url: "http://gitlab.local/x/-/merge_requests/3",
        state: "opened",
        sha: "changed",
        merge_commit_sha: null,
      },
    },
  });
  const forge = new GitLabForge({
    host: "gitlab.local",
    token: "glpat-test",
    fetchImpl,
  });
  const r = await forge.mergePr({
    githubRepo: "eval/Evaluation",
    number: 3,
    matchHead: "approved",
    cwd: "/tmp",
  });
  assert.equal(r.ok, false);
  assert.match(r.output, /提交已变/);
});

test("缺少 GITLAB_TOKEN 时给出可操作的错误", () => {
  const saved = process.env.GITLAB_TOKEN;
  delete process.env.GITLAB_TOKEN;
  try {
    assert.throws(
      () => new GitLabForge({ host: "gitlab.local" }),
      /GITLAB_TOKEN/,
    );
  } finally {
    if (saved !== undefined) process.env.GITLAB_TOKEN = saved;
  }
});

test("GitLab 部署流水线按分支、提交和 push 来源匹配", async () => {
  const sha = "a".repeat(40);
  const { calls, fetchImpl } = fakeGitLab({ "/pipelines?": { body: [
    { id: 4, ref: "dev", sha, source: "merge_request_event", status: "success" },
    { id: 3, ref: "dev", sha: "b".repeat(40), source: "push", status: "success" },
    { id: 2, ref: "dev", sha, source: "push", web_url: "https://example.com/pipelines/2", status: "canceled" },
  ] } });
  const forge = new GitLabForge({ host: "git.example.com", token: "fixture", fetchImpl });
  assert.deepEqual(await forge.pipeline({ githubRepo: "group/demo", branch: "dev", sha, workflow: "", cwd: "." }), {
    id: "2", url: "https://example.com/pipelines/2", status: "cancelled",
  });
  const query = new URL(calls[0].url).searchParams;
  assert.equal(query.get("ref"), "dev");
  assert.equal(query.get("sha"), sha);
  assert.equal(query.get("source"), "push");
});


test("GitHub 只以指定 workflow 的分支 push 结果推进部署", async () => {
  const sha = "a".repeat(40);
  const forge = new GitHubForge(async (command, args) => {
    assert.equal(command, "gh");
    const url = new URL(args[1], "https://example.com");
    assert.equal(url.pathname, "/repos/example/demo/actions/workflows/deploy.yml/runs");
    assert.equal(url.searchParams.get("event"), "push");
    assert.equal(url.searchParams.get("branch"), "main");
    assert.equal(url.searchParams.get("head_sha"), sha);
    return JSON.stringify({ workflow_runs: [
      { id: 3, head_branch: "main", head_sha: sha, event: "pull_request", status: "completed", conclusion: "success" },
      { id: 2, head_branch: "main", head_sha: sha, event: "push", status: "in_progress", conclusion: null, html_url: "https://example.com/runs/2" },
    ] });
  });
  assert.deepEqual(await forge.pipeline({ githubRepo: "example/demo", branch: "main", sha, workflow: "deploy.yml", cwd: "." }), {
    id: "2", url: "https://example.com/runs/2", status: "pending",
  });
});

test("GitHub 获取失败步骤和日志，并只重跑失败任务", async () => {
  const calls: string[][] = [];
  const forge = new GitHubForge(async (_cmd, args) => {
    calls.push(args);
    if (args[0] === "api") return JSON.stringify({ jobs: [
      { id: 7, name: "CI", conclusion: "failure", steps: [{ name: "类型检查", conclusion: "failure" }] },
    ] });
    return args[1] === "view" ? "src/app.ts: error TS2304: Cannot find name." : "";
  });
  const query = { id: "42", githubRepo: "example/demo", branch: "dev", sha: "a".repeat(40), workflow: "ci.yml", cwd: "." };
  const failure = await forge.pipelineFailure(query);
  assert.equal(failure.kind, "code");
  assert.match(failure.reason, /类型检查/);
  assert.match(failure.logs, /TS2304/);
  await forge.retryPipeline(query);
  assert.deepEqual(calls.at(-1), ["run", "rerun", "42", "--repo", "example/demo", "--failed"]);
});

test("GitLab 获取失败任务和日志，runner 故障可重跑", async () => {
  const requests: [string | undefined, string][] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    const path = new URL(url.toString()).pathname;
    requests.push([init?.method, path]);
    if (path.endsWith("/trace")) return new Response("runner disconnected\n");
    if (path.endsWith("/jobs")) return Response.json([{ id: 7, name: "deploy", failure_reason: "runner_system_failure" }]);
    return Response.json({});
  };
  const forge = new GitLabForge({ host: "git.example.com", token: "fixture", fetchImpl });
  const query = { id: "42", githubRepo: "example/demo", branch: "dev", sha: "a".repeat(40), workflow: "", cwd: "." };
  const failure = await forge.pipelineFailure(query);
  assert.equal(failure.kind, "transient");
  assert.equal(failure.retryKey, "7");
  assert.match(failure.logs, /runner disconnected/);
  await forge.retryPipeline(query);
  assert.deepEqual(requests.at(-1), ["POST", "/api/v4/projects/example%2Fdemo/pipelines/42/retry"]);
});

test("部署日志区分 rollout 等待超时、环境阻塞和代码错误", async () => {
  const rollout = [
    '2026-01-01T12:00:00Z 01O Downloading artifacts from coordinator... ok status=200 token=fixture-token',
    '2026-01-01T12:00:00Z 01O preview-ready abc1234',
    '2026-01-01T12:03:10Z 01E kubectl rollout 失败：Waiting for deployment "preview-worker" rollout to finish: 0 out of 1 new replicas have been updated...',
    '2026-01-01T12:03:10Z 01E error: timed out waiting for the condition',
    '2026-01-01T12:03:10Z 00O ERROR: Job failed: exit status 1',
  ].join('\n');
  let trace = rollout;
  const forge = new GitLabForge({ host: 'git.example.com', token: 'fixture', fetchImpl: async (url) => (
    new URL(url.toString()).pathname.endsWith('/trace') ? new Response(trace)
      : Response.json([{ id: 7, name: 'preview', failure_reason: 'script_failure' }])
  ) });
  const query = { id: '42', githubRepo: 'example/demo', branch: 'dev', sha: 'a'.repeat(40), workflow: '', cwd: '.' };
  const failure = await forge.pipelineFailure(query);
  assert.equal(failure.kind, 'transient');
  assert.match(failure.logs, /^error: timed out waiting for the condition$/m);
  assert.doesNotMatch(failure.logs, /fixture-token/);
  for (const evidence of ['Error from server (Forbidden): permission denied', 'ImagePullBackOff', 'ProgressDeadlineExceeded']) {
    trace = `${rollout}\n${evidence}`;
    assert.equal((await forge.pipelineFailure(query)).kind, 'blocked');
  }
  trace = 'error TS2304: Cannot find name.';
  assert.equal((await forge.pipelineFailure(query)).kind, 'code');
  // 关键词之外的脚本失败也交给智能体修复，而不是停下来等人。
  trace = 'skill 与功能／CLI 不一致，请更新指南并执行 make cli-docs：manifest.json\nmake: *** [Makefile:27: skill-check] Error 1\nERROR: Job failed: exit status 2';
  assert.equal((await forge.pipelineFailure(query)).kind, 'code');
  trace = 'ERROR: Job failed: exit status 1';
  assert.equal((await forge.pipelineFailure(query)).kind, 'code');
  // 有环境类证据时仍然等人处理，读不到任何日志时也没有可修复的信息。
  trace = 'skill-check Error 1\nError from server (Forbidden): permission denied';
  assert.equal((await forge.pipelineFailure(query)).kind, 'blocked');
  trace = '';
  assert.equal((await forge.pipelineFailure(query)).kind, 'blocked');
});
