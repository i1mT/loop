/** 用户把本地已经做的提交交给任务，执行从这次提交继续，而不是从主分支重做。 */
export interface SeedRef {
  branch: string;
  headSha: string;
}

export function isSeedBranch(branch: string): boolean {
  return (
    /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(branch) &&
    !branch.includes("..") &&
    !branch.includes("//") &&
    !branch.includes("@") &&
    !branch.endsWith("/") &&
    !branch.endsWith(".")
  );
}

/** 不合法时抛错；没传 continuation 时返回 null。 */
export function parseSeed(input: unknown): SeedRef | null {
  if (input == null) return null;
  if (typeof input !== "object" || Array.isArray(input)) throw new Error("continuation 格式不对");
  const raw = input as { branch?: unknown; headSha?: unknown };
  const branch = typeof raw.branch === "string" ? raw.branch : "";
  const headSha = typeof raw.headSha === "string" ? raw.headSha.toLowerCase() : "";
  if (!isSeedBranch(branch) || branch === "main" || branch === "master") {
    throw new Error("continuation.branch 必须是 main、master 以外的分支名");
  }
  if (!/^[0-9a-f]{40}$/.test(headSha)) throw new Error("continuation.headSha 必须是 40 位提交哈希");
  return { branch, headSha };
}

export function seedInstruction(seed: SeedRef): string {
  return `\n\n## 已有实现\n用户已经在本地做了一部分，并推送到分支 \`${seed.branch}\` 的提交 \`${seed.headSha}\`。当前工作树从这次提交开始，这些改动已经在历史上。从这里继续做完还没做的部分，不要推翻重写，也不要另起一套实现。`;
}
