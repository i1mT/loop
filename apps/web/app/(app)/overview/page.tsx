"use client";
import { Activity, CircleCheck, CirclePause, ListChecks, Monitor } from "lucide-react";
import Link from "next/link";
import { TaskActivity } from "@/components/task-list/task-activity.tsx";
import { TaskPhaseIcon, TaskStatusPill } from "@/components/task-list/task-status-pill.tsx";
import { Badge } from "@/components/coss/controls/badge";
import { Card } from "@/components/coss/layout/card";
import { LinkButton } from "@/components/ui/button.tsx";
import { PageHeader } from "@/components/ui/page-header.tsx";
import { ErrorState, RowsSkeleton } from "@/components/ui/states.tsx";
import { useApi } from "@/lib/client-api.ts";
import { DELIVERY_PIPELINE, isTaskExecuting, listedTaskStageInfo, taskPhase, taskStageInfo } from "@/lib/status.ts";
import type { MachineItem, TaskItem } from "@/lib/types.ts";

export default function OverviewPage() {
  const tasksApi = useApi<{ tasks: TaskItem[] }>("/api/tasks", { poll: 5000 });
  const machinesApi = useApi<{ machines: MachineItem[] }>("/api/machines", { poll: 10000 });
  const tasks = tasksApi.data?.tasks ?? [];
  const machines = machinesApi.data?.machines ?? [];
  const active = tasks.filter(isTaskExecuting);
  const attention = tasks.filter((task) => {
    const { group } = taskStageInfo(task);
    return group === "attention" || group === "review";
  }).sort((a, b) => Number(taskStageInfo(b).tone === "bad") - Number(taskStageInfo(a).tone === "bad") || b.updated_at - a.updated_at);
  const waiting = tasks.filter((task) => taskStageInfo(task).group === "active" && !isTaskExecuting(task));
  const done = tasks.filter((task) => task.stage === "published");
  const online = machines.filter((machine) => machine.online).length;
  const inProgress = [...active, ...waiting, ...attention];
  const stages = DELIVERY_PIPELINE.map(({ label, phase }) => {
    const contains = (task: TaskItem) => {
      const current = taskPhase(task.stage, task.plan_phase);
      return current === phase || (phase === "develop" && current === "review");
    };
    return { label, phase, count: inProgress.filter(contains).length, running: active.some(contains) };
  });
  const busiestStage = Math.max(1, ...stages.map(({ count }) => count));
  const metrics = [
    { label: "正在执行", value: active.length, icon: Activity, style: "bg-violet-100 text-violet-700" },
    { label: "等待执行", value: waiting.length, icon: CirclePause, style: "bg-blue-100 text-blue-700" },
    { label: "需要处理", value: attention.length, icon: ListChecks, style: "bg-orange-100 text-orange-800" },
    { label: "已发布", value: done.length, icon: CircleCheck, style: "bg-emerald-100 text-emerald-800" },
  ];

  return (
    <>
      <PageHeader title="总览" actions={<>
        {tasksApi.data && !tasksApi.error && <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"><span className="task-agent-beacon" aria-hidden />自动刷新</span>}
        <LinkButton href="/">查看任务</LinkButton>
      </>} />
      {tasksApi.loading ? <RowsSkeleton rows={4} /> : tasksApi.error && !tasksApi.data ? (
        <ErrorState message={tasksApi.error.message} onRetry={tasksApi.reload} />
      ) : (
        <div className="grid gap-4 pb-4 sm:gap-5">
          {tasksApi.error && <p role="status" className="text-xs text-warn">暂时无法刷新任务，正在显示上次收到的数据。</p>}
          <dl aria-label="当前任务统计" className="grid grid-cols-2 gap-3 md:grid-cols-4">
            {metrics.map(({ label, value, icon: Icon, style }) => (
              <Card key={label} className="min-w-0 flex-row items-center gap-3 p-3 sm:p-4">
                <span className={`grid size-9 shrink-0 place-items-center rounded-lg ${style}`}><Icon className="size-4" aria-hidden /></span>
                <div className="min-w-0">
                  <dt className="text-xs text-muted-foreground">{label}</dt>
                  <dd key={value} className="num task-count-change text-[1.75rem] leading-tight font-semibold">{value}</dd>
                </div>
              </Card>
            ))}
          </dl>
          <TaskActivity activeTasks={active} />
          <Card render={<section />} aria-labelledby="stage-distribution" className="min-w-0 p-4 sm:p-5">
            <h2 id="stage-distribution" className="mb-4 text-sm font-semibold">未完成任务的阶段分布</h2>
            <ol className="grid grid-cols-2 gap-x-5 gap-y-4 sm:grid-cols-4 xl:grid-cols-7">
              {stages.map(({ label, phase, count, running }) => (
                <li key={phase} data-task-phase={phase} className="grid min-w-0 gap-2 text-xs">
                  <div className="flex items-center gap-2">
                    <span className="task-pipeline-label grid size-5 shrink-0 place-items-center"><TaskPhaseIcon phase={phase} running={running} /></span>
                    <span className="min-w-0 flex-1">{label}</span>
                    <span key={count} className="num task-count-change font-semibold">{count}</span>
                  </div>
                  <div className="h-1 overflow-hidden rounded-full bg-muted" aria-hidden>
                    <div className="h-full rounded-full [background:var(--phase-ink)] opacity-45 motion-safe:transition-[width]" style={{ width: `${count / busiestStage * 100}%` }} />
                  </div>
                </li>
              ))}
            </ol>
          </Card>
          <div className="grid items-start gap-4 sm:gap-5 md:grid-cols-2">
            <Card render={<section />} aria-labelledby="needs-attention" className="min-w-0 p-4 sm:p-5">
              <div className="mb-2 flex items-center justify-between gap-2">
                <h2 id="needs-attention" className="text-sm font-semibold">需要处理</h2>
                {attention.length > 5 && <Link href="/" className="text-xs text-muted-foreground hover:underline">查看全部任务</Link>}
              </div>
              {attention.length ? <ul className="divide-y">
                {attention.slice(0, 5).map((task) => <li key={task.id}>
                  <Link href={`/tasks/${task.id}`} className="flex items-center gap-2 rounded-md py-2 hover:bg-accent">
                    <span className="min-w-0 flex-1 truncate text-xs" title={task.title}>{task.title}</span>
                    <TaskStatusPill info={listedTaskStageInfo(task)} phase={taskPhase(task.stage, task.plan_phase)} />
                  </Link>
                </li>)}
              </ul> : <p className="py-2 text-xs text-muted-foreground">当前没有待处理任务</p>}
            </Card>
            <Card render={<section />} aria-labelledby="overview-machines" className="min-w-0 p-4 sm:p-5">
              <div className="mb-2 flex items-center justify-between gap-2">
                <h2 id="overview-machines" className="flex items-center gap-1.5 text-sm font-semibold"><Monitor className="size-4" aria-hidden />执行机器</h2>
                {machinesApi.data && !machinesApi.error && <span className="text-xs text-muted-foreground"><span className="num">{online}/{machines.length}</span> 在线</span>}
              </div>
              {machinesApi.loading ? <RowsSkeleton rows={1} /> : machinesApi.error ? (
                <p role="status" className="py-2 text-xs text-warn">暂时无法读取机器状态</p>
              ) : machines.length ? (
                <ul className="divide-y">
                  {machines.slice(0, 5).map((machine) => <li key={machine.id}>
                    <Link href={`/machines/${machine.id}`} className="flex items-center gap-2 rounded-md py-2 hover:bg-accent">
                      <span className="min-w-0 flex-1 truncate text-xs">{machine.name}</span>
                      <Badge variant={machine.online ? "success" : "secondary"}>{machine.online ? "在线" : "离线"}</Badge>
                    </Link>
                  </li>)}
                </ul>
              ) : <p className="py-2 text-xs text-muted-foreground">当前空间暂无执行机器</p>}
              {machines.length > 5 && !machinesApi.error && <Link href="/machines" className="mt-2 self-start text-xs text-muted-foreground hover:underline">查看全部机器</Link>}
            </Card>
          </div>
        </div>
      )}
    </>
  );
}
