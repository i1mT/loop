import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assess, createTask, prepare } from "./loop.mjs";

const key = `lp_${"ab".repeat(24)}`;

function git(cwd, ...args) {
  execFileSync("git", args, { cwd, stdio: "pipe" });
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "skill-"));
  const origin = mkdtempSync(join(tmpdir(), "skill-origin-"));
  git(origin, "init", "-q", "--bare");
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "t@loop.local");
  git(dir, "config", "user.name", "skill-test");
  writeFileSync(join(dir, "a.txt"), "hello\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  git(dir, "remote", "add", "origin", origin);
  git(dir, "push", "-q", "-u", "origin", "main");
  mkdirSync(join(dir, ".loop"));
  writeFileSync(join(dir, ".loop/config.json"), JSON.stringify({ url: "http://127.0.0.1:9", key }));
  return dir;
}

function fakeFetch(calls) {
  return async (url, init) => {
    calls.push({ url: String(url), body: init.body });
    if (String(url).endsWith("/api/v1/uploads")) {
      return { ok: true, status: 201, json: async () => ({ ok: true, url: "http://127.0.0.1:9/api/files/img.png" }) };
    }
    return { ok: true, status: 201, json: async () => ({ ok: true, task: { id: "t1", url: "http://127.0.0.1:9/tasks/t1", continuationReady: true } }) };
  };
}

test("有未提交的代码时拒绝创建任务，也不会请求 Loop", async () => {
  const dir = setup();
  writeFileSync(join(dir, "a.txt"), "half\n");
  const calls = [];
  await assert.rejects(createTask(dir, { title: "登录", body: "方案" }, fakeFetch(calls)), /没提交/);
  assert.equal(calls.length, 0);
});

test("默认分支上的半成品会改到新分支并推送，主分支停留在原提交", async () => {
  const dir = setup();
  const main = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir }).toString().trim();
  writeFileSync(join(dir, "login.ts"), "export const login = 1;\n");
  writeFileSync(join(dir, "other.ts"), "export const other = 1;\n");
  const prepared = await prepare(dir, { branch: "feat/login", message: "登录写了一半", paths: ["login.ts"] });
  assert.equal(prepared.branch, "feat/login");
  assert.equal(prepared.dirty.length + prepared.untrackedCode.length, 1);
  assert.equal(execFileSync("git", ["rev-parse", "main"], { cwd: dir }).toString().trim(), main);
  assert.equal(execFileSync("git", ["rev-parse", "origin/feat/login"], { cwd: dir }).toString().trim(), prepared.headSha);
  const calls = [];
  await assert.rejects(createTask(dir, { title: "登录", body: "方案", continue: true }, fakeFetch(calls)), /未提交/);
  rmSync(join(dir, "other.ts"));
  const created = await createTask(dir, { title: "登录", body: "把按钮改成进入", continue: true, images: [] }, fakeFetch(calls));
  const payload = JSON.parse(calls.at(-1).body);
  assert.equal(payload.continuation.branch, "feat/login");
  assert.equal(payload.continuation.headSha, prepared.headSha);
  assert.match(payload.body, /不要把已经做完的部分重新实现/);
  assert.equal(created.task.id, "t1");
});

test("图片会上传并写进任务说明；已推送但不相关的提交必须显式忽略", async () => {
  const dir = setup();
  writeFileSync(join(dir, "note.png"), "png");
  git(dir, "switch", "-c", "feat/note");
  writeFileSync(join(dir, "note.txt"), "done\n");
  git(dir, "add", "note.txt");
  git(dir, "commit", "-q", "-m", "note");
  git(dir, "push", "-q", "-u", "origin", "feat/note");
  const calls = [];
  await assert.rejects(createTask(dir, { title: "别的事", body: "方案" }, fakeFetch(calls)), /超前/);
  const ignored = await createTask(dir, { title: "别的事", body: "方案", ignorePushed: true, images: ["note.png"] }, fakeFetch(calls));
  const payload = JSON.parse(calls.at(-1).body);
  assert.equal(payload.continuation, undefined);
  assert.match(payload.body, /api\/files\/img\.png/);
  assert.equal(ignored.ok, true);
  assert.equal((await assess(dir)).images[0], "note.png");
});

test("密钥文件一旦被跟踪就拒绝创建", async () => {
  const dir = setup();
  git(dir, "add", "-f", ".loop/config.json");
  git(dir, "commit", "-q", "-m", "leak");
  await assert.rejects(createTask(dir, { title: "登录", body: "方案", ignorePushed: true }, fakeFetch([])), /已经被 Git 跟踪/);
});
