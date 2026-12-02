"use client";
import { ArrowUpRight, CircleAlert } from "lucide-react";
import { useState } from "react";
import Link from "next/link";
import { isDeliveryStage, type DeliveryState, type DeploymentRun, type ReleaseRequest } from "@loop/core";
import { DeliveryRetry } from "@/components/task/delivery-retry.tsx";
import type { DeliveryRetry as RetryAction } from "@/lib/delivery.ts";
import { Button, LinkButton } from "@/components/ui/button.tsx";
import { Dialog } from "@/components/ui/dialog.tsx";
import { Card } from "@/components/ui/page-header.tsx";
import { InlineError } from "@/components/ui/states.tsx";
import { ApiError, apiPost } from "@/lib/client-api.ts";
import { shortSha } from "@/lib/format.ts";
import { stageInfo } from "@/lib/status.ts";
import type { TaskItem } from "@/lib/types.ts";

const RUN_LABEL = { pending: "运行中", success: "成功", failed: "失败", cancelled: "已取消", skipped: "已跳过" } as const;

export function PipelineRun({ label, run, sha }: { label: string; run?: DeploymentRun | null; sha?: string }) {
  return <div className="flex flex-wrap items-baseline justify-between gap-x-2 text-[13px]">
    <span className="text-ink-2">{label}{sha ? ` · ${shortSha(sha)}` : ""}</span>
    {run ? <a href={run.url} className="font-medium underline underline-offset-2" target="_blank" rel="noreferrer">{RUN_LABEL[run.status]}</a> : <span className="text-ink-3">等待流水线</span>}
  </div>;
}

const VERIFY_LABEL = { passed: "预览通过", pending: "待验证", repairing: "修复中", failed: "验证失败" } as const;

type PreviousProduction = { round: number; sha: string; result: string | null; run: DeliveryState["productionRun"]; recovery: DeliveryState["recovery"] };

export function DeliveryCard({ task, state, canOperate, previousProduction, retry, reload }: { task: TaskItem; state: DeliveryState; canOperate: boolean; previousProduction?: PreviousProduction | null; retry?: RetryAction | null; reload: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reviewing, setReviewing] = useState<ReleaseRequest | null>(null);
  const recovering = task.stage === "running" && (!!state.recovery?.length || !!previousProduction);
  // 用户的修改意见已经记下、执行机还没取走：这时不能再合并，否则意见和合并撞车。
  const feedbackPending = !!state.feedbackRequest;
  if (!isDeliveryStage(task.stage) && task.stage !== "published" && !recovering && !retry) return null;
  const release = state.release;
  const preview = state.previewResult;
  const production = state.productionResult;
  async function merge(batch: ReleaseRequest) {
    setBusy(true);
    setError(null);
    try {
      await apiPost(`/api/tasks/${task.id}/delivery`, { action: "merge", head: batch.head, number: batch.number, tasks: batch.tasks });
      setReviewing(null);
      reload();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "操作失败");
    } finally {
      setBusy(false);
    }
  }
  const reviewStale = !!reviewing && (task.stage !== "production_review" || JSON.stringify(reviewing) !== JSON.stringify(release));
  return <Card className="grid min-w-0 gap-3 p-4">
    <h2 className="text-[15px] font-semibold">{recovering ? "正在修复验证问题" : task.stage === "published" ? "部署与测试结果" : stageInfo(task.stage).label}</h2>
    {task.stage === "production_review" && !release && !task.error && <p className="text-[13px] text-ink-2">预览测试已通过，正在准备生产 PR/MR。</p>}
    {feedbackPending && <p className="rounded-control bg-signal-soft p-2.5 text-[13px] text-ink-2">已收到你的修改意见，正在回到开发。改完会重新部署预览，再等你确认合入 main。</p>}
    {(state.previewMerge || task.stage === "preview_deploy") && <PipelineRun label="预览部署" run={state.previewRun} sha={state.previewSha ?? state.previewMerge ?? undefined} />}
    {release && <div className="grid gap-2 border-t border-line pt-3">
      <div className="flex flex-wrap items-center gap-2">
        <LinkButton href={release.url} external size="sm">dev → main #{release.number}</LinkButton>
        <span className="num text-xs text-ink-2">{shortSha(release.head)}</span>
      </div>
      <p className="text-xs text-ink-2">{release.tasks.length} 个 Loop 任务随此提交发布</p>
      {canOperate && task.stage === "production_review" && !state.productionMerge && <Button size="sm" variant="primary" disabled={feedbackPending} onClick={() => { setError(null); setReviewing(release); }}>查看发布批次</Button>}
    </div>}
    {state.productionMerge && <PipelineRun label="生产部署" run={state.productionRun} sha={state.productionSha ?? state.productionMerge} />}
    {preview && <p className="text-xs text-ink-2">预览测试 · {state.previewPassed ? "通过" : "未通过"}</p>}
    {production && <p className="text-xs text-ink-2">生产回归 · {task.stage === "published" ? "通过" : task.error ? "未通过" : "已记录"}</p>}
    {task.error && <div className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-2 rounded-control bg-bad-soft p-2.5 text-xs text-bad">
      <CircleAlert className="mt-0.5 size-4" aria-hidden />
      <p className="line-clamp-2 [overflow-wrap:anywhere]">{task.error}</p>
    </div>}
    {!reviewing && error && <InlineError>{error}</InlineError>}
    {retry && <DeliveryRetry taskId={task.id} retry={retry} reload={reload} />}
    <div className="flex flex-wrap gap-2">
      <LinkButton href={`/tasks/${task.id}/delivery`} size="sm" variant="ghost">查看交付报告 <ArrowUpRight className="size-3.5" aria-hidden /></LinkButton>
    </div>
    <Dialog open={canOperate && !!reviewing} onOpenChange={(open) => { if (!open && !busy) setReviewing(null); }} title="确认生产发布" description="合并 dev 到 main 会发布此提交包含的所有改动。">
      {reviewing && <div className="grid gap-4">
        <div className="flex items-center justify-between gap-3 rounded-control bg-sunken px-3 py-2 text-[13px]">
          <LinkButton href={reviewing.url} external size="sm">PR/MR #{reviewing.number}</LinkButton>
          <span className="num text-ink-2" title={reviewing.head}>{shortSha(reviewing.head)}</span>
        </div>
        <ul className="divide-y divide-line rounded-control border border-line">
          {reviewing.tasks.map((item) => <li key={`${item.id}:${item.round}`} className="flex items-center justify-between gap-3 px-3 py-2.5 text-[13px]">
            <Link href={`/tasks/${item.id}`} className="min-w-0 [overflow-wrap:anywhere] underline underline-offset-2">{item.title}</Link>
            <span className={item.verification === "passed" ? "shrink-0 text-ok" : "shrink-0 text-warn"} title={item.testedSha ?? undefined}>{VERIFY_LABEL[item.verification ?? "pending"]}</span>
          </li>)}
          {!reviewing.tasks.length && <li className="px-3 py-2.5 text-[13px] text-ink-2">该提交没有关联的 Loop 任务。</li>}
        </ul>
        {reviewStale && <InlineError>待合并提交或验证状态已变化，请重新打开确认。</InlineError>}
        {error && <InlineError>{error}</InlineError>}
        <div className="flex justify-end gap-2"><Button disabled={busy} onClick={() => setReviewing(null)}>取消</Button><Button variant="primary" loading={busy} disabled={reviewStale} onClick={() => void merge(reviewing)}>合并到 main</Button></div>
      </div>}
    </Dialog>
  </Card>;
}
