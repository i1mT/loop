// 项目保存后，由执行机器上的 gh 核对仓库、合并权限、dev 分支和两条部署流水线。
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

export interface SetupJob {
  projectId: string;
  githubRepo: string;
  mainRef: string;
  previewWorkflow: string;
  productionWorkflow: string;
}

export interface SetupResultItem {
  id: string;
  ok: boolean;
  detail: string;
}

function branchMatches(pattern: string, branch: string): boolean {
  const body = pattern.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*");
  return new RegExp(`^${body}$`).test(branch);
}

/** 判断 workflow 文件会不会在指定分支的 push 上运行。 */
export function workflowPushMatches(source: string, branch: string): { ok: boolean; detail: string } {
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  let inOn = false;
  let sawPush = false;
  let inPush = false;
  let pushIndent = 0;
  let list: "branches" | "ignore" | null = null;
  let listIndent = 0;
  const branches: string[] = [];
  const ignored: string[] = [];
  const add = (bucket: string[], raw: string) => {
    for (const part of raw.split(",")) {
      const value = part.trim().replace(/^\[|\]$/g, "").replace(/^['"]|['"]$/g, "");
      if (value) bucket.push(value);
    }
  };
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = line.match(/^ */)?.[0].length ?? 0;
    if (/^on:/.test(trimmed)) {
      inOn = true;
      inPush = false;
      list = null;
      const inline = trimmed.slice(3).trim();
      if (inline === "push") sawPush = true;
      if (/^\[.*\]$/.test(inline)) {
        sawPush = inline.includes("push");
        if (!sawPush) return { ok: false, detail: "这个 workflow 不会在 push 时运行" };
      }
      continue;
    }
    if (!inOn) continue;
    if (indent === 0) break;
    if (!inPush && /^push\s*:/.test(trimmed)) {
      sawPush = true;
      inPush = true;
      pushIndent = indent;
      list = null;
      continue;
    }
    if (inPush && indent <= pushIndent && !trimmed.startsWith("-")) {
      inPush = false;
      list = null;
    }
    if (inPush && /^(branches-ignore|branches)\s*:/.test(trimmed)) {
      list = trimmed.startsWith("branches-ignore") ? "ignore" : "branches";
      listIndent = indent;
      const inline = trimmed.replace(/^(branches-ignore|branches)\s*:/, "").trim();
      if (inline) add(list === "branches" ? branches : ignored, inline);
      continue;
    }
    if (list && indent <= listIndent && !trimmed.startsWith("-")) list = null;
    if (list && trimmed.startsWith("-")) add(list === "branches" ? branches : ignored, trimmed.slice(1));
  }
  if (!sawPush) return { ok: false, detail: "这个 workflow 不会在 push 时运行" };
  if (ignored.some((pattern) => branchMatches(pattern, branch))) return { ok: false, detail: `push 排除了 ${branch}` };
  if (branches.length > 0 && !branches.some((pattern) => branchMatches(pattern, branch))) return { ok: false, detail: `push 的分支里没有 ${branch}` };
  return { ok: true, detail: `会在 ${branch} 的 push 上运行` };
}

async function gh(args: string[]): Promise<{ ok: boolean; out: string; err: string }> {
  try {
    const { stdout, stderr } = await exec("gh", args, { timeout: 20_000 });
    return { ok: true, out: stdout, err: stderr };
  } catch (error) {
    const failed = error as { stdout?: string; stderr?: string; message: string };
    return { ok: false, out: failed.stdout ?? "", err: (failed.stderr || failed.message).trim() };
  }
}

async function workflowOnBranch(repo: string, workflow: string, branch: string, label: string): Promise<SetupResultItem> {
  const id = label === "预览" ? "preview" : "production";
  if (!workflow) return { id, ok: false, detail: `还没填写${label} workflow` };
  const meta = await gh(["api", `repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}`]);
  if (!meta.ok) return { id, ok: false, detail: `仓库里没有 workflow ${workflow}` };
  let path = "";
  try { path = String((JSON.parse(meta.out) as { path?: string }).path ?? ""); } catch { path = ""; }
  if (!path) return { id, ok: false, detail: `没有读到 workflow ${workflow} 的文件路径` };
  const file = await gh(["api", "-H", "Accept: application/vnd.github.raw", `repos/${repo}/contents/${path}?ref=${encodeURIComponent(branch)}`]);
  if (!file.ok) return { id, ok: false, detail: `${branch} 分支上没有 ${path}` };
  const matched = workflowPushMatches(file.out, branch);
  return { id, ok: matched.ok, detail: matched.ok ? `${workflow} ${matched.detail}` : `${workflow}：${matched.detail}` };
}

export async function checkProjectSetup(job: SetupJob): Promise<SetupResultItem[]> {
  const repo = await gh(["api", `repos/${job.githubRepo}`]);
  if (!repo.ok) {
    const missing = repo.err.includes("Not Found") || repo.err.includes("404");
    const detail = missing ? "仓库不存在，或当前 gh 账号看不到它" : "gh 没有读到仓库";
    return [
      { id: "access", ok: false, detail },
      { id: "publish", ok: false, detail: "还没访问到仓库" },
      { id: "dev", ok: false, detail: "还没访问到仓库" },
      { id: "preview", ok: false, detail: "还没访问到仓库" },
      { id: "production", ok: false, detail: "还没访问到仓库" },
    ];
  }
  const info = JSON.parse(repo.out) as {
    permissions?: { admin?: boolean; maintain?: boolean; push?: boolean };
    allow_squash_merge?: boolean;
    allow_merge_commit?: boolean;
  };
  const canWrite = info.permissions?.admin === true || info.permissions?.maintain === true || info.permissions?.push === true;
  const squash = info.allow_squash_merge === true;
  const merge = info.allow_merge_commit === true;
  const publishProblems = [
    canWrite ? "" : "当前 gh 账号不能推送",
    squash ? "" : "仓库没有打开 squash 合并，合入 dev 会失败",
    merge ? "" : "仓库没有打开 merge 合并，合入 main 会失败",
  ].filter(Boolean);
  const dev = await gh(["api", `repos/${job.githubRepo}/branches/dev`]);
  const main = job.mainRef || "main";
  return [
    { id: "access", ok: true, detail: "当前 gh 账号可以访问这个仓库" },
    { id: "publish", ok: publishProblems.length === 0, detail: publishProblems.join("；") || "可以推送，并且允许 squash 和 merge" },
    { id: "dev", ok: dev.ok, detail: dev.ok ? "已有 dev 分支" : "没有 dev 分支" },
    await workflowOnBranch(job.githubRepo, job.previewWorkflow, "dev", "预览"),
    await workflowOnBranch(job.githubRepo, job.productionWorkflow, main, "生产"),
  ];
}
