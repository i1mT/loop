import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { parseEnv } from "node:util";

function readOptional(path: string) {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

function configuredToken() {
  const file = process.env.LOOP_CONFIG_PATH ?? join(homedir(), ".config", "loop", "loop.env");
  const content = readOptional(file);
  return content === undefined ? undefined : parseEnv(content).GITLAB_TOKEN;
}

function tokenFromLegacyProcess(pid: number) {
  try {
    if (process.platform === "linux") {
      const args = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
      if (!args.some((arg, i) => /(?:^|\/)cli\.[jt]s$/.test(arg) && args[i + 1] === "serve")) return;
      return readFileSync(`/proc/${pid}/environ`, "utf8").split("\0")
        .find(entry => entry.startsWith("GITLAB_TOKEN="))?.slice("GITLAB_TOKEN=".length);
    }
    if (process.platform === "darwin") {
      const args = execFileSync("ps", ["-ww", "-p", String(pid), "-o", "command="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      const command = args.trim();
      if (!/\bcli\.[jt]s serve$/.test(command)) return;
      const listing = execFileSync("ps", ["eww", "-p", String(pid), "-o", "command="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      const env = listing.trimStart().slice(command.length);
      if (!listing.trimStart().startsWith(command + " ")) return;
      return /(?:^|\s)GITLAB_TOKEN=(\S*)(?:\s|$)/.exec(env)?.[1];
    }
  } catch {
    // 进程可能已退出，或系统不允许读取旧进程的环境。
  }
}

/** 在启动或停旧版前保存运行所需的凭证，启动器升级时继续读同一数据目录。 */
export function loadGitLabToken(dataDir: string, legacyPid?: number) {
  const target = join(dataDir, "gitlab-token");
  const saved = readOptional(target);
  const token = process.env.GITLAB_TOKEN ?? configuredToken() ?? saved
    ?? (legacyPid ? tokenFromLegacyProcess(legacyPid) : undefined);
  if (token === undefined) return;
  if (token !== saved) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const tmp = target + "." + randomUUID() + ".tmp";
    try {
      writeFileSync(tmp, token, { mode: 0o600, flag: "wx" });
      renameSync(tmp, target);
    } finally {
      rmSync(tmp, { force: true });
    }
  }
  process.env.GITLAB_TOKEN = token;
}
