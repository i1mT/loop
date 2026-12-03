// loopd serve：常驻守护进程。
// - 工作：领取任务 → 在本地跑智能体 → 回传事件与当前提交 → 取回人的回复与回答
// - 发布：领取已批准的任务 → 同步主分支 → 确认仍是审核过的提交 → 以 SHA 执行发布命令 → 回传结果
// 网关只通过 HTTP 交互（docs/contracts/daemon-protocol.md）；令牌只从环境变量读取，不写入仓库。
import { advanceDelivery, type DeliveryStep } from "./delivery.ts";
import { clearProgress, progressDirectory, progressInstruction } from "./delivery-tools/progress.ts";
import { readProgress, type ProgressReport } from "./delivery-tools/result.ts";
import { runReportedStage } from "./delivery-tools/run-stage.ts";
import { DAEMON_CAPABILITIES, compareDaemonVersions, isDeliveryStage, seedInstruction, type DeliverySettings, type DeliveryState, type ReleaseTask, type SeedRef, type Stage } from "@loop/core";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { basename, join } from "node:path";
import {
  TECHNICAL_PLAN_INSTRUCTION,
  continuationPrompt,
  type TechnicalPlanState,
} from "./technical-plan/contract.ts";
import { investigateProject, type ProjectInquiry } from "./project-inquiry.ts";
import { LoopDaemon } from "./daemon.ts";
import type { AgentSpec } from "./acp/agent-conn.ts";
import {
  parseProjectCommands,
  type ProjectCommands,
} from "./project-commands.ts";
import { runShell } from "./shell.ts";
import { fetchSeedCommit, git, restoreWorktree, startNewRound, taskBranch, type Worktree } from "./worktree.ts";
import { discoverAgents, listClaudeSessions } from "./discovery.ts";
import { checkProjectSetup, type SetupJob } from "./setup-check.ts";
import { probeAgentOptions, type AgentOptions } from "./agent-options.ts";
import { BUILTIN_SPECS } from "./agents.ts";
import {
  publishPrompt,
  PublishUnavailableError,
  syncToMergedMain,
} from "./publish-agent.ts";
import { GitHubForge, GitLabForge, parseRemoteUrl, type Forge, type PrRef } from "./forge.ts";
import {
  branchBase,
  commitLeftovers,
  publishBranch,
  retireBranch,
  syncAndMerge,
} from "./pr-flow.ts";

const PROMPT_PATH = new URL("../prompts/engineer.md", import.meta.url);
const TEST_TIMEOUT_MS = 10 * 60_000;
/** 运行中多久没有新事件就视为卡住，升级给人（毫秒）。长时间的构建或测试可能几分钟没有输出，所以不能太短。 */
const STALL_MS = 30 * 60_000;
/** 没有任何任务时的轮询间隔（毫秒） */
export const IDLE_TICK_MS = 60_000;
/** 会话都在空闲等人（审核、评论）时的间隔：必须明显小于租约 60 秒，才能按时续租约 */
export const WAITING_TICK_MS = 20_000;
export const BUSY_TICK_MS = 1000;
/** 连到 Cloudflare 网关时，补做飞书、方案同步和反馈建任务的间隔。 */
export const INTEGRATION_SWEEP_MS = 10 * 60_000;

/** 下一轮多久后开始：有会话在运行、等权限、启动中或在发布时要快；只剩空闲会话时放慢；什么都没有时最慢 */
export function nextTickMs(
  sessionStates: string[],
  publishing: boolean,
): number {
  if (publishing) return BUSY_TICK_MS;
  if (sessionStates.length === 0) return IDLE_TICK_MS;
  return sessionStates.every((s) => s === "idle")
    ? WAITING_TICK_MS
    : BUSY_TICK_MS;
}
const PUBLISH_TIMEOUT_MS = 20 * 60_000;

import { LOOPD_VERSION } from "./connection/version.ts";
export { LOOPD_VERSION };

export interface ServeOptions {
  gateway: string;
  token: string;
  /** 机器 ID：网关用它区分各台电脑；项目绑定到某个机器 ID，任务只被这个 ID 领取 */
  daemonId: string;
  /** 机器的显示名（默认等于机器 ID） */
  machineName?: string;
  dataDir: string;
  specs?: Record<string, AgentSpec>;
  /** 同时运行（智能体在干活）的任务上限，默认 3（LOOPD_CONCURRENCY）；等审核的空闲任务不占名额 */
  concurrency?: number;
  /** 代码托管操作（默认 GitHub，用 gh 与 git）；测试时可注入假实现 */
  forge?: Forge;
  /** 循环间隔（毫秒） */
  tickMs?: number;
  /** 后台补做间隔（毫秒）。只在网关要求时使用，默认 10 分钟。 */
  integrationSweepMs?: number;
  log?: (msg: string) => void;
  signal?: AbortSignal;
  update?: () => Promise<(() => Promise<void>) | null>;
}

interface ActiveSession {
  leaseId: string;
  taskId: string;
  forwarded: number; // 已确认回传到的 seq
  inboxAccepted: Set<number>; // 确认请求失败时只重试确认，不重复执行消息
  lost: boolean; // 租约被网关收回：停止写入
  stopping?: Promise<void>;
  reportedHead: string | null; // 已经回传过的提交
  /** 这个任务用的代码托管实现：GitHub 用 gh，自建 GitLab 走 REST API */
  forge: Forge;
  githubRepo: string;
  mainBranch: string;
  title: string;
  body: string;
  repoDir: string;
  /** 已有的 PR（推送过之后的推送是强推） */
  pr: PrRef | null;
  /** 推送失败后的重试时间，避免每个轮询周期都重试 */
  retryAt: number;
  technicalPlan: boolean;
  delivery: boolean;
  round: number;
  taskProgressDir: string;
  republishRequested?: boolean;
}

interface Ctx {
  d: LoopDaemon;
  gw: GatewayClient;
  daemonId: string;
  forge: Forge;
  dataDir: string;
  publicUrl: string;
  log: (m: string) => void;
  active: Map<string, ActiveSession>;
  publishing: Map<string, PublishLease>;
}

interface PublishLease {
  leaseId: string;
  taskId: string;
  done: boolean;
  sessionId: string | null;
  forwarded: number;
  lost: boolean;
  forwarding?: Promise<void>;
  delivery?: boolean;
}

export class GatewayClient {
  private readonly base: string;
  private readonly token: string;

  constructor(base: string, token: string) {
    this.base = base;
    this.token = token;
  }

  async call<T>(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): Promise<{ status: number; data: T }> {
    const res = await fetch(`${this.base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { ok: false, error: text.slice(0, 200) };
    }
    return { status: res.status, data: data as T };
  }
}

type Claim = {
  leaseId: string;
  task: {
    id: string;
    title: string;
    stage?: Stage;
    body: string;
    repoPath: string | null;
    githubRepo: string | null;
    mainRef: string;
    branch: string | null;
    model: string | null;
    effort: string | null;
    /** 项目的全局指令（项目负责人维护），任务开始时一并发给智能体 */
    instructions: string | null;
    prNumber: number | null;
    prUrl: string | null;
    agent: string;
    sessionId: string | null;
    reattach: boolean;
    job: "work" | "publish" | "delivery";
    headSha?: string;
    delivery?: { stage: string; state: DeliveryState; settings: DeliverySettings | null; blockedError?: string | null };
    approvedSha: string | null;
    /** PR 合并提交：恢复后 PR 信息可能被清掉，有这个就能直接重试发布 */
    mergeSha: string | null;
    /** 第几轮（发布后继续迭代一次加一）；比本机会话记录的大，说明是新一轮 */
    round?: number;
    technicalPlan?: { required: boolean; phase: string };
    attributes?: { planReview?: boolean };
    /** 用户已经推送的提交。新会话从这里开始，不从主分支重做。 */
    seedBranch?: string | null;
    seedSha?: string | null;
  };
};

export async function serve(opts: ServeOptions): Promise<(() => Promise<void>) | undefined> {
  const log =
    opts.log ??
    ((m: string) => console.log(`[loopd ${new Date().toISOString()}] ${m}`));
  const gw = new GatewayClient(opts.gateway.replace(/\/$/, ""), opts.token);
  const d = new LoopDaemon({ dataDir: opts.dataDir, specs: opts.specs });
  const concurrency =
    opts.concurrency ?? Number(process.env.LOOPD_CONCURRENCY ?? 3);
  const active = new Map<string, ActiveSession>();
  const publishing = new Map<string, PublishLease>();
  const ctx: Ctx = {
    d,
    gw,
    daemonId: opts.daemonId,
    forge: opts.forge ?? new GitHubForge(),
    dataDir: opts.dataDir,
    publicUrl: opts.gateway.replace(/\/+$/, ""),
    log,
    active,
    publishing,
  };
  /** 正在干活的会话数（启动中或运行中）。空闲等审核的会话不占名额。 */
  const running = () =>
    [...active.keys()].filter((sid) =>
      ["running", "starting"].includes(
        d.store.getMeta(sid)?.state ?? "running",
      ),
    ).length;
  const crashed = d.recover();
  if (crashed.length)
    log(
      `重启前未结束的会话已标记为 crashed：${crashed.length} 个，等待网关重新分配`,
    );

  // 心跳独立于主循环：主循环里的推送、建 PR、测试等外部命令可能阻塞很久，不能因此让租约过期
  const retiring = new Set<string>();
  const beat = async () => {
    for (const [sid, a] of active) {
      if (a.lost) continue;
      const h = await gw
        .call<{ stage?: string }>(
          "POST",
          `/api/daemon/leases/${a.leaseId}/heartbeat`,
          { daemonId: opts.daemonId, version: LOOPD_VERSION },
        )
        .catch(() => null);
      // 交付可能已接过同一会话，旧工作租约的响应不能取消新一轮测试。
      if (active.get(sid) !== a) continue;
      if (h?.status === 409) markLost(d, sid, a, log);
      // 人驳回或取消了任务：关闭 PR、释放租约；驳回保留工作树（发布中的任务由发布流程自己收尾）
      else if (
        h &&
        (h.data.stage === "rejected" || h.data.stage === "cancelled") &&
        !isPublishing(publishing, a.taskId) &&
        !retiring.has(sid)
      ) {
        retiring.add(sid);
        void retireTask(ctx, sid, a, h.data.stage).finally(() =>
          retiring.delete(sid),
        );
      } else if (
        h &&
        (h.data.stage === "failed" || h.data.stage === "published") &&
        !isPublishing(publishing, a.taskId) &&
        !retiring.has(sid)
      ) {
        // 任务已结束（会话自己失败等）：停止管理并释放租约；保留 PR 与工作树供人查看
        retiring.add(sid);
        a.lost = true;
        a.stopping = ctx.d.cancel(sid, { local: true }).catch(() => undefined);
        void gw
          .call("POST", `/api/daemon/leases/${a.leaseId}/release`, {
            daemonId: opts.daemonId,
          })
          .catch(() => undefined);
        void a.stopping.finally(() => {
          active.delete(sid);
          retiring.delete(sid);
        });
        log(
          `任务 ${a.taskId} 已${h.data.stage === "failed" ? "失败" : "发布"}，停止管理会话 ${sid} 并释放租约`,
        );
      }
    }
    for (const p of publishing.values()) {
      if (p.done || p.lost) continue;
      const reply = await gw.call("POST", `/api/daemon/leases/${p.leaseId}/heartbeat`, {
        daemonId: opts.daemonId,
        version: LOOPD_VERSION,
      }).catch(() => null);
      const cancelled = p.delivery && reply?.status === 200 && (reply.data as { stage?: string }).stage === "cancelled";
      if ((reply?.status === 409 || cancelled) && p.sessionId && !p.done) {
        markLost(d, p.sessionId, p, log);
      } else if (reply?.status === 200) {
        await forwardPublishEvents(ctx, p).catch(() => undefined);
      }
    }
  };
  const beatTimer = setInterval(() => void beat(), 15_000);
  opts.signal?.addEventListener("abort", () => clearInterval(beatTimer));
  let inquiryJob: Promise<void> | undefined;
  let nextUpdateCheck = 0;
  let nextIntegrationSweep = 0;
  let checkingUpdate = false;
  let restart: (() => Promise<void>) | null = null;
  let lastReportedUpdate: string | undefined;
  let lastDiscovery = 0;
  let startupProbed = false;
  const agentOptions = new Map<string, AgentOptions>();
  const probeErrors = new Map<string, string>();
  const probing = new Set<string>();
  let sendHelloFn: () => Promise<unknown> = async () => undefined;
  /** 探测智能体的可选模型（开临时会话读取，不调用模型），完成后重新上报 */
  async function probeAgents(kinds: string[]): Promise<void> {
    const todo = kinds.filter((k) => !probing.has(k));
    if (!todo.length) return;
    todo.forEach((k) => probing.add(k));
    try {
      for (const kind of todo) {
        const spec = (opts.specs ?? BUILTIN_SPECS)[kind];
        const o = spec ? await probeAgentOptions(spec) : null;
        if (o) {
          agentOptions.set(kind, o);
          probeErrors.delete(kind);
        } else
          probeErrors.set(kind, "没能读取到模型列表（智能体启动失败或未登录）");
      }
      await sendHelloFn().catch(() => undefined);
      for (const k of todo) probeErrors.delete(k);
    } finally {
      todo.forEach((k) => probing.delete(k));
    }
  }
  while (!opts.signal?.aborted) {
    try {
      // 0. 本机工具发现：启动时与每 10 分钟上报一次（只读）
      if (Date.now() - lastDiscovery > 10 * 60_000) {
        lastDiscovery = Date.now();
        const agents = await discoverAgents();
        const claudeSessions = listClaudeSessions(20);
        sendHelloFn = () =>
          gw.call("POST", "/api/daemon/hello", {
            machineId: opts.daemonId,
            name: opts.machineName ?? opts.daemonId,
            os: process.platform,
            version: LOOPD_VERSION,
            // 附带各智能体可选的模型与思考程度（探测结果，可能还没有）和探测失败的原因
            agents: agents.map((a) => ({
              ...a,
              models: agentOptions.get(a.kind)?.models ?? null,
              efforts: agentOptions.get(a.kind)?.efforts ?? null,
              probeError: probeErrors.get(a.kind) ?? null,
            })),
            claudeSessions,
          });
        // 以机器身份注册并上报智能体（daemonId 就是机器 ID）
        await sendHelloFn();
        // 模型列表要开临时会话才能读到：启动后探测一次，之后只在用户点“刷新”时探测（见下面领取响应里的 probe）
        if (!startupProbed) {
          startupProbed = true;
          void probeAgents(
            agents.filter((x) => x.installed && x.acp).map((x) => x.kind),
          );
        }
      }

      // 1. 领取：工作类有空位时领；发布类随时可以领（互不占用工作位）
      {
        const r = await gw.call<{
          ok: boolean;
          claim: null | Claim;
          inquiry?: ProjectInquiry;
          probe?: string[];
          setup?: SetupJob[];
          publicUrl?: string | null;
          recommendedVersion?: string;
          integrationSweep?: boolean;
        }>("POST", "/api/daemon/claim", {
          daemonId: opts.daemonId,
          version: LOOPD_VERSION,
          capabilities: { ...DAEMON_CAPABILITIES, previewRepair: true, deliveryObservation: true },
          acceptInquiry: !inquiryJob && running() < concurrency,
          delivering: [...publishing.values()].filter((p) => !p.done).map((p) => p.taskId),
          holding: [
            ...[...active.values()].filter((a) => !a.lost).map((a) => a.taskId),
            ...[...publishing.values()]
              .filter((p) => !p.done)
              .map((p) => p.taskId),
          ],
        });
        if (r.status === 200 && r.data.publicUrl !== undefined) {
          ctx.publicUrl = r.data.publicUrl ?? opts.gateway.replace(/\/+$/, "");
        }
        const recommended = r.status === 200 ? r.data.recommendedVersion : undefined;
        if (recommended && recommended !== lastReportedUpdate && compareDaemonVersions(LOOPD_VERSION, recommended) === -1) {
          log(`网关建议更新守护进程：${LOOPD_VERSION} → ${recommended}`);
          lastReportedUpdate = recommended;
        }
        const c = r.status === 200 ? r.data.claim : null;
        // 用户在页面点了“刷新模型列表”：后台探测，不阻塞领取
        if (r.status === 200 && r.data.probe?.length)
          void probeAgents(r.data.probe);
        if (r.status === 200 && r.data.setup?.length) {
          const jobs = r.data.setup;
          void Promise.all(jobs.map(async (job) => {
            const items = await checkProjectSetup(job).catch((error: unknown) => [{ id: "access", ok: false, detail: String(error).slice(0, 300) }]);
            await gw.call("POST", "/api/daemon/setup", { daemonId: opts.daemonId, projectId: job.projectId, items });
          })).catch(() => undefined);
        }
        if (r.status === 200 && r.data.integrationSweep && Date.now() >= nextIntegrationSweep) {
          nextIntegrationSweep = Date.now() + (opts.integrationSweepMs ?? INTEGRATION_SWEEP_MS);
          void gw.call("POST", "/api/daemon/integrations", { daemonId: opts.daemonId }).catch(() => undefined);
        }
        if (c && (!c.task.sessionId || !retiring.has(c.task.sessionId))) {
          if (c.task.job === "publish" || c.task.job === "delivery") startPublish(ctx, c);
          else if (running() + Number(!!inquiryJob) < concurrency || c.task.reattach)
            await startOrReattach(ctx, c);
          // 工作位已满且是新任务：不处理，租约会过期后由网关重新排队
        }
        const inquiry = r.status === 200 ? r.data.inquiry : undefined;
        if (inquiry && !inquiryJob) {
          inquiryJob = (async () => {
            const lease = { daemonId: opts.daemonId, id: inquiry.id, leaseId: inquiry.leaseId };
            const report = (summary?: string) => gw.call("POST", "/api/daemon/project-inquiries/progress", { ...lease, ...(summary ? { summary } : {}) });
            const result = await investigateProject(inquiry, d.spec(inquiry.agent), opts.signal, {
              // 心跳只续租约；网关明确说租约丢了（409）才停手，网络抖动不算。
              heartbeat: async () => (await report()).status !== 409,
              progress: async (summary) => { await report(summary); },
            });
            // 关机或租约丢了：这次调查没有结论，不能把“被中断”当成答复发到飞书。网关会在租约到期后重派。
            if (opts.signal?.aborted || ("interrupted" in result && result.interrupted)) return;
            const saved = await gw.call("POST", "/api/daemon/project-inquiries", {
              daemonId: opts.daemonId, id: inquiry.id, leaseId: inquiry.leaseId, answer: result.answer, commitSha: result.commitSha,
            });
            if (saved.status !== 200 && saved.status !== 409) throw new Error("调查结果没有保存");
          })().catch(() => log("项目代码调查中断，网关会在租约到期后重派"))
            .finally(() => { inquiryJob = undefined; });
        }
      }

      // 2. 收件箱优先：先执行待处理消息，再报告空闲状态与提交，避免恢复时把旧提交重新交给审核
      const inboxReady = new Set<string>();
      for (const [sid, a] of active) {
        if (a.lost || isPublishing(publishing, a.taskId)) continue;
        const r = await gw.call<{
          ok: boolean;
          items: {
            id: number;
            kind: "message" | "decision" | "republish";
            body: string | null;
            requestId: string | null;
            optionId: string | null;
          }[];
        }>("GET", `/api/daemon/sessions/${sid}/inbox?after=0&mode=work`);
        // 新会话要先回传事件才能在网关注册。即使暂时取不到收件箱，也要继续回传。
        if (r.status !== 200) continue;
        inboxReady.add(sid);
        for (const item of r.data.items ?? []) {
          if (a.inboxAccepted.has(item.id)) {
            if ((await gw.call("POST", `/api/daemon/inbox/${item.id}/ack`)).status === 200) a.inboxAccepted.delete(item.id);
            continue;
          }
          if (item.kind === "republish") {
            // 人点了“重新推送并创建 PR”：清掉回传记录与重试等待，下一轮立刻重新推送、建 PR
            a.reportedHead = null;
            a.republishRequested = true;
            a.retryAt = 0;
            log(`收到重新推送并创建 PR 的请求（会话 ${sid}）`);
          } else {
            if (a.technicalPlan && item.kind === "message" && !item.requestId) {
              const response = await planState(ctx, a);
              if (response && response.phase !== "implementing") {
                // 新一轮的原始需求仍保留在收件箱，分析轮次使用相同会话。
                const meta = d.store.getMeta(sid);
                if (
                  response.phase !== "analyzing" ||
                  !meta ||
                  !["idle", "needs_you"].includes(meta.state)
                )
                  continue;
                if (!d.isLive(sid)) await d.resume(sid);
                if (!d.canStartInboxTurn(sid)) continue;
                d.store.updateMeta(sid, {
                  planRound: a.round,
                  analysisOnly: true,
                });
                d.reply(sid, `${item.body ?? ""}${TECHNICAL_PLAN_INSTRUCTION}${progressInstruction(a.taskProgressDir)}`);
              } else if (!(await deliver(d, sid, { ...item, kind: item.kind }, log, a.taskProgressDir))) continue;
            } else if (!(await deliver(d, sid, { ...item, kind: item.kind }, log, a.taskProgressDir))) {
              if (item.kind === "message" && item.requestId) break;
              continue;
            }
            if (item.kind === "message") {
              d.store.updateMeta(sid, { handoffReminderSent: undefined, handoffCheckRetried: undefined });
              a.reportedHead = null;
              a.republishRequested = false;
              a.retryAt = 0;
            }
          }
          a.inboxAccepted.add(item.id);
          if ((await gw.call("POST", `/api/daemon/inbox/${item.id}/ack`)).status === 200) a.inboxAccepted.delete(item.id);
        }
      }

      // 3. 回传事件（幂等：网关按 seq 去重）
      for (const [sid, a] of active) {
        if (!isPublishing(publishing, a.taskId)) await forwardEvents(ctx, sid, a);
      }
      for (const lease of publishing.values()) await forwardPublishEvents(ctx, lease);

      // 4. 每轮结束后：补提交残留改动 → 提交变化时跑测试与预览 → 推送分支并建/更新 PR → 回传提交与 PR
      for (const [sid, a] of active) {
        if (
          a.lost ||
          !inboxReady.has(sid) ||
          isPublishing(publishing, a.taskId) ||
          Date.now() < a.retryAt
        )
          continue;
        const m = d.store.getMeta(sid);
        if (!m) continue;
        const report = m.state === "idle" && m.stopReason === "end_turn" ? readProgress(a.taskProgressDir) : null;
        if (report && report.action !== "development_complete" && report.action !== "submit_plan" && await handleTaskProgress(ctx, sid, a, m.cwd, report)) continue;
        if (
          a.technicalPlan &&
          ["idle", "needs_you"].includes(m.state) &&
          (await handleTechnicalPlan(ctx, sid, a))
        )
          continue;
        if (m.state !== "idle") continue;
        const wt: Worktree = { path: m.cwd, branch: m.branch, base: m.base };
        const summary = report?.action === "development_complete" ? report.summary : null;
        const headBeforeHandoff = currentHead(m.cwd);
        if (!headBeforeHandoff || (!summary && headBeforeHandoff === a.reportedHead)) continue;
        if (!summary && !a.republishRequested) {
          if (m.stopReason !== "end_turn") continue;
          if (!m.handoffReminderSent && d.canStartInboxTurn(sid)) {
            d.store.updateMeta(sid, { handoffReminderSent: true });
            d.reply(sid, `请确认本轮开发结果并通过 Loop 工具交接。如果仍有可完成的工作，请继续。${progressInstruction(a.taskProgressDir)}`);
          } else if (m.handoffReminderSent) {
            await blockWorkHandoff(ctx, sid, a, headBeforeHandoff, "本轮尚未提交开发交接，回复智能体后可继续。");
          }
          continue;
        }
        try {
          await commitLeftovers(wt, `loop: ${a.title}`);
        } catch (error) {
          log(`补提交失败（会话 ${sid}）：${(error as Error).message}`);
          a.retryAt = Date.now() + 20_000;
          continue;
        }
        const head = currentHead(m.cwd);
        if (!head) continue;
        if (
          a.technicalPlan &&
          m.planResultPending?.head === head &&
          m.planResultPending.round === a.round
        ) {
          await reportImplementation(ctx, sid, a, head, summary);
          continue;
        }
        const cmds = projectCommands(m.cwd);
        if (cmds.test) {
          const r = await runShell(cmds.test, m.cwd, TEST_TIMEOUT_MS);
          d.store.append(sid, {
            kind: "check",
            payload: {
              name: "test",
              ok: r.code === 0 && !r.timedOut,
              output: tail(r.output),
            },
          });
          if (r.code !== 0 || r.timedOut) {
            a.republishRequested = false;
            d.reply(sid, `项目测试未通过。请修复、重新验证并交接。\n${tail(r.output, 3000)}${progressInstruction(a.taskProgressDir)}`);
            continue;
          }
        }
        if (cmds.preview && !a.delivery) {
          const r = await runShell(cmds.preview, m.cwd, TEST_TIMEOUT_MS);
          d.store.append(sid, {
            kind: "check",
            payload: {
              name: "preview",
              ok: r.code === 0 && !r.timedOut,
              output: tail(r.output),
            },
          });
        }
        if (currentHead(m.cwd) !== head || gitOut(m.cwd, ["status", "--porcelain"]).trim()) {
          await retryOrBlockHandoff(ctx, sid, a, m.cwd, head, "交接前的测试或预览命令改动了工作树。");
          continue;
        }
        try {
          const pub = await publishBranch({
            forge: a.forge,
            githubRepo: a.githubRepo,
            repoDir: a.repoDir,
            wt,
            mainBranch: a.mainBranch,
            title: a.title,
            body: prBody(ctx, a, summary),
            pr: a.pr,
          });
          if (pub) {
            if (pub.created)
              log(`已创建 PR #${pub.pr.number}（${pub.pr.url}）`);
            a.pr = pub.pr;
            if (pub.head !== head || gitOut(m.cwd, ["status", "--porcelain"]).trim()) {
              await retryOrBlockHandoff(ctx, sid, a, m.cwd, head, "推送分支的过程中工作树发生了变化。");
              continue;
            }
          } else {
            const reason = "工作树相对目标分支没有新提交，无法创建 PR/MR。请确认改动是否已合入，或补充这轮要做的事。";
            await blockWorkHandoff(ctx, sid, a, head, reason);
            continue;
          }
        } catch (e) {
          // 推送或建 PR 失败：记录为检查失败，稍后重试；仍然回传提交，让人能看到现状
          // 第一行只有“Command failed: <命令>”，真正的原因（git/gh 的 stderr）在后面几行，一起记下
          const msg = (e as Error).message
            .split("\n")
            .map((l) => l.trim())
            .filter(Boolean)
            .slice(0, 6)
            .join(" ｜ ")
            .slice(0, 600);
          d.store.append(sid, {
            kind: "check",
            payload: {
              name: "publish",
              ok: false,
              output: `推送分支或创建 PR 失败：${msg}`,
            },
          });
          log(`推送或建 PR 失败（会话 ${sid}）：${msg}`);
          a.retryAt = Date.now() + 60_000;
          continue;
        }
        await forwardEvents(ctx, sid, a);
        if (a.lost) continue;
        if (a.technicalPlan)
          d.store.updateMeta(sid, {
            planResultPending: {
              round: a.round,
              head,
              pr: a.pr,
              markdown: `## 实际改动与验证\n${summary ?? "根据人工请求重新推送已有改动。"}\n\n提交：${head}\nPR：${a.pr?.url ?? "尚未创建"}`,
            },
          });
        await reportImplementation(ctx, sid, a, head, summary);
      }

      // 5b. 卡住检测：运行中长时间没有输出，升级为"需要你"（不静默等待）
      for (const [sid, session] of active) {
        if (isPublishing(publishing, session.taskId)) continue;
        if (d.escalateIfStalled(sid, STALL_MS))
          log(`会话 ${sid} 长时间没有输出，已请求人工决定`);
      }

      // 6. 清理已结束的会话（事件已全部回传后）
      for (const [sid, a] of active) {
        const m = d.store.getMeta(sid);
        if (
          !a.lost &&
          m &&
          ["cancelled", "failed"].includes(m.state) &&
          a.forwarded >= d.store.lastSeq(sid)
        )
          active.delete(sid);
      }
    } catch (e) {
      log(`循环异常（将重试）：${(e as Error).message}`);
    }
    // 仅在没有正在执行的任务时交接。空闲且已回传提交的会话由新版接回原租约。
    const settled = !inquiryJob && !retiring.size && !publishing.size && [...active].every(([sid, session]) =>
      session.lost || (!!session.reportedHead && d.store.getMeta(sid)?.state === "idle"));
    if (settled && !opts.signal?.aborted) {
      if (restart) break;
      if (opts.update && !checkingUpdate && Date.now() >= nextUpdateCheck) {
        checkingUpdate = true;
        nextUpdateCheck = Date.now() + 5 * 60_000;
        void opts.update().then((ready) => { restart = ready; })
          .catch((error: unknown) => log(`守护进程更新暂未完成：${(error as Error).message.split("\n")[0]}`))
          .finally(() => { checkingUpdate = false; });
      }
    }
    // 按忙闲调整轮询频率：避免空转消耗数据库与 Worker 请求配额
    const states = [...active.keys()].map(
      (sid) => d.store.getMeta(sid)?.state ?? "running",
    );
    if (inquiryJob) states.push("running");
    await sleep(
      opts.tickMs ?? nextTickMs(states, publishing.size > 0),
      opts.signal,
    );
  }
  clearInterval(beatTimer);
  await Promise.all([d.close(), inquiryJob]);
  return restart ?? undefined;
}

function tail(s: string, n = 400): string {
  return s.trim().slice(-n);
}

/** 读取工作树里的 AGENTS.md（当前版本） */
function projectCommands(worktreePath: string): ProjectCommands {
  const p = join(worktreePath, "AGENTS.md");
  return existsSync(p) ? parseProjectCommands(readFileSync(p, "utf8")) : {};
}

function gitOut(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
}

function currentHead(path: string): string | null {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: path,
      encoding: "utf8",
    }).trim();
  } catch {
    return null;
  }
}

/** 结束会话并释放租约。驳回保留远端源分支，供查看和恢复。 */
async function retireTask(
  ctx: Ctx,
  sid: string,
  a: ActiveSession,
  stage: "rejected" | "cancelled",
): Promise<void> {
  const meta = ctx.d.store.getMeta(sid);
  a.lost = true; // 停止回传与续租
  await ctx.d.cancel(sid, { local: true }).catch(() => undefined);
  if (meta) {
    const wt: Worktree = {
      path: meta.cwd,
      branch: meta.branch,
      base: meta.base,
    };
    await retireBranch({
      forge: a.forge,
      githubRepo: a.githubRepo,
      repoDir: a.repoDir,
      wt,
      pr: a.pr,
      stage,
    });
  }
  await ctx.gw
    .call("POST", `/api/daemon/leases/${a.leaseId}/release`, {
      daemonId: ctx.daemonId,
    })
    .catch(() => undefined);
  ctx.active.delete(sid);
  ctx.log(
    `任务 ${a.taskId} 已${stage === "rejected" ? "驳回，保留工作树" : "取消，清理工作树"}，已释放租约`,
  );
}

/** 把会话里新增的事件送给网关（幂等：网关按 seq 去重） */
async function forwardEvents(
  ctx: Ctx,
  sid: string,
  a: Pick<ActiveSession, "taskId" | "leaseId" | "forwarded" | "lost">,
): Promise<void> {
  if (a.lost) return;
  const pending = ctx.d.store.read(sid, a.forwarded);
  for (let i = 0; i < pending.length; i += 100) {
    const batch = pending.slice(i, i + 100);
    const r = await ctx.gw.call<{ ok: boolean; error?: string }>(
      "POST",
      `/api/daemon/sessions/${sid}/events`,
      {
        daemonId: ctx.daemonId,
        leaseId: a.leaseId,
        explicitWorkHandoff: true,
        events: batch.map((e) => ({
          seq: e.seq,
          kind: e.kind,
          payload: e.payload,
          at: e.at,
        })),
      },
    );
    if (r.status === 409) {
      markLost(ctx.d, sid, a, ctx.log);
      return;
    }
    if (r.status !== 200) {
      ctx.log(`回传失败（${r.status}）：${r.data.error ?? ""}，稍后重试`);
      return;
    }
    a.forwarded = batch[batch.length - 1].seq;
  }
}

/** 工具只提交意图。等工作轮结束并回传会话状态后，才由网关推进任务。 */
async function handleTaskProgress(ctx: Ctx, sid: string, a: ActiveSession, cwd: string, report: ProgressReport): Promise<boolean> {
  if (a.forwarded < ctx.d.store.lastSeq(sid)) return true;
  if (report.action === "resume_production" || report.action === "resume_preview") {
    const changes = await git(cwd, "status", "--porcelain");
    const ahead = await git(cwd, "rev-list", "--count", `origin/${a.mainBranch}..HEAD`);
    if (!a.delivery || changes.trim() || ahead.trim() !== "0") {
      clearProgress(a.taskProgressDir);
      ctx.d.store.append(sid, { kind: "check", payload: { name: "publish", ok: false,
        output: "继续部署需要已合入的版本和干净的工作树。请用 development_complete 交接代码改动。" } });
      return false;
    }
  }
  const result = await ctx.gw.call<{ error?: string }>("POST", `/api/daemon/tasks/${a.taskId}/progress`, {
    daemonId: ctx.daemonId, leaseId: a.leaseId, sessionId: sid, round: a.round, ...report,
  });
  if (result.status === 200) {
    clearProgress(a.taskProgressDir);
    // 等新消息时不要补提交，或把阻塞轮次重新送去审核。
    a.reportedHead = currentHead(cwd);
    if (report.action !== "blocked") ctx.active.delete(sid);
    return true;
  }
  if ([400, 401, 403, 404, 409].includes(result.status)) {
    clearProgress(a.taskProgressDir);
    ctx.d.store.append(sid, { kind: "check", payload: { name: "publish", ok: false,
      output: result.data?.error ?? "Loop 未接受此推进请求，请查看任务当前阶段。" } });
    return false;
  }
  a.retryAt = Date.now() + 20_000;
  return true;
}

/** 交接检查弄脏了工作树这类智能体自己能处理的问题，先让它处理一次；同样的问题再出现才交给人。 */
async function retryOrBlockHandoff(ctx: Ctx, sid: string, a: ActiveSession, cwd: string, head: string, problem: string) {
  const { d } = ctx;
  if (!d.store.getMeta(sid)?.handoffCheckRetried && d.canStartInboxTurn(sid)) {
    d.store.updateMeta(sid, { handoffCheckRetried: true });
    clearProgress(a.taskProgressDir);
    a.republishRequested = false;
    const changes = gitOut(cwd, ["status", "--porcelain"]).trim();
    d.reply(sid, `${problem}请查看下面的改动：需要的提交，检查命令生成的无关文件删除或加入忽略，工作树干净后再交接。\n${tail(changes, 1500)}${progressInstruction(a.taskProgressDir)}`);
    return;
  }
  await blockWorkHandoff(ctx, sid, a, head, `${problem}已经让智能体处理过一次，工作树仍有改动，请检查后回复智能体。`);
}

async function blockWorkHandoff(ctx: Ctx, sid: string, a: ActiveSession, head: string, summary: string) {
  const result = await ctx.gw.call("POST", `/api/daemon/tasks/${a.taskId}/progress`, {
    daemonId: ctx.daemonId, leaseId: a.leaseId, sessionId: sid, round: a.round, action: "blocked", summary,
  });
  if (result.status === 200 || result.status === 409) {
    clearProgress(a.taskProgressDir);
    a.reportedHead = head;
    a.republishRequested = false;
    return;
  }
  a.retryAt = Date.now() + 20_000;
}

async function reportImplementation(
  ctx: Ctx,
  sid: string,
  a: ActiveSession,
  head: string,
  summary: string | null,
): Promise<void> {
  const meta = ctx.d.store.getMeta(sid)!;
  if (a.technicalPlan) {
    const pending = meta.planResultPending;
    if (!pending || pending.round !== a.round || pending.head !== head)
      throw new Error("缺少待保存的实际改动记录");
    if (!a.pr && pending.pr) a.pr = pending.pr;
    const saved = await ctx.gw.call<{ error?: string }>(
      "POST",
      `/api/daemon/tasks/${a.taskId}/technical-plan`,
      {
        daemonId: ctx.daemonId,
        leaseId: a.leaseId,
        round: a.round,
        kind: "result",
        markdown: pending.markdown,
      },
    );
    if (saved.status !== 200) {
      if (saved.status === 409) markLost(ctx.d, sid, a, ctx.log);
      else {
        a.retryAt = Date.now() + 20000;
        ctx.log(`实际改动记录保存失败（${saved.status}），保留记录并稍后重试`);
      }
      return;
    }
  }
  const rep = await ctx.gw.call<{ error?: string }>("POST", `/api/daemon/sessions/${sid}/head`, {
    daemonId: ctx.daemonId,
    leaseId: a.leaseId,
    head,
    branch: meta.branch,
    prNumber: a.pr?.number ?? null,
    prUrl: a.pr?.url ?? null,
    ...(summary ? { completion: { round: a.round, summary } } : {}),
  });
  if (rep.status === 200) {
    clearProgress(a.taskProgressDir);
    a.republishRequested = false;
    a.reportedHead = head;
    ctx.d.store.updateMeta(sid, {
      planResultPending: undefined,
      planResultHash: head,
    });
  } else if (rep.status === 409 && !summary) {
    markLost(ctx.d, sid, a, ctx.log);
  } else {
    a.retryAt = Date.now() + 20_000;
    ctx.log(`交接结果尚未保存（${rep.status}）：${rep.data?.error ?? "将重试"}`);
  }
}

async function planState(
  ctx: Ctx,
  a: ActiveSession,
): Promise<TechnicalPlanState | null> {
  const r = await ctx.gw.call<{ ok: boolean; plan: TechnicalPlanState | null }>(
    "GET",
    `/api/daemon/tasks/${a.taskId}/technical-plan?leaseId=${encodeURIComponent(a.leaseId)}&daemonId=${encodeURIComponent(ctx.daemonId)}`,
  );
  if (r.status !== 200) throw new Error(`读取技术方案失败（${r.status}）`);
  return r.data.plan;
}
/** true 表示仍处于方案流程，不能提交代码或创建 PR。 */
async function handleTechnicalPlan(
  ctx: Ctx,
  sid: string,
  a: ActiveSession,
): Promise<boolean> {
  const plan = await planState(ctx, a);
  if (!plan) throw new Error("任务缺少技术方案记录，已经暂停实现");
  const meta = ctx.d.store.getMeta(sid)!;
  if (meta.humanQuestion?.round === a.round) return true;
  if (plan.phase === "analyzing") {
    if (
      meta.planRound !== a.round ||
      meta.state !== "idle" ||
      meta.stopReason !== "end_turn"
    )
      return true;
    if (
      currentHead(meta.cwd) !== meta.base ||
      gitOut(meta.cwd, ["status", "--porcelain"]).trim()
    ) {
      await failLease(
        ctx,
        a.leaseId,
        "技术方案分析期间修改了文件或创建了提交，已经停止实现；请检查工作树后恢复任务",
      );
      return true;
    }
    try {
      const submission = readProgress(a.taskProgressDir);
      if (submission?.action !== "submit_plan") {
        if (a.reportedHead === meta.base) return true;
        if (!meta.handoffReminderSent && ctx.d.canStartInboxTurn(sid)) {
          ctx.d.store.updateMeta(sid, { handoffReminderSent: true });
          ctx.d.reply(sid, TECHNICAL_PLAN_INSTRUCTION + progressInstruction(a.taskProgressDir));
        } else if (meta.handoffReminderSent) {
          await blockWorkHandoff(ctx, sid, a, meta.base, "本轮尚未通过工具提交方案。回复智能体后可继续。");
        }
        return true;
      }
      const result = await ctx.gw.call<{ error?: string }>(
        "POST",
        `/api/daemon/tasks/${a.taskId}/technical-plan`,
        {
          daemonId: ctx.daemonId,
          leaseId: a.leaseId,
          round: a.round,
          title: submission.title,
          markdown: submission.markdown,
          baselineHead: meta.base,
        },
      );
      if (result.status !== 200)
        throw new Error(
          result.data.error ?? `保存方案失败（${result.status}）`,
        );
      clearProgress(a.taskProgressDir);
      ctx.d.store.updateMeta(sid, { handoffReminderSent: undefined, handoffCheckRetried: undefined });
    } catch (e) {
      ctx.log(`任务 ${a.taskId} 技术方案尚未保存：${(e as Error).message}`);
      a.retryAt = Date.now() + 20000;
    }
    return true;
  }
  if (plan.phase !== "implementing") return true;
  if (!plan.continuationId) throw new Error("方案缺少执行凭据，已经暂停实现");
  const continuation = meta.planContinuation;
  if (
    continuation?.id === plan.continuationId &&
    continuation.status === "completed"
  )
    return false;
  if (
    continuation?.id === plan.continuationId &&
    !continuation.recoveryRequired &&
    meta.state === "needs_you"
  )
    return true;
  if (!ctx.d.isLive(sid)) await ctx.d.resume(sid);
  const attempt =
    continuation?.id === plan.continuationId ? continuation.attempt + 1 : 1;
  ctx.d.store.updateMeta(sid, {
    analysisOnly: false,
    planContinuation: {
      id: plan.continuationId,
      attempt,
      status: "pending",
      eventSeq: ctx.d.store.lastSeq(sid),
      recoveryRequired: false,
    },
  });
  const recovery =
    attempt > 1
      ? "\n上一次执行被中断。请先检查当前工作树、提交和已完成操作，接着完成尚未完成的部分，避免重复执行外部操作。\n"
      : "";
  ctx.d.reply(sid, continuationPrompt(plan) + recovery + progressInstruction(a.taskProgressDir));
  return true;
}

/** 工程师提示词模板 + 任务内容。需要方案审核的任务，第一轮只出方案，不改文件。 */
export function buildPrompt(
  title: string,
  body: string,
  planFirst = false,
  instructions?: string | null,
  seed?: SeedRef | null,
): string {
  const template = readFileSync(PROMPT_PATH, "utf8");
  const plan = planFirst
    ? "\n\n## 本轮要求：方案审核\n这个任务需要先经过人工审核方案。本轮请只阅读代码，输出实现方案：要改的文件、改动要点、验证方式、风险。**不要修改任何文件，不要提交**。写完方案即结束本轮；人批准后你会收到“方案已通过”的消息，再开始实现。"
    : "";
  const project = instructions?.trim()
    ? `\n\n## 项目说明（项目负责人维护，对这个项目的所有任务都适用）\n${instructions.trim().slice(0, 8000)}`
    : "";
  const started = seed ? seedInstruction(seed) : "";
  return `${template}${project}${plan}${started}\n\n## 任务\n标题：${title}\n\n${body || "（没有补充说明）"}`;
}

function prBody(ctx: Ctx, a: ActiveSession, report: string | null): string {
  return [
    a.body || "（没有补充说明）",
    "",
    "---",
    `由 Loop 创建 · 任务：${ctx.publicUrl}/tasks/${a.taskId}`,
    report ? `\n### 交付报告\n${report}` : "",
  ].join("\n");
}

async function failLease(
  ctx: Ctx,
  leaseId: string,
  reason: string,
): Promise<void> {
  await ctx.gw.call("POST", `/api/daemon/leases/${leaseId}/fail`, {
    daemonId: ctx.daemonId,
    reason,
  });
}

/** 任务启动失败的连续次数（进程内） */
const startFailures = new Map<string, number>();
const START_GAP_MS = 5000;
let lastStartAt = 0;

/** 代码托管实现：本机检出的 origin 不是 github.com 时按自建 GitLab 处理（git 用 SSH/HTTP，MR 用 REST API）。 */
async function resolveForge(
  ctx: Ctx,
  dir: string | null | undefined,
): Promise<Forge> {
  if (!dir) return ctx.forge;
  const origin = (
    await git(dir, "remote", "get-url", "origin").catch(() => "")
  ).trim();
  const remote = parseRemoteUrl(origin);
  if (!remote || remote.host.toLowerCase() === "github.com") return ctx.forge;
  return new GitLabForge({
    host: remote.host,
    protocol: remote.protocol,
    token: process.env.GITLAB_TOKEN,
  });
}

async function startOrReattach(ctx: Ctx, claim: Claim): Promise<void> {
  const { d, log, active } = ctx;
  const t = claim.task;
  if (!t.githubRepo) {
    log(`任务 ${t.id} 所在项目没有 GitHub 仓库，标记失败`);
    await failLease(
      ctx,
      claim.leaseId,
      "项目没有配置 GitHub 仓库（所有改动都要通过 PR 进入主分支）",
    );
    return;
  }
  // 任务已有会话，但本机没有它的记录（换了机器或本地数据丢失）：不能悄悄另起一个会话，否则会重复工作
  if (t.sessionId && !d.store.getMeta(t.sessionId)) {
    log(
      `任务 ${t.id} 的会话 ${t.sessionId} 在本机没有记录，标记失败，避免重复开始`,
    );
    await failLease(
      ctx,
      claim.leaseId,
      "本机没有该任务会话的记录，需要人工处理",
    );
    return;
  }
  const base = {
    githubRepo: t.githubRepo,
    mainBranch: t.mainRef,
    title: t.title,
    body: t.body,
    pr: t.prNumber && t.prUrl ? { number: t.prNumber, url: t.prUrl } : null,
    retryAt: 0,
    technicalPlan: !!t.technicalPlan?.required,
    delivery: !!t.delivery,
    round: t.round ?? 1,
    taskProgressDir: progressDirectory(ctx.dataDir, claim.leaseId, t.round ?? 1),
  };
  // 本进程已经在管理这个会话（每轮领取都会把自己持有的任务再返回一次）：只更新租约，不重置回传进度
  const known = t.sessionId ? active.get(t.sessionId) : undefined;
  if (known && !known.lost && known.leaseId === claim.leaseId) return;
  if (known) {
    await (known.stopping ?? d.cancel(t.sessionId!, { local: true }).catch(() => undefined));
    active.delete(t.sessionId!);
  }
  // 本机已有这个任务的会话，一律接管它，绝不新开会话（否则同一任务会被做两遍）
  if (t.sessionId && d.store.getMeta(t.sessionId)) {
    const sid = t.sessionId;
    const meta = d.store.getMeta(sid)!;
    if (!meta.humanQuestions) d.store.updateMeta(sid, { humanQuestions: true });
    // 按本机检出的 origin 选代码托管实现（自建 GitLab 用 REST API，其余仍走 gh）
    let forge: Forge;
    try {
      forge = await resolveForge(ctx, meta.repo);
    } catch (e) {
      await failLease(ctx, claim.leaseId, (e as Error).message);
      return;
    }
    // 工作树被清理过（取消/驳回后人又恢复了任务）：先从分支或 PR 记录重建，再恢复会话
    try {
      const r = await restoreWorktree({
        repo: meta.repo,
        wt: { path: meta.cwd, branch: meta.branch, base: meta.base },
        fallbackToBase: !t.prNumber,
        prNumber: () =>
          forge.lastPrNumber({
            githubRepo: t.githubRepo!,
            branch: meta.branch,
            cwd: meta.repo,
          }),
      });
      if (r === "restored")
        log(`已重建任务 ${t.id} 的工作树（${meta.branch}）`);
      if (r === "missing") {
        log(`任务 ${t.id} 的工作树已被清理，且找不到分支或 PR 记录，无法恢复`);
        await failLease(
          ctx,
          claim.leaseId,
          "工作树已被清理，也找不到分支或 PR 记录，无法恢复；请用“重新开始”",
        );
        return;
      }
    } catch (e) {
      const reason = `重建工作树失败：${(e as Error).message.split("\n")[0]}`;
      log(`任务 ${t.id} ${reason}`);
      await failLease(ctx, claim.leaseId, reason);
      return;
    }
    // 发布后继续迭代（第 N+1 轮）：上一轮的 PR 已合并。工作树对齐到最新的主分支，作为这一轮的新基线，
    // 并且不再转发旧会话里过期的事件（否则“已取消”之类的旧状态会把任务打回去）
    let forwarded = -1;
    let title = base.title;
    const round = t.round ?? 1;
    if (round > (meta.round ?? 1)) {
      try {
        await forge.fetch(meta.repo);
        const branch = taskBranch(`${basename(meta.cwd)}-r${round}`);
        const head = await startNewRound(meta.cwd, t.mainRef, branch);
        d.store.updateMeta(sid, { base: head, branch, round, handoffReminderSent: undefined, handoffCheckRetried: undefined, planResultPending: undefined });
        meta.base = head;
        meta.branch = branch;
        forwarded = d.store.read(sid).reduce((m, e) => Math.max(m, e.seq), -1);
        log(
          `任务 ${t.id} 进入第 ${round} 轮：工作树已对齐 origin/${t.mainRef}（${head.slice(0, 8)}）`,
        );
      } catch (e) {
        log(
          `任务 ${t.id} 第 ${round} 轮准备失败：${(e as Error).message.split("\n")[0]}`,
        );
        await failLease(
          ctx,
          claim.leaseId,
          `准备第 ${round} 轮失败：${(e as Error).message.split("\n")[0]}`,
        );
        return;
      }
    }
    if (round > 1) title = `${base.title}（第 ${round} 轮）`;
    if (t.technicalPlan?.phase === "analyzing" && meta.planRound !== round) {
      d.store.updateMeta(sid, { planRound: round, analysisOnly: true });
    }
    if (meta.taskProgressDir !== base.taskProgressDir) {
      if (d.isLive(sid)) await d.cancel(sid, { local: true });
      d.store.updateMeta(sid, { taskProgressDir: base.taskProgressDir });
    }
    try {
      if (!d.isLive(sid)) await d.resume(sid);
    } catch (e) {
      const reason = `恢复原会话失败：${(e as Error).message.split("\n")[0]}`;
      log(`任务 ${t.id} ${reason}`);
      await failLease(ctx, claim.leaseId, reason);
      return;
    }
    active.set(sid, {
      leaseId: claim.leaseId,
      taskId: t.id,
      forwarded,
      inboxAccepted: new Set(),
      lost: false,
      reportedHead: t.stage === "needs_you" ? currentHead(meta.cwd) : null,
      repoDir: meta.repo,
      forge,
      ...base,
      title,
    });
    log(`重新接管任务 ${t.id} 的会话 ${sid}`);
    return;
  }
  let sid: string;
  let repoDir: string;
  let forge: Forge;
  try {
    forge = await resolveForge(ctx, t.repoPath);
    // 确保本机有一份检出（已有路径或在数据目录克隆）并拉取最新。没有起始提交时，worktree 从 origin/<主分支> 建出
    // 多个任务同时启动智能体时错峰（grok 并发冷启动偶发 Internal error）
    const wait = lastStartAt + START_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastStartAt = Date.now();
    repoDir = await forge.ensureCheckout({
      githubRepo: t.githubRepo,
      localPath: t.repoPath,
      dataDir: ctx.dataDir,
    });
    const seed = t.seedBranch && t.seedSha ? { branch: t.seedBranch, headSha: t.seedSha } : null;
    if (seed) await fetchSeedCommit(repoDir, seed.branch, seed.headSha);
    sid = await d.start({
      taskId: t.id,
      analysisOnly: !!t.technicalPlan?.required,
      taskProgressDir: base.taskProgressDir,
      humanQuestions: true,
      round: t.round ?? 1,
      branchName: branchBase(t.id, t.title),
      repo: repoDir,
      agent: t.agent,
      prompt:
        buildPrompt(
          t.title,
          t.body,
          !!t.attributes?.planReview && !t.technicalPlan?.required,
          t.instructions,
          seed,
        ) + (t.technicalPlan?.required ? TECHNICAL_PLAN_INSTRUCTION : "") + progressInstruction(base.taskProgressDir),
      model: t.model,
      effort: t.effort,
      mainRef: `origin/${t.mainRef}`,
      startSha: seed?.headSha,
    });
  } catch (e) {
    // 领取后启动失败：必须回报网关释放租约并标记失败，否则会在租约过期后反复重派（死循环）
    const reason = (e as Error).message.split("\n")[0];
    // 网络等瞬时问题：不立刻判失败。放弃这次领取，租约过期后网关会重新派发；连续 3 次才失败
    const n = (startFailures.get(t.id) ?? 0) + 1;
    startFailures.set(t.id, n);
    if (n < 3) {
      log(`任务 ${t.id} 启动失败（第 ${n} 次，稍后重试）：${reason}`);
      return;
    }
    startFailures.delete(t.id);
    log(`任务 ${t.id} 启动连续失败 ${n} 次：${reason}`);
    await failLease(ctx, claim.leaseId, `连续 ${n} 次启动失败：${reason}`);
    return;
  }
  if (t.technicalPlan?.required)
    d.store.updateMeta(sid, { planRound: t.round ?? 1 });
  active.set(sid, {
    leaseId: claim.leaseId,
    taskId: t.id,
    forwarded: -1,
    inboxAccepted: new Set(),
    lost: false,
    reportedHead: null,
    repoDir,
    forge,
    ...base,
  });
  log(`领取任务 ${t.id}，开始会话 ${sid}（智能体 ${t.agent}）`);
}

/** 发布：同步主分支 → 只合并批准的提交（合并 PR）→ 在主检出目录切到主分支拉最新，开智能体自己发布 → 等人确认结果 */
function startPublish(ctx: Ctx, claim: Claim): void {
  const t = claim.task;
  // 同一任务已经在发布：网关会把仍持有的租约再次返回，这里不重复执行
  if (isPublishing(ctx.publishing, t.id)) return;
  const work = t.sessionId ? ctx.active.get(t.sessionId) : undefined;
  if (t.job === "delivery" && t.sessionId && work && work.leaseId !== claim.leaseId) {
    ctx.active.delete(t.sessionId);
  }
  const lease: PublishLease = {
    leaseId: claim.leaseId,
    taskId: t.id,
    sessionId: t.sessionId,
    forwarded: work?.forwarded ?? (t.sessionId ? ctx.d.store.lastSeq(t.sessionId) : -1),
    lost: false,
    done: false,
    delivery: t.job === "delivery",
  };
  ctx.publishing.set(claim.leaseId, lease);
  ctx.log(t.job === "delivery"
    ? `任务 ${t.id} 进入 ${t.delivery?.stage}`
    : `开始发布任务 ${t.id}（批准的提交 ${t.approvedSha?.slice(0, 8) ?? "无"}）`);
  const run = t.job === "delivery" ? runDelivery(ctx, claim, lease) : runPublish(ctx, claim, lease);
  void run.catch((error: unknown) => {
    ctx.log(`发布流程中断：${String(error)}`);
    return "failed" as const;
  }).then((outcome) => {
    if (work) work.forwarded = Math.max(work.forwarded, lease.forwarded);
    lease.done = true;
    ctx.publishing.delete(claim.leaseId);
    // 已发布或失败：这个任务的工作会话完成使命，停止回传与收件箱轮询。
    // 需要重新审核：工作会话仍在，要继续报告提交（否则重新批准时网关拿不到新提交）。
    if (outcome !== "review_needed" && outcome !== "sync_conflict")
      for (const [sid, a] of ctx.active)
        if (a.taskId === t.id) ctx.active.delete(sid);
  });
}

async function runDelivery(ctx: Ctx, claim: Claim, lease: PublishLease): Promise<"published" | "failed"> {
  const t = claim.task;
  const sid = t.sessionId;
  const delivery = t.delivery;
  if (!delivery || !isDeliveryStage(delivery.stage)) return "failed";
  const stage = delivery.stage;
  const route = `/api/daemon/leases/${claim.leaseId}/delivery`;
  const auth = { daemonId: ctx.daemonId, round: t.round ?? 1, stage };
  const meta = sid ? ctx.d.store.getMeta(sid) : null;
  let step: DeliveryStep;
  try {
    if (!meta || !sid || !t.githubRepo || !delivery.settings) throw new Error("缺少原任务会话、仓库或项目环境设置");
    const forge = await resolveForge(ctx, meta.repo);
    const wt = { path: meta.cwd, branch: meta.branch, base: meta.base };
    step = await advanceDelivery({
      stage, state: delivery.state, settings: delivery.settings, forge, githubRepo: t.githubRepo,
      repoDir: meta.repo, wt, prNumber: t.prNumber, head: t.headSha ?? null, blockedError: delivery.blockedError, active: () => !lease.lost,
      candidates: async () => {
        const result = await ctx.gw.call<{ tasks: (ReleaseTask & { sha: string })[] }>("POST", route, { ...auth, candidates: true });
        if (result.status !== 200) throw new Error("无法读取当前待发布的任务");
        return result.data.tasks;
      },
      reserveRetry: async (retry) => {
        const result = await ctx.gw.call<{ status: "reserved" | "waiting" | "blocked" }>("POST", route, {
          daemonId: auth.daemonId, retry: { ...retry, round: auth.round },
        });
        if (result.status !== 200 || !result.data.status) throw new Error("无法取得共享流水线的重跑名额");
        return result.data.status;
      },
      check: async () => {
        const command = projectCommands(wt.path).test;
        if (!command) return;
        const result = await runShell(command, wt.path, TEST_TIMEOUT_MS);
        if (result.code !== 0 || result.timedOut) throw new Error(`同步 dev 后项目测试失败：${tail(result.output, 1500)}`);
      },
      test: (prompt) => runReportedStage(ctx.d, sid, prompt, PUBLISH_TIMEOUT_MS, () => !lease.lost),
    });
    // 预览返工（测试失败或用户提了意见）：回到开发前把工作树对齐最新 dev。
    // 以状态为准，不看有没有修复说明——用户的意见返工没有说明，原话已经在收件箱里。
    if (step.next === "running" && !step.repairProduction && step.state.previewMerge === null) {
      await forge.fetch(meta.repo);
      if (lease.lost) return "failed";
      const base = await startNewRound(meta.cwd, "dev");
      ctx.d.store.updateMeta(sid, { base, planResultPending: undefined });
      await forge.deleteRemoteBranch({ repoDir: meta.repo, branch: meta.branch });
    }
  } catch (error) {
    const message = delivery.blockedError ?? (error as Error).message.split("\n")[0];
    if (delivery.blockedError || delivery.state.retryDeployment) {
      step = { next: stage, state: delivery.state.retryDeployment ? { retryDeployment: null } : {}, error: message };
    } else {
      ctx.log(`发布流程暂时失败，稍后重试：${message}`);
      step = { next: stage, state: delivery.state, delay: true };
    }
  }
  await lease.forwarding?.catch(() => undefined);
  await forwardPublishEvents(ctx, lease).catch(() => undefined);
  if (lease.lost) return "failed";
  const response = await ctx.gw.call("POST", route, { ...auth, ...step });
  if (response.status !== 200) throw new Error(`交付进度回传失败（${response.status}）`);
  if (step.next === "published" && sid) await ctx.d.cancel(sid, { local: true }).catch(() => undefined);
  return "published";
}

function forwardPublishEvents(ctx: Ctx, lease: PublishLease): Promise<void> {
  if (!lease.sessionId || lease.done || lease.lost) return Promise.resolve();
  lease.forwarding ??= forwardEvents(ctx, lease.sessionId, lease).finally(() => {
    lease.forwarding = undefined;
  });
  return lease.forwarding;
}

function isPublishing(
  publishing: Map<string, PublishLease>,
  taskId: string,
): boolean {
  for (const p of publishing.values())
    if (p.taskId === taskId && !p.done) return true;
  return false;
}

async function complete(
  ctx: Ctx,
  leaseId: string,
  outcome: "published" | "agent_done" | "failed" | "review_needed" | "sync_conflict",
  output: string,
): Promise<void> {
  const r = await ctx.gw.call(
    "POST",
    `/api/daemon/leases/${leaseId}/complete`,
    { daemonId: ctx.daemonId, outcome, output },
  );
  ctx.log(
    `发布结果回传（${outcome}）：${r.status === 200 ? "已记录" : `失败 ${r.status}`}`,
  );
}

async function drainPublishMessages(ctx: Ctx, sid: string): Promise<string> {
  const r = await ctx.gw
    .call<{ items?: { id: number; kind: string; body: string | null }[] }>(
      "GET",
      `/api/daemon/sessions/${sid}/inbox?after=0&mode=publish`,
    )
    .catch(() => ({ status: 0, data: {} as { items?: { id: number; kind: string; body: string | null }[] } }));
  const notes: string[] = [];
  for (const item of r.data.items ?? []) {
    if (item.kind === "message" && item.body?.trim())
      notes.push(item.body.trim());
    await ctx.gw
      .call("POST", `/api/daemon/inbox/${item.id}/ack`)
      .catch(() => undefined);
  }
  return notes.join("\n\n");
}

async function runPublish(
  ctx: Ctx,
  claim: Claim,
  lease: PublishLease,
): Promise<"published" | "agent_done" | "failed" | "review_needed" | "sync_conflict"> {
  const { d } = ctx;
  const t = claim.task;
  const fail = async (msg: string) => {
    await complete(ctx, claim.leaseId, "failed", msg);
    return "failed" as const;
  };
  const approved = t.approvedSha ?? t.mergeSha;
  if (!approved) return fail("没有批准的提交，也没有已记录的合并提交");
  if (!t.githubRepo) return fail("任务没有配置代码仓库，无法发布");
  if (!t.prNumber && !t.mergeSha)
    return fail("任务没有 PR，也没有已记录的合并提交，无法发布");
  const meta = t.sessionId ? d.store.getMeta(t.sessionId) : null;
  if (!meta) return fail("本机没有该任务的工作树记录，无法发布");
  const wt: Worktree = { path: meta.cwd, branch: meta.branch, base: meta.base };
  const repoDir = meta.repo;
  let forge: Forge;
  try {
    forge = await resolveForge(ctx, repoDir);
  } catch (e) {
    return fail((e as Error).message);
  }

  // 1. 同步主分支并合并 PR：提交变了就回到待审核；只合并批准的那个提交。
  // 如果 PR 信息已经在恢复时被清掉，但合并提交有记录，就直接复用那条记录，不再要求创建 PR。
  let merged: Awaited<ReturnType<typeof syncAndMerge>>;
  if (!t.prNumber) {
    try {
      await forge.fetch(repoDir);
    } catch (e) {
      return fail(`读取主分支失败：${(e as Error).message.split("\n")[0]}`);
    }
    merged = { outcome: "merged", mergeSha: t.mergeSha! };
  } else {
    try {
      merged = await syncAndMerge({
        forge,
        githubRepo: t.githubRepo,
        repoDir,
        wt,
        mainBranch: t.mainRef,
        prNumber: t.prNumber,
        approvedSha: approved,
      });
    } catch (e) {
      return fail(`合并流程出错：${(e as Error).message.split("\n")[0]}`);
    }
  }
  if (merged.outcome === "sync_conflict") {
    await complete(ctx, claim.leaseId, "sync_conflict", merged.detail);
    return "sync_conflict";
  }
  if (merged.outcome === "review_needed") {
    await complete(ctx, claim.leaseId, "review_needed", merged.detail);
    return "review_needed";
  }
  if (merged.outcome === "failed") return fail(merged.detail);

  // 合并检查点：先让网关记下合并提交。即使随后守护进程重启、发布会话丢失，
  // 任务详情仍能知道代码已经进主分支，恢复时走“重试发布”而不是重新创建 PR。
  const checkpoint = await ctx.gw
    .call("POST", `/api/daemon/leases/${claim.leaseId}/merged`, {
      daemonId: ctx.daemonId,
      mergeSha: merged.mergeSha,
    })
    .catch(() => ({ status: 0, data: {} }));
  if (checkpoint.status === 409 || lease.lost) return "failed";
  if (checkpoint.status !== 200)
    ctx.log(`记录合并提交失败（${checkpoint.status}），继续发布`);

  // 2. 工作树同步到合并后的主分支，对原来的会话发“开始发布”，同一个智能体按 AGENTS.md 自己发布；成败交给人确认
  const sid = t.sessionId!;
  let result: "published" | "agent_done" | "failed";
  let output: string;
  try {
    await syncToMergedMain(wt, t.mainRef, merged.mergeSha);
    const target = currentHead(wt.path);
    if (!target) return fail("发布目标工作树没有有效的 HEAD");
    const note = await drainPublishMessages(ctx, sid);
    const prompt = `${publishPrompt(target, t.mainRef, merged.mergeSha)}${note ? `\n\n## 用户补充的发布要求\n${note}` : ""}`;
    const report = await runReportedStage(d, sid, prompt, PUBLISH_TIMEOUT_MS, () => !lease.lost, "publish");
    result = report.verdict === "passed" ? "published" : report.verdict === "failed" ? "failed" : "agent_done";
    output = report.output;
  } catch (e) {
    if (e instanceof PublishUnavailableError) {
      // 守护进程重启后会话会变成 crashed/needs_you；这是“发布被中断”，不是代码或部署失败。
      result = "agent_done";
      output = e.message;
    } else {
      result = "failed";
      output = `PR 已合并（${merged.mergeSha.slice(0, 8)}），但发布没有完成：${(e as Error).message.split("\n")[0]}`;
    }
  }
  // 发布会话的最后几条事件要先回传，再收尾（工作树保留，供人查看和确认）
  await lease.forwarding?.catch(() => undefined);
  await forwardPublishEvents(ctx, lease).catch(() => undefined);
  await d.cancel(sid, { local: true }).catch(() => undefined);
  if (lease.lost) return "failed";
  // 代码已经进了主分支：远端分支可以删（本地工作树保留，供人查看）
  await forge
    .deleteRemoteBranch({ repoDir, branch: wt.branch })
    .catch(() => undefined);
  await complete(ctx, claim.leaseId, result, output);
  return result;
}

async function deliver(
  d: LoopDaemon,
  sid: string,
  item: {
    id?: number;
    kind: "message" | "decision";
    body: string | null;
    requestId: string | null;
    optionId: string | null;
  },
  log: (m: string) => void,
  taskProgressDir: string,
): Promise<boolean> {
  try {
    if (item.kind === "decision") {
      if (item.requestId) d.answer(sid, item.requestId, item.optionId!);
      else {
        // resolveNeedsYou 需要会话是 live 的；重启后会话可能没有恢复，先确保它运行起来。
        if (!d.isLive(sid)) await d.resume(sid);
        await d.resolveNeedsYou(sid, item.optionId!);
      }
    } else {
      if (!d.isLive(sid)) await d.resume(sid);
      if (!d.canStartInboxTurn(sid)) return false;
      if (item.requestId && item.id != null) return d.replyToQuestion(sid, item.id, item.requestId, item.body ?? "", item.optionId === "resolved");
      const meta = d.store.getMeta(sid);
      if (meta?.humanQuestion?.round === (meta?.round ?? 1)) return false;
      d.reply(sid, (item.body ?? "") + progressInstruction(taskProgressDir));
    }
    return true;
  } catch (e) {
    log(`投递回复失败（会话 ${sid}）：${(e as Error).message}`);
    // 过期的权限请求无法重答，普通消息仍留在收件箱。
    return item.kind === "decision";
  }
}

function markLost(
  d: LoopDaemon,
  sid: string,
  a: Pick<ActiveSession, "taskId" | "lost" | "stopping">,
  log: (m: string) => void,
): void {
  if (a.lost) return;
  a.lost = true;
  log(`任务 ${a.taskId} 的租约已被网关收回，停止写入会话 ${sid}`);
  a.stopping = d.cancel(sid, { local: true }).catch(() => undefined);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((r) => {
    const t = setTimeout(r, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      r();
    });
  });
}

/** 机器 ID：LOOPD_MACHINE_ID，其次 LOOPD_DAEMON_ID（旧名），默认取主机名并规整为小写字母数字与连字符 */
export function defaultDaemonId(): string {
  return machineIdFrom(
    process.env.LOOPD_MACHINE_ID ?? process.env.LOOPD_DAEMON_ID ?? hostname(),
  );
}

export function machineIdFrom(raw: string): string {
  const id = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, 64);
  return id || "machine";
}
