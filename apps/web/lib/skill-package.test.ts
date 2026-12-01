import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildSkillZip } from "./skill-package.ts";

const root = new URL("../../../skills/loop/", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");

function hasUnzip() {
  try { execFileSync("unzip", ["-v"], { stdio: "ignore" }); return true; } catch { return false; }
}

test("系统 unzip 能解开 skill 包，内容与仓库里的文件逐字一致，脚本可执行", { skip: !hasUnzip() && "没有 unzip" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "skill-zip-"));
  try {
    const file = join(dir, "loop-skill.zip");
    writeFileSync(file, buildSkillZip(read("SKILL.md"), read("scripts/loop.mjs")));
    execFileSync("unzip", ["-tq", file], { stdio: "pipe" }); // 校验每个文件的 CRC
    execFileSync("unzip", ["-q", file, "-d", join(dir, "out")], { stdio: "pipe" });
    assert.equal(readFileSync(join(dir, "out/loop/SKILL.md"), "utf8"), read("SKILL.md"));
    assert.equal(readFileSync(join(dir, "out/loop/scripts/loop.mjs"), "utf8"), read("scripts/loop.mjs"));
    assert.equal(statSync(join(dir, "out/loop/scripts/loop.mjs")).mode & 0o111, 0o111, "脚本要有可执行权限");
    assert.equal(statSync(join(dir, "out/loop/SKILL.md")).mode & 0o111, 0, "文档不需要可执行权限");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("解压后的脚本能直接运行（至少能报出用法）", { skip: !hasUnzip() && "没有 unzip" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "skill-zip-run-"));
  try {
    const file = join(dir, "loop-skill.zip");
    writeFileSync(file, buildSkillZip(read("SKILL.md"), read("scripts/loop.mjs")));
    execFileSync("unzip", ["-q", file, "-d", dir], { stdio: "pipe" });
    let output = "";
    try {
      execFileSync(process.execPath, [join(dir, "loop/scripts/loop.mjs")], { stdio: "pipe" });
    } catch (error) {
      output = String((error as { stderr?: Buffer }).stderr ?? "");
    }
    assert.match(output, /用法：login/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
