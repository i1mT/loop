import { Activity, Monitor, Workflow } from "lucide-react";
import Link from "next/link";
import { AgentName } from "@/components/agent/agent-icon.tsx";
import { Card } from "@/components/coss/layout/card";
import { listedTaskStageInfo, taskPhase } from "@/lib/status.ts";
import type { TaskItem } from "@/lib/types.ts";
import { TaskStatusPill } from "./task-status-pill.tsx";

export function TaskActivity({ activeTasks }: { activeTasks: TaskItem[] }) {
  const groups = new Map<string, TaskItem[]>();
  for (const task of activeTasks) {
    const worker = task.deployment_pending ? "pipeline" : task.agent;
    const assigned = groups.get(worker) ?? [];
    assigned.push(task);
    groups.set(worker, assigned);
  }

  return (
    <section aria-labelledby="overview-execution" className="min-w-0">
      <h2 id="overview-execution" className="mb-3 flex items-center gap-2 text-sm font-semibold">
        <Activity aria-hidden className="size-4 text-primary" />执行现场
      </h2>
      {groups.size ? (
        <ul aria-label="正在执行的任务" className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {[...groups].sort(([a], [b]) => a.localeCompare(b)).map(([worker, assigned]) => (
            <Card key={worker} render={<li />} className="min-w-0 px-4 py-3">
              <h3 className="mb-1 flex items-center gap-2 text-[13px] font-semibold">
                {worker === "pipeline" ? (
                  <span className="inline-flex items-center gap-1.5"><Workflow aria-hidden className="size-3.5" />部署流水线</span>
                ) : <AgentName kind={worker} size={15} />}
                <span className="num ml-auto text-xs text-muted-foreground" aria-label={`${assigned.length} 个任务`}>{assigned.length}</span>
                <span className="task-worker-meter" aria-hidden><i /><i /><i /></span>
              </h3>
              <ul className="divide-y divide-line">
                {assigned.slice(0, 3).map((task) => {
                  const info = listedTaskStageInfo(task);
                  const phase = taskPhase(task.stage, task.plan_phase);
                  return (
                    <li key={task.id}>
                      <Link href={`/tasks/${task.id}`} title={task.title} className="group -mx-1 grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 rounded-md px-1 py-2 hover:bg-accent">
                        <span className="min-w-0">
                          <span className="block truncate text-[13px] font-medium group-hover:underline">{task.title}</span>
                          <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[11px] text-muted-foreground">
                            {worker !== "pipeline" && task.machine_name && <>
                              <Monitor className="size-3 shrink-0" aria-hidden /><span className="truncate">{task.machine_name}</span><span aria-hidden>·</span>
                            </>}
                            <span className="truncate">{task.project_name}</span>
                          </span>
                        </span>
                        <TaskStatusPill key={info.label} info={info} phase={phase} running />
                      </Link>
                    </li>
                  );
                })}
              </ul>
              {assigned.length > 3 && <Link href="/" className="mt-1 self-start text-xs text-muted-foreground hover:underline">另有 {assigned.length - 3} 个任务正在执行</Link>}
            </Card>
          ))}
        </ul>
      ) : <p className="py-2 text-sm text-muted-foreground">当前没有任务正在执行</p>}
    </section>
  );
}
