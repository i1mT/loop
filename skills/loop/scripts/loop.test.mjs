import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assess, createSkillProject, createTask, githubRepoFromRemote, installMachine, loginSkill, prepare } from "./loop.mjs";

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

test("登录只把凭证写进本机配置，结果里没有 token", async () => {
  const home = mkdtempSync(join(tmpdir(), "skill-home-"));
  const token = `lu_${"cd".repeat(24)}`;
  const result = await loginSkill({ url: "http://127.0.0.1:5192", email: "user@example.com", password: "secret" }, async () => ({ ok: true, status: 201, json: async () => ({ ok: true, email: "user@example.com", token }) }), home);
  assert.equal(result.ok, true);
  assert.equal(JSON.stringify(result).includes(token), false);
  assert.equal(readFileSync(join(home, ".config/loop/skill.json"), "utf8").includes(token), true);
});

test("识别 GitHub 远程地址，并在已经连上网关时不重复安装机器", async () => {
  assert.equal(githubRepoFromRemote("git@github.com:acme/app.git"), "acme/app");
  assert.equal(githubRepoFromRemote("https://github.com/acme/app"), "acme/app");
  const home = mkdtempSync(join(tmpdir(), "skill-home-"));
  mkdirSync(join(home, ".config/loop"), { recursive: true });
  writeFileSync(join(home, ".config/loop/skill.json"), JSON.stringify({ url: "http://127.0.0.1:5192", token: `lu_${"ab".repeat(24)}` }));
  const installed = await installMachine({}, { home, readConnection: () => ({ gateway: "http://127.0.0.1:5192", machineId: "m-1", token: "lm_secret" }), fetchImpl: async () => { throw new Error("不应该请求"); } });
  assert.equal(installed.already, true);
  assert.equal(installed.machineId, "m-1");
});

test("创建项目后把项目密钥写入仓库配置", async () => {
  const dir = setup();
  const home = mkdtempSync(join(tmpdir(), "skill-home-"));
  mkdirSync(join(home, ".config/loop"), { recursive: true });
  writeFileSync(join(home, ".config/loop/skill.json"), JSON.stringify({ url: "http://127.0.0.1:9", token: `lu_${"ef".repeat(24)}` }));
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), method: init.method });
    if (String(url).endsWith("/api/machines")) return { ok: true, json: async () => ({ machines: [{ id: "m-1", name: "电脑", online: true, agents: [{ kind: "claude", installed: true, acp: true, defaultModel: null, defaultEffort: null }] }] }) };
    if (String(url).endsWith("/api/projects")) return { ok: true, json: async () => ({ project: { id: "p1", name: "示例" } }) };
    return { ok: true, json: async () => ({ secret: `lp_${"12".repeat(24)}` }) };
  };
  const result = await createSkillProject(dir, { name: "示例", repo: "acme/app", machine: "m-1" }, { home, fetchImpl, readConnection: () => null });
  assert.equal(result.projectId, "p1");
  assert.equal(result.agent, "claude");
  assert.equal(calls.map((call) => call.method).join(","), "GET,POST,POST");
  assert.match(readFileSync(join(dir, ".loop/config.json"), "utf8"), /lp_1212/);
});

test("密钥文件一旦被跟踪就拒绝创建", async () => {
  const dir = setup();
  git(dir, "add", "-f", ".loop/config.json");
  git(dir, "commit", "-q", "-m", "leak");
  await assert.rejects(createTask(dir, { title: "登录", body: "方案", ignorePushed: true }, fakeFetch([])), /已经被 Git 跟踪/);
});

test("通过符号链接的路径运行脚本也能执行，不会静默什么都不做", async () => {
  const { mkdtempSync, symlinkSync, rmSync, realpathSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  const dir = mkdtempSync(join(tmpdir(), "loop-skill-link-"));
  try {
    const link = join(dir, "link");
    symlinkSync(join(realpathSync(new URL("..", import.meta.url).pathname)), link);
    const result = spawnSync(process.execPath, [join(link, "scripts/loop.mjs")], { encoding: "utf8" });
    assert.equal(result.status, 1, "没有子命令时必须报用法并以非零退出");
    assert.match(result.stderr, /用法：login/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
