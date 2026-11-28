import type { DeliverySettings } from "@loop/core";
import type { Db } from "./pg.ts";
import { agentUsable, type MachineItem, type ProjectItem } from "./types.ts";

export interface SetupResultItem {
  id: string;
  ok: boolean;
  detail: string;
}

export interface SetupRecord {
  requestedAt: number;
  checkedAt: number | null;
  items: SetupResultItem[];
}

export interface SetupItem {
  id: string;
  label: string;
  ok: boolean;
  pending?: boolean;
  detail: string;
}

export interface SetupJob {
  projectId: string;
  githubRepo: string;
  mainRef: string;
  previewWorkflow: string;
  productionWorkflow: string;
}

type Checks = Record<string, SetupRecord>;

export function parseSetupChecks(value: unknown): Checks {
  const raw = typeof value === "string" ? JSON.parse(value) as unknown : value;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return raw as Checks;
}

function environmentReady(environment: DeliverySettings["preview"] | undefined): boolean {
  return !!environment && [environment.url, environment.username, environment.password, environment.workflow].every((item) => item.trim().length > 0);
}

/** 把项目配置和机器回报合成一份给页面看的清单。 */
export function projectSetup(project: ProjectItem, machines: MachineItem[]): { ready: boolean; pending: boolean; items: SetupItem[] } {
  const repoOk = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(project.github_repo ?? "");
  const bindings = project.bindings ?? [];
  const items: SetupItem[] = [
    { id: "repo", label: "仓库", ok: repoOk, detail: repoOk ? project.github_repo! : "仓库要写成 owner/name" },
    { id: "machines", label: "执行机器", ok: bindings.length > 0, detail: bindings.length > 0 ? `绑定了 ${bindings.length} 台机器` : "还没有绑定机器" },
  ];
  if (bindings.length === 0) {
    items.push({ id: "agents", label: "智能体", ok: false, detail: "还没有绑定机器" });
  } else {
    const missing = bindings.filter((binding) => {
      const machine = machines.find((item) => item.id === binding.machineId);
      return !machine?.agents.some((agent) => agent.kind === binding.agent && agentUsable(agent));
    });
    items.push({
      id: "agents",
      label: "智能体",
      ok: missing.length === 0,
      detail: missing.length === 0 ? "绑定的智能体都能用" : "有绑定机器上的智能体不可用",
    });
  }
  const previewReady = environmentReady(project.delivery_settings?.preview);
  const productionReady = environmentReady(project.delivery_settings?.production);
  items.push(
    { id: "preview-env", label: "预览环境", ok: previewReady, detail: previewReady ? "地址、测试账号和 workflow 已填写" : "还没填完整" },
    { id: "production-env", label: "生产环境", ok: productionReady, detail: productionReady ? "地址、测试账号和 workflow 已填写" : "还没填完整" },
  );
  const checks = parseSetupChecks(project.setup_checks);
  const several = bindings.length > 1;
  for (const binding of bindings) {
    const machine = machines.find((item) => item.id === binding.machineId);
    const name = machine?.name || binding.machineId;
    const prefix = several ? `${name}：` : "";
    const record = checks[binding.machineId];
    const pending = !record || record.checkedAt == null || record.checkedAt < record.requestedAt;
    const remote = (id: string, label: string, blocked: string | null): SetupItem => {
      const found = record?.items.find((item) => item.id === id);
      if (blocked) return { id: `${binding.machineId}:${id}`, label: `${prefix}${label}`, ok: false, detail: blocked };
      if (pending || !found) {
        return { id: `${binding.machineId}:${id}`, label: `${prefix}${label}`, ok: false, pending: true, detail: machine?.online === false ? "机器不在线，上线后会自动检查" : "正在检查" };
      }
      return { id: `${binding.machineId}:${id}`, label: `${prefix}${label}`, ok: found.ok, detail: found.detail };
    };
    items.push(
      remote("access", "仓库访问", repoOk ? null : "先填写仓库"),
      remote("publish", "合并权限", repoOk ? null : "先填写仓库"),
      remote("dev", "dev 分支", repoOk ? null : "先填写仓库"),
      remote("preview", "预览流水线", previewReady ? null : "先填预览 workflow"),
      remote("production", "生产流水线", productionReady ? null : "先填生产 workflow"),
    );
  }
  return { ready: items.every((item) => item.ok), pending: items.some((item) => item.pending), items };
}

export async function requestSetupChecks(db: Db, projectId: string, machineIds: string[]): Promise<void> {
  if (machineIds.length === 0) return;
  const row = await db.prepare(`SELECT setup_checks FROM projects WHERE id=?`).bind(projectId).first<{ setup_checks: unknown }>();
  const checks = parseSetupChecks(row?.setup_checks);
  const requestedAt = Date.now();
  for (const machineId of machineIds) {
    const previous = checks[machineId];
    checks[machineId] = { requestedAt, checkedAt: null, items: previous?.items ?? [] };
  }
  await db.prepare(`UPDATE projects SET setup_checks=?::jsonb WHERE id=?`).bind(JSON.stringify(checks), projectId).run();
}

export async function saveSetupReport(db: Db, projectId: string, machineId: string, items: SetupResultItem[]): Promise<boolean> {
  const bound = await db.prepare(`SELECT 1 AS ok FROM project_machines WHERE project_id=? AND machine_id=?`).bind(projectId, machineId).first<{ ok: number }>();
  if (!bound) return false;
  const row = await db.prepare(`SELECT setup_checks FROM projects WHERE id=?`).bind(projectId).first<{ setup_checks: unknown }>();
  const checks = parseSetupChecks(row?.setup_checks);
  const previous = checks[machineId];
  checks[machineId] = { requestedAt: previous?.requestedAt ?? Date.now(), checkedAt: Date.now(), items };
  await db.prepare(`UPDATE projects SET setup_checks=?::jsonb WHERE id=?`).bind(JSON.stringify(checks), projectId).run();
  return true;
}

export async function pendingSetupChecks(db: Db, machineId: string): Promise<SetupJob[]> {
  const rows = await db.prepare(
    `SELECT p.id, p.github_repo, p.main_ref, p.delivery_settings, p.setup_checks
     FROM projects p JOIN project_machines b ON b.project_id=p.id AND b.machine_id=?
     WHERE p.archived_at IS NULL AND p.github_repo IS NOT NULL`,
  ).bind(machineId).all<{ id: string; github_repo: string; main_ref: string; delivery_settings: DeliverySettings | null; setup_checks: unknown }>();
  const jobs: SetupJob[] = [];
  for (const row of rows.results) {
    const record = parseSetupChecks(row.setup_checks)[machineId];
    if (!record || (record.checkedAt != null && record.checkedAt >= record.requestedAt)) continue;
    jobs.push({
      projectId: row.id,
      githubRepo: row.github_repo,
      mainRef: row.main_ref || "main",
      previewWorkflow: row.delivery_settings?.preview?.workflow ?? "",
      productionWorkflow: row.delivery_settings?.production?.workflow ?? "",
    });
  }
  return jobs.slice(0, 1);
}
