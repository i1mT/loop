"use client";
import { type ReactNode } from "react";
import { type DeliveryRecovery } from "@loop/core";
import { PipelineRun } from "@/components/task/delivery-card.tsx";
import { useTaskCtx } from "@/components/task/task-context.tsx";
import { Badge } from "@/components/coss/controls/badge";
import { shortSha } from "@/lib/format.ts";

const RECOVERY_LABEL = { retry: "重跑流水线", repair: "交给原会话修复", blocked: "需要处理", feedback: "按你的意见修改" } as const;

function ReportSection({ title, status, children }: { title: string; status?: ReactNode; children: ReactNode }) {
  return (
    <section className="grid min-w-0 gap-3 py-5 first:pt-0 sm:py-6 sm:first:pt-0">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-base font-semibold">{title}</h3>
        {status}
      </div>
      {children}
    </section>
  );
}

function ReportText({ children }: { children: string }) {
  return <p className="whitespace-pre-wrap text-sm leading-6 text-ink [overflow-wrap:anywhere]">{children}</p>;
}

function RecoveryHistory({ items }: { items: DeliveryRecovery[] }) {
  return (
    <ol className="grid min-w-0 divide-y divide-line">
      {items.map((item, index) => (
        <li key={`${item.sha}:${index}`} className="grid min-w-0 gap-1 py-3 first:pt-0 last:pb-0">
          <h4 className="text-xs font-medium">{item.environment === "preview" ? "预览" : "生产"} · {RECOVERY_LABEL[item.action]} · <span className="num">{shortSha(item.sha)}</span></h4>
          <ReportText>{item.reason}</ReportText>
        </li>
      ))}
    </ol>
  );
}

export default function DeliveryReportPage() {
  const { data: { task, delivery } } = useTaskCtx();
  const state = delivery?.state;
  const previousProduction = delivery?.previousProduction;
  const latestError = task.error?.trim();
  const hasPreview = state?.previewMerge || state?.previewRun || state?.previewResult;
  const hasProduction = state?.productionMerge || state?.productionRun || state?.productionResult;
  const errorMatchesResult = [state?.previewResult, state?.productionResult].some((result) => result?.trim() === latestError);
  const showIssue = latestError && !errorMatchesResult;
  const recovery = state?.recovery ?? [];

  return (
    <div className="mx-auto w-full min-w-0 max-w-3xl pt-5 sm:pt-6">
      <h2 className="sr-only">交付报告</h2>
      <div className="divide-y divide-line">
        {showIssue && <ReportSection title="当前问题" status={<Badge variant="error">需要处理</Badge>}>
          <ReportText>{latestError}</ReportText>
        </ReportSection>}
        {hasProduction && <ReportSection title="生产环境回归" status={state.productionResult && (
          <Badge variant={task.stage === "published" ? "success" : task.stage === "production_test" && task.error ? "error" : "secondary"}>
            {task.stage === "published" ? "通过" : task.stage === "production_test" && task.error ? "未通过" : "已记录"}
          </Badge>
        )}>
          {(state.productionMerge || state.productionRun) && <PipelineRun label="生产部署" run={state.productionRun} sha={state.productionSha ?? state.productionMerge} />}
          {state.productionResult && <ReportText>{state.productionResult}</ReportText>}
        </ReportSection>}
        {hasPreview && <ReportSection title="预览环境测试" status={state.previewResult && (
          <Badge variant={state.previewPassed ? "success" : "error"}>{state.previewPassed ? "通过" : "未通过"}</Badge>
        )}>
          {(state.previewMerge || state.previewRun) && <PipelineRun label="预览部署" run={state.previewRun} sha={state.previewSha ?? state.previewMerge ?? undefined} />}
          {state.previewResult && <ReportText>{state.previewResult}</ReportText>}
        </ReportSection>}
        {!!recovery.length && <ReportSection title="恢复记录"><RecoveryHistory items={recovery} /></ReportSection>}
        {previousProduction && <ReportSection title={`第 ${previousProduction.round} 轮生产记录`}>
          <PipelineRun label="生产部署" run={previousProduction.run} sha={previousProduction.sha} />
          {previousProduction.result && <ReportText>{previousProduction.result}</ReportText>}
          {!!previousProduction.recovery?.length && <RecoveryHistory items={previousProduction.recovery} />}
        </ReportSection>}
        {!showIssue && !hasProduction && !hasPreview && !recovery.length && !previousProduction && (
          <p className="text-sm text-ink-2">当前还没有部署或测试报告。</p>
        )}
      </div>
    </div>
  );
}
