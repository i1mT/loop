import { buildZip } from "./zip.ts";

/** 包内顶层目录名，和 install.sh 的默认安装位置 ~/.agents/skills/loop 一致，解压到 skills 目录即可使用。 */
export const SKILL_DIR = "loop";

/** 把 skill 的两个文件打成 zip。内容由调用方传入，随当次部署的构建产物走，不会和脚本脱节。 */
export function buildSkillZip(skill: string, script: string): Uint8Array<ArrayBuffer> {
  const encoder = new TextEncoder();
  return buildZip([
    { path: `${SKILL_DIR}/SKILL.md`, data: encoder.encode(skill) },
    { path: `${SKILL_DIR}/scripts/loop.mjs`, data: encoder.encode(script), mode: 0o755 },
  ]);
}
