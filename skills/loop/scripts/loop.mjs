#!/usr/bin/env node
// 把已经聊好的方案交给 Loop。先看本地有没有写了一半的代码，再上传图片、创建任务。
import { createHash } from "node:crypto";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, extname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const IMAGE_TYPE = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };

export async function git(cwd, args) {
  try {
    const { stdout } = await exec("git", args, { cwd, maxBuffer: 16 * 1024 * 1024 });
    return stdout.toString();
  } catch (error) {
    const stderr = error.stderr?.toString?.() ?? "";
    const failure = new Error((stderr || error.message || "git 失败").trim());
    failure.code = "GIT";
    throw failure;
  }
}

function parseLog(text) {
  return text
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const space = line.indexOf(" ");
      return { sha: space < 0 ? line : line.slice(0, space), subject: space < 0 ? "" : line.slice(space + 1) };
    });
}

export function parsePorcelain(text) {
  const dirty = [];
  const untracked = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const status = line.slice(0, 2);
    let path = line.slice(3);
    if (path.startsWith('"') && path.endsWith('"')) {
      try {
        path = JSON.parse(path);
      } catch {
        path = path.slice(1, -1);
      }
    }
    const renamed = path.split(" -> ").pop();
    if (status === "??") untracked.push(renamed);
    else dirty.push({ status: status.trim(), path: renamed });
  }
  return { dirty, untracked };
}

export function isImage(path) {
  return Object.hasOwn(IMAGE_TYPE, extname(path).toLowerCase());
}

function isLoopMeta(path) {
  return path === ".loop" || path.startsWith(".loop/");
}

function validBranch(branch) {
  return /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(branch) && !branch.includes("..") && !branch.includes("//") && !branch.includes("@") && !branch.endsWith("/") && !branch.endsWith(".");
}

async function repoRoot(cwd) {
  return (await git(cwd, ["rev-parse", "--show-toplevel"])).trim();
}

async function ensureExcluded(root) {
  const file = resolve(root, (await git(root, ["rev-parse", "--git-path", "info/exclude"])).trim());
  const current = existsSync(file) ? readFileSync(file, "utf8") : "";
  if (current.split("\n").includes(".loop/")) return;
  mkdirSync(resolve(file, ".."), { recursive: true });
  appendFileSync(file, `${current.endsWith("\n") || current.length === 0 ? "" : "\n"}.loop/\n`);
}

function readConfig(root) {
  const file = resolve(root, ".loop/config.json");
  let tracked = false;
  try {
    execFileSync("git", ["ls-files", "--error-unmatch", ".loop/config.json"], { cwd: root, stdio: "ignore" });
    tracked = true;
  } catch {
    tracked = false;
  }
  if (!existsSync(file)) {
    return { configured: false, tracked, error: "仓库里还没有 .loop/config.json。在项目接入页创建 API 密钥后，把 url 和 key 写进这个文件，不要提交它。" };
  }
  let json;
  try {
    json = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return { configured: false, tracked, error: ".loop/config.json 不是合法 JSON" };
  }
  let url;
  try {
    url = new URL(String(json.url ?? ""));
  } catch {
    return { configured: false, tracked, error: ".loop/config.json 里的 url 不对" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { configured: false, tracked, error: "url 只能是 http 或 https" };
  if (url.username || url.password) return { configured: false, tracked, error: "url 里不能带账号密码" };
  const key = String(json.key ?? "").trim();
  if (!/^lp_[0-9a-f]{48}$/.test(key)) return { configured: false, tracked, error: "key 不是项目 API 密钥（lp_ 开头）" };
  return { configured: true, tracked, url: url.toString().replace(/\/$/, ""), key, error: null };
}

async function defaultBase(root) {
  try {
    return (await git(root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])).trim();
  } catch {
    for (const ref of ["origin/main", "origin/master"]) {
      try {
        await git(root, ["rev-parse", "--verify", "--quiet", ref]);
        return ref;
      } catch {
        // 继续试下一个
      }
    }
    return null;
  }
}

export async function assess(cwd) {
  const root = await repoRoot(cwd);
  await ensureExcluded(root);
  const branch = (await git(root, ["branch", "--show-current"])).trim();
  const head = (await git(root, ["rev-parse", "HEAD"])).trim();
  const { dirty, untracked } = parsePorcelain(await git(root, ["status", "--porcelain=v1", "-uall"]));
  const codeDirty = dirty.filter((item) => !isLoopMeta(item.path));
  const images = untracked.filter((path) => isImage(path) && !isLoopMeta(path));
  const untrackedCode = untracked.filter((path) => !isImage(path) && !isLoopMeta(path));
  let upstream = null;
  let upstreamSha = null;
  try {
    upstream = (await git(root, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"])).trim();
    upstreamSha = (await git(root, ["rev-parse", "@{upstream}"])).trim();
  } catch {
    upstream = null;
    upstreamSha = null;
  }
  const baseRef = await defaultBase(root);
  const defaultBranch = baseRef ? baseRef.replace(/^origin\//, "") : "main";
  const unpushed = upstream ? parseLog(await git(root, ["log", "--format=%H %s", "@{upstream}..HEAD"])) : [];
  const ahead = baseRef ? parseLog(await git(root, ["log", "--format=%H %s", `${baseRef}..HEAD`])) : [];
  const config = readConfig(root);
  return {
    root,
    branch,
    head,
    defaultBranch,
    upstream,
    upstreamSha,
    pushed: !!(upstreamSha && upstreamSha === head),
    dirty: codeDirty,
    untrackedCode,
    images,
    unpushed,
    ahead,
    config: { configured: config.configured, tracked: config.tracked, error: config.error, url: config.url ?? null },
    configSecret: config,
  };
}

function localWorkError(message, snap) {
  const error = new Error(message);
  error.code = "LOCAL_WORK";
  error.snap = publicSnap(snap);
  return error;
}

function publicSnap(snap) {
  return {
    branch: snap.branch,
    head: snap.head,
    defaultBranch: snap.defaultBranch,
    pushed: snap.pushed,
    dirty: snap.dirty,
    untrackedCode: snap.untrackedCode,
    images: snap.images,
    unpushed: snap.unpushed,
    ahead: snap.ahead,
    config: snap.config,
  };
}

export async function prepare(cwd, opts) {
  let snap = await assess(cwd);
  if (!snap.branch) throw new Error("当前是分离 HEAD，先切到一个分支");
  const onDefault = snap.branch === snap.defaultBranch || snap.branch === "main" || snap.branch === "master";
  if (onDefault) {
    if (!opts.branch) throw new Error(`当前在 ${snap.branch}。交接要使用单独的分支，请提供 --branch`);
    if (!validBranch(opts.branch) || opts.branch === "main" || opts.branch === "master") throw new Error("分支名不合法");
    await git(snap.root, ["switch", "-c", opts.branch]);
    snap = await assess(snap.root);
  } else if (opts.branch && opts.branch !== snap.branch) {
    throw new Error(`已经在 ${snap.branch}，没有切换到 ${opts.branch}`);
  }
  const paths = opts.paths ?? [];
  if (paths.length) {
    for (const path of paths) {
      if (!path || isAbsolute(path) || path.split("/").includes("..") || isLoopMeta(path)) throw new Error(`拒绝提交 ${path || "(空路径)"}`);
    }
    await git(snap.root, ["add", "--", ...paths]);
    const staged = (await git(snap.root, ["diff", "--cached", "--name-only"])).trim();
    if (!staged) throw new Error("这些路径没有需要提交的改动");
    if (!opts.message?.trim()) throw new Error("缺少提交说明");
    try {
      await git(snap.root, ["commit", "-m", opts.message]);
    } catch (error) {
      if (/user\.(name|email)|ident/i.test(error.message)) throw new Error("Git 还没有用户名或邮箱，先在本机配置后再提交。");
      throw error;
    }
  } else if (snap.dirty.length || snap.untrackedCode.length) {
    throw new Error("有未提交的代码。把这次方案相关的文件通过 --path 交给 prepare，并写上 --message");
  }
  const branch = (await git(snap.root, ["branch", "--show-current"])).trim();
  const headSha = (await git(snap.root, ["rev-parse", "HEAD"])).trim();
  await git(snap.root, ["push", "-u", "origin", `HEAD:refs/heads/${branch}`]);
  const after = await assess(snap.root);
  return { ok: true, branch, headSha, dirty: after.dirty, untrackedCode: after.untrackedCode, images: after.images };
}

async function uploadImage(config, root, file, fetchImpl) {
  const abs = resolve(root, file);
  const rel = relative(root, abs);
  if (!rel || rel.startsWith("..") || isAbsolute(rel) || !isImage(rel)) throw new Error(`不是仓库里的图片：${file}`);
  const bytes = readFileSync(abs);
  if (!bytes.byteLength) throw new Error(`${rel} 是空文件`);
  if (bytes.byteLength > 5 * 1024 * 1024) throw new Error(`${rel} 超过 5MB`);
  const response = await fetchImpl(`${config.url}/api/v1/uploads`, {
    method: "POST",
    headers: { authorization: `Bearer ${config.key}`, "content-type": IMAGE_TYPE[extname(rel).toLowerCase()] },
    body: bytes,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `图片上传失败（${response.status}）`);
  return { name: basename(rel), url: data.url };
}

export async function createTask(cwd, opts, fetchImpl = globalThis.fetch) {
  const snap = await assess(cwd);
  if (snap.config.tracked) throw new Error(".loop/config.json 已经被 Git 跟踪。把密钥从仓库里拿掉，只留在本机。");
  if (!snap.configSecret.configured) throw new Error(snap.config.error || "还没有配置项目密钥");
  const unfinished = snap.dirty.length || snap.untrackedCode.length || snap.unpushed.length;
  if (opts.continue) {
    if (unfinished) throw localWorkError("还有未提交或未推送的代码。先 prepare，确认工作区干净并且已经推送，再创建任务。", snap);
    if (!snap.pushed) throw localWorkError("当前提交还没推到 origin。先运行 prepare。", snap);
    if (snap.branch === "main" || snap.branch === "master" || snap.branch === snap.defaultBranch) {
      throw new Error("不能从默认分支继续。prepare 时加上 --branch，把已有提交放到单独的分支。");
    }
  } else if (unfinished || snap.ahead.length) {
    if (opts.ignorePushed && !unfinished) {
      // 用户明确说过这些已推送的提交和这次方案无关。
    } else {
      throw localWorkError(
        unfinished
          ? "本地还有没提交或没推送的代码。属于这次方案就先 prepare，再 create --continue。不要直接建任务让 Loop 从头做。"
          : "当前分支比主分支超前。这些提交如果是这次方案的一部分，用 create --continue。如果用户明确说无关，才能用 --ignore-pushed。",
        snap,
      );
    }
  }
  const uploaded = [];
  for (const file of opts.images ?? []) uploaded.push(await uploadImage(snap.configSecret, snap.root, file, fetchImpl));
  let body = opts.body ?? "";
  if (uploaded.length) body += `\n\n## 图片\n${uploaded.map((image) => `![${image.name}](${image.url})`).join("\n")}\n`;
  const continuation = opts.continue ? { branch: snap.branch, headSha: snap.head } : undefined;
  if (continuation) {
    body += `\n\n## 已有进度\n本地已经做了一部分，在分支 \`${continuation.branch}\` 的提交 \`${continuation.headSha}\`。从这次提交继续，不要把已经做完的部分重新实现一遍。\n`;
  }
  if (!opts.title?.trim()) throw new Error("缺少标题");
  if (body.length > 20000) throw new Error("任务说明超过 20000 字");
  const idempotencyKey = opts.idempotencyKey ?? `skill:${createHash("sha256").update(JSON.stringify({
    title: opts.title.trim(),
    body: opts.body ?? "",
    head: continuation?.headSha ?? null,
    images: (opts.images ?? []).map((file) => relative(snap.root, resolve(snap.root, file))),
  })).digest("hex").slice(0, 40)}`;
  const payload = {
    title: opts.title.trim(),
    body,
    priority: opts.priority ?? "normal",
    planReview: opts.planReview === true,
    releaseReview: opts.releaseReview !== false,
    externalRef: { via: "skill" },
    idempotencyKey,
    ...(opts.agent ? { agent: opts.agent } : {}),
    ...(continuation ? { continuation } : {}),
  };
  const response = await fetchImpl(`${snap.configSecret.url}/api/v1/tasks`, {
    method: "POST",
    headers: { authorization: `Bearer ${snap.configSecret.key}`, "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `创建任务失败（${response.status}）`);
  return data;
}

export function skillConfigPath(home = homedir()) {
  return resolve(home, ".config/loop/skill.json");
}

export function readSkillAccount(home = homedir()) {
  const file = skillConfigPath(home);
  if (!existsSync(file)) return { configured: false, error: "还没有登录 Loop。先运行 login，把账号凭证留在本机。" };
  let json;
  try {
    json = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return { configured: false, error: "~/.config/loop/skill.json 不是合法 JSON" };
  }
  let url;
  try {
    url = new URL(String(json.url ?? ""));
  } catch {
    return { configured: false, error: "skill 配置里的 url 不对" };
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) {
    return { configured: false, error: "skill 配置里的 url 不合法" };
  }
  const token = String(json.token ?? "").trim();
  if (!/^lu_[0-9a-f]{48}$/.test(token)) return { configured: false, error: "skill 配置里的 token 不对，请重新 login" };
  return { configured: true, url: url.origin, token };
}

function writeSkillAccount(account, home = homedir()) {
  const file = skillConfigPath(home);
  mkdirSync(resolve(file, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify({ url: account.url, token: account.token })}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
}

async function skillApi(account, path, options, fetchImpl) {
  const response = await fetchImpl(`${account.url}${path}`, {
    method: options.method ?? "GET",
    headers: { authorization: `Bearer ${account.token}`, "content-type": "application/json" },
    ...(options.body == null ? {} : { body: options.body }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `请求失败（${response.status}）`);
  return data;
}

export async function loginSkill(opts, fetchImpl = globalThis.fetch, home = homedir()) {
  let url;
  try {
    url = new URL(String(opts.url ?? ""));
  } catch {
    throw new Error("需要 --url，例如 http://127.0.0.1:5192");
  }
  if (!opts.email || !opts.password) throw new Error("需要 --email，以及 --password 或环境变量 LOOP_SKILL_PASSWORD");
  const response = await fetchImpl(`${url.origin}/api/skill/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: opts.email, password: opts.password }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.token) throw new Error(data.error || `登录失败（${response.status}）`);
  writeSkillAccount({ url: url.origin, token: data.token }, home);
  return { ok: true, email: data.email, url: url.origin };
}

export function githubRepoFromRemote(remote) {
  const text = String(remote ?? "").trim().replace(/\.git$/, "");
  const ssh = text.match(/^git@github\.com:([^/\s]+)\/([^/\s]+)$/);
  if (ssh) return `${ssh[1]}/${ssh[2]}`;
  try {
    const url = new URL(text);
    if (url.hostname !== "github.com") return null;
    const [owner, name] = url.pathname.split("/").filter(Boolean);
    return owner && name ? `${owner}/${name.replace(/\.git$/, "")}` : null;
  } catch {
    return null;
  }
}

function localConnection(file = resolve(homedir(), ".loop-daemon/connection.json")) {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export async function installMachine(opts, deps = {}) {
  const home = deps.home ?? homedir();
  const account = readSkillAccount(home);
  if (!account.configured) throw new Error(account.error);
  const readConnection = deps.readConnection ?? (() => localConnection());
  const existing = readConnection();
  if (existing?.gateway && existing.machineId) {
    const gateway = new URL(existing.gateway).origin;
    if (gateway === account.url) return { ok: true, already: true, machineId: existing.machineId, gateway };
    throw new Error(`这台电脑已经连着 ${gateway}。先断开原来的连接，再安装到 ${account.url}`);
  }
  const pairing = await skillApi(account, "/api/machines/pairings", { method: "POST", body: JSON.stringify({ name: opts.name || hostname() }) }, deps.fetchImpl ?? globalThis.fetch);
  const command = ["connect", "--gateway", account.url, "--code", pairing.code];
  const spawned = (deps.spawn ?? spawnSync)(deps.loopdBin ?? "loopd", command, { encoding: "utf8", timeout: 30_000 });
  if (spawned.error) {
    return { ok: false, pending: true, command: `loopd ${command.join(" ")}`, error: "没有找到 loopd。先安装守护进程，再执行 command。" };
  }
  if (spawned.status !== 0) throw new Error((spawned.stderr || spawned.stdout || "连接机器失败").toString().trim());
  return { ok: true, already: false, machineId: readConnection()?.machineId ?? pairing.machineId ?? null, gateway: account.url };
}

export async function listMachines(deps = {}) {
  const account = readSkillAccount(deps.home ?? homedir());
  if (!account.configured) throw new Error(account.error);
  const data = await skillApi(account, "/api/machines", { method: "GET" }, deps.fetchImpl ?? globalThis.fetch);
  return {
    ok: true,
    machines: (data.machines ?? []).map((machine) => ({
      id: machine.id,
      name: machine.name,
      online: machine.online,
      agents: (machine.agents ?? []).filter((agent) => agent.installed && agent.acp).map((agent) => ({
        kind: agent.kind,
        model: agent.defaultModel ?? null,
        effort: agent.defaultEffort ?? null,
      })),
    })),
  };
}

export async function configureMachine(opts, deps = {}) {
  const account = readSkillAccount(deps.home ?? homedir());
  if (!account.configured) throw new Error(account.error);
  if (!opts.machine || !opts.agent) throw new Error("需要 --machine 和 --agent");
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  if (opts.model != null || opts.effort != null) {
    await skillApi(account, `/api/machines/${encodeURIComponent(opts.machine)}/agents/${encodeURIComponent(opts.agent)}`, {
      method: "PATCH",
      body: JSON.stringify({ model: opts.model ?? null, effort: opts.effort ?? null }),
    }, fetchImpl);
  }
  if (opts.project) {
    const listed = await skillApi(account, "/api/projects", { method: "GET" }, fetchImpl);
    const project = (listed.projects ?? []).find((item) => item.id === opts.project);
    if (!project) throw new Error("没有这个项目");
    const bindings = (project.bindings ?? []).map((binding) => binding.machineId === opts.machine
      ? { ...binding, agent: opts.agent, model: opts.model ?? binding.model ?? null, effort: opts.effort ?? binding.effort ?? null }
      : binding);
    if (!bindings.some((binding) => binding.machineId === opts.machine)) throw new Error("这个项目没有绑定这台机器");
    await skillApi(account, `/api/projects/${encodeURIComponent(opts.project)}`, { method: "PATCH", body: JSON.stringify({ bindings }) }, fetchImpl);
  }
  return { ok: true, machine: opts.machine, agent: opts.agent, model: opts.model ?? null, effort: opts.effort ?? null };
}

export async function createSkillProject(cwd, opts, deps = {}) {
  const home = deps.home ?? homedir();
  const account = readSkillAccount(home);
  if (!account.configured) throw new Error(account.error);
  if (!opts.name?.trim()) throw new Error("需要 --name");
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  let repo = opts.repo?.trim();
  if (!repo) {
    repo = githubRepoFromRemote((await git(cwd, ["remote", "get-url", "origin"])).trim());
    if (!repo) throw new Error("origin 不是 GitHub 仓库。用 --repo owner/name 指定");
  }
  const machines = await listMachines({ home, fetchImpl });
  const machine = machines.machines.find((item) => item.id === opts.machine) ?? (!opts.machine ? machines.machines[0] : null);
  if (!machine) throw new Error(opts.machine ? "没有这台机器" : "还没有机器。先运行 machine install");
  const agent = opts.agent ?? machine.agents[0]?.kind;
  if (!agent) throw new Error("这台机器上没有可用的智能体。先装好 claude、codex、pi 或 opencode，再设置。");
  const localId = (deps.readConnection ?? localConnection)()?.machineId ?? null;
  const created = await skillApi(account, "/api/projects", {
    method: "POST",
    body: JSON.stringify({
      name: opts.name.trim(),
      githubRepo: repo,
      ...(opts.main ? { mainRef: opts.main } : {}),
      bindings: [{ machineId: machine.id, agent, localPath: machine.id === localId ? cwd : null, model: opts.model ?? null, effort: opts.effort ?? null }],
    }),
  }, fetchImpl);
  const project = created.project;
  const key = await skillApi(account, `/api/projects/${project.id}/api-keys`, { method: "POST", body: JSON.stringify({ name: "skill" }) }, fetchImpl);
  const root = await repoRoot(cwd);
  await ensureExcluded(root);
  mkdirSync(resolve(root, ".loop"), { recursive: true });
  writeFileSync(resolve(root, ".loop/config.json"), `${JSON.stringify({ url: account.url, key: key.secret }, null, 2)}\n`, { mode: 0o600 });
  return { ok: true, projectId: project.id, name: project.name, githubRepo: repo, machineId: machine.id, agent, config: ".loop/config.json" };
}

function arg(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

function multi(args, name) {
  const values = [];
  for (let i = 0; i < args.length; i += 1) if (args[i] === name) values.push(args[i + 1]);
  return values.filter((value) => value != null);
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const cwd = process.cwd();
  if (command === "inspect") {
    const snap = await assess(cwd);
    process.stdout.write(`${JSON.stringify(publicSnap(snap), null, 2)}\n`);
    return;
  }
  if (command === "prepare") {
    const result = await prepare(cwd, { message: arg(args, "--message") ?? "", paths: multi(args, "--path"), branch: arg(args, "--branch") });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if (command === "upload") {
    const snap = await assess(cwd);
    if (!snap.configSecret.configured || snap.config.tracked) throw new Error(snap.config.error || "密钥配置不可用");
    const file = arg(args, "--file");
    if (!file) throw new Error("缺少 --file");
    const uploaded = await uploadImage(snap.configSecret, snap.root, file, globalThis.fetch);
    process.stdout.write(`${JSON.stringify(uploaded, null, 2)}\n`);
    return;
  }
  if (command === "create") {
    const bodyFile = arg(args, "--body-file");
    const body = bodyFile ? readFileSync(resolve(cwd, bodyFile), "utf8") : arg(args, "--body") ?? "";
    const result = await createTask(cwd, {
      title: arg(args, "--title") ?? "",
      body,
      images: multi(args, "--image"),
      continue: args.includes("--continue"),
      ignorePushed: args.includes("--ignore-pushed"),
      priority: arg(args, "--priority") ?? undefined,
      planReview: args.includes("--plan-review"),
      releaseReview: arg(args, "--release-review") === "false" ? false : undefined,
      agent: arg(args, "--agent") ?? undefined,
      idempotencyKey: arg(args, "--idempotency-key") ?? undefined,
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (result.task?.continuationReady === false) {
      process.stderr.write("任务已创建，但这台机器上的 loopd 还不能从已有提交继续。先升级守护进程，否则任务会一直等着。\n");
    }
    return;
  }
  if (command === "login") {
    const result = await loginSkill({
      url: arg(args, "--url"),
      email: arg(args, "--email"),
      password: arg(args, "--password") ?? process.env.LOOP_SKILL_PASSWORD,
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if (command === "machines") {
    process.stdout.write(`${JSON.stringify(await listMachines(), null, 2)}\n`);
    return;
  }
  if (command === "machine" && args[0] === "install") {
    process.stdout.write(`${JSON.stringify(await installMachine({ name: arg(args, "--name") }), null, 2)}\n`);
    return;
  }
  if (command === "machine" && args[0] === "config") {
    process.stdout.write(`${JSON.stringify(await configureMachine({
      machine: arg(args, "--machine"),
      agent: arg(args, "--agent"),
      model: arg(args, "--model"),
      effort: arg(args, "--effort"),
      project: arg(args, "--project"),
    }), null, 2)}\n`);
    return;
  }
  if (command === "project" && args[0] === "create") {
    process.stdout.write(`${JSON.stringify(await createSkillProject(cwd, {
      name: arg(args, "--name"),
      repo: arg(args, "--repo"),
      machine: arg(args, "--machine"),
      agent: arg(args, "--agent"),
      model: arg(args, "--model"),
      effort: arg(args, "--effort"),
      main: arg(args, "--main"),
    }), null, 2)}\n`);
    return;
  }
  throw new Error("用法：login | machines | machine install | machine config | project create | inspect | prepare | upload | create");
}

// 路径里有符号链接时（如 macOS 的 /tmp、/var）argv[1] 和模块真实路径不同，两边都取真实路径再比。
function isMain() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}
const calledDirectly = isMain();
if (calledDirectly) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    if (error.code === "LOCAL_WORK") process.stdout.write(`${JSON.stringify(error.snap, null, 2)}\n`);
    process.exit(error.code === "LOCAL_WORK" ? 3 : 1);
  });
}
