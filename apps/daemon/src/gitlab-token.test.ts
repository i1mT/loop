import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { tempDir } from "./testing/fixtures.ts";

const tokenFile = new URL("./connection/gitlab-token.ts", import.meta.url).href;

function localStart(dataDir: string, configurationPath: string, token?: string, legacyPid?: number) {
  const env: NodeJS.ProcessEnv = { ...process.env, LOOP_CONFIG_PATH: configurationPath };
  if (token === undefined) delete env.GITLAB_TOKEN;
  else env.GITLAB_TOKEN = token;
  return execFileSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "--eval", `
    import { loadGitLabToken } from ${JSON.stringify(tokenFile)};
    loadGitLabToken(${JSON.stringify(dataDir)}, ${legacyPid});
    process.stdout.write(process.env.GITLAB_TOKEN ?? "");
  `], { env, encoding: "utf8" });
}

test("新进程从原数据目录加载已保存的 GitLab Token，配置文件和环境可更新它", t => {
  const dir = tempDir("loop-gitlab-settings-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "loop.env");
  const tokenPath = join(dir, "gitlab-token");
  assert.equal(localStart(dir, config, "fixture-one"), "fixture-one");
  assert.equal(statSync(tokenPath).mode & 0o777, 0o600);
  assert.equal(localStart(dir, config), "fixture-one");
  writeFileSync(config, "export GITLAB_TOKEN='fixture-two'\n");
  assert.equal(localStart(dir, config), "fixture-two");
  assert.equal(readFileSync(tokenPath, "utf8"), "fixture-two");
  assert.equal(localStart(dir, config, "fixture-override"), "fixture-override");
});

test("首次手动升级从仍运行的旧进程接回 Token，旧进程退出后仍可读取", { skip: !["darwin", "linux"].includes(process.platform) }, async t => {
  const dir = tempDir("loop-gitlab-legacy-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "absent.env");
  const legacyEntry = join(dir, "cli.js");
  writeFileSync(legacyEntry, "process.send('ready'); setInterval(() => {}, 500);\n");
  const legacy = spawn(process.execPath, [legacyEntry, "serve"], {
    env: { ...process.env, GITLAB_TOKEN: "fixture-legacy" },
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  try {
    const [message] = await once(legacy, "message");
    assert.equal(message, "ready");
    assert.equal(localStart(dir, config, undefined, legacy.pid), "fixture-legacy");
  } finally {
    const exited = once(legacy, "exit");
    legacy.kill();
    await exited;
  }
  assert.equal(localStart(dir, config), "fixture-legacy");
});
