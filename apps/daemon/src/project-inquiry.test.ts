import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { investigateProject, progressSummary } from "./project-inquiry.ts";
import { FAKE_SPEC, git, makeRepo } from "./testing/fixtures.ts";

test("代码调查在项目仓库的独立提交副本里运行", async () => {
  const repo = makeRepo();
  try {
    writeFileSync(join(repo, "a.txt"), "未提交的新内容\n");
    writeFileSync(join(repo, "draft.txt"), "未提交的临时文件\n");
    const before = git(repo, "status", "--porcelain");
    const result = await investigateProject({
      id: "example-inquiry", leaseId: "example-lease", repoPath: repo, agent: "fake",
      model: null, effort: null, question: "fixture-read-project",
    }, FAKE_SPEC);
    assert.equal(result.commitSha, git(repo, "rev-parse", "HEAD").trim());
    assert.match(result.answer, /a\.txt:1 hello。未提交草稿：无/);
    assert.equal(readFileSync(join(repo, "a.txt"), "utf8"), "未提交的新内容\n");
    assert.equal(git(repo, "status", "--porcelain"), before);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

const inquiry = (question: string, repoPath: string) => ({
  id: "example-inquiry", leaseId: "example-lease", repoPath, agent: "fake", model: null, effort: null, question,
});

test("只要 agent 还在输出就一直等，超过以前的总时限也不会判超时，并且定期汇报进度", async () => {
  const repo = makeRepo();
  try {
    const progress: string[] = [];
    let heartbeats = 0;
    // 总时长约 3 秒，远超“从开始计时的固定时限”；停滞时限只有 1 秒，靠持续输出续命。
    const result = await investigateProject(inquiry("fixture-slow-inquiry:30", repo), FAKE_SPEC, undefined, {
      stallMs: 1_000, heartbeatMs: 300, progressMs: 600,
      heartbeat: async () => { heartbeats++; return true; },
      progress: async (summary) => { progress.push(summary); },
    });
    assert.match(result.answer, /第1段发现。.*第30段发现。/);
    assert.doesNotMatch(result.answer, /规定时间|没有任何输出/);
    assert.ok(result.commitSha);
    assert.ok(heartbeats >= 3, `心跳至少几次，实际 ${heartbeats}`);
    assert.ok(progress.length >= 2, `进度至少两条，实际 ${progress.length}`);
    assert.ok(progress.every((text, i) => i === 0 || text !== progress[i - 1]), "内容没变化就不重复汇报");
    assert.ok(progress.at(-1)!.length > progress[0].length, "后面的进度比前面更完整");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("agent 连续一段时间没有任何输出才算卡死，并说明是卡死而不是超时", async () => {
  const repo = makeRepo();
  try {
    const started = Date.now();
    const result = await investigateProject(inquiry("fixture-silent-inquiry", repo), FAKE_SPEC, undefined, { stallMs: 600 });
    assert.match(result.answer, /连续 \d+ 分钟没有任何输出/);
    assert.equal(result.commitSha, null);
    assert.ok(Date.now() - started < 8_000, "卡死后很快停止，不会一直挂着");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("租约被网关收回时停手，并标记为被中断，不当作答复保存", async () => {
  const repo = makeRepo();
  try {
    let calls = 0;
    const result = await investigateProject(inquiry("fixture-silent-inquiry", repo), FAKE_SPEC, undefined, {
      stallMs: 60_000, heartbeatMs: 100, heartbeat: async () => ++calls < 3,
    });
    assert.equal((result as { interrupted?: boolean }).interrupted, true);
    assert.equal(result.commitSha, null);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("关机信号立刻停止调查，同样标记为被中断", async () => {
  const repo = makeRepo();
  try {
    const shutdown = new AbortController();
    setTimeout(() => shutdown.abort(), 300);
    const result = await investigateProject(inquiry("fixture-silent-inquiry", repo), FAKE_SPEC, shutdown.signal, { stallMs: 60_000 });
    assert.equal((result as { interrupted?: boolean }).interrupted, true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("进度摘要取最近的一段并压缩空白", () => {
  assert.equal(progressSummary(""), "");
  assert.equal(progressSummary("  第一行\n\n  第二行  "), "第一行 第二行");
  const long = "甲".repeat(1000);
  const summary = progressSummary(long, 400);
  assert.equal(summary.length, 401);
  assert.ok(summary.startsWith("…"));
});
