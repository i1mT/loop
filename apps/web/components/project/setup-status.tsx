"use client";
import { useState } from "react";
import { Button } from "@/components/ui/button.tsx";
import { Card } from "@/components/ui/page-header.tsx";
import { StatusPill } from "@/components/ui/badge.tsx";
import { ApiError, apiPost, mutate } from "@/lib/client-api.ts";
import { projectSetup } from "@/lib/project-setup.ts";
import type { MachineItem, ProjectItem } from "@/lib/types.ts";

export function SetupStatus({ project, machines, compact = false }: { project: ProjectItem; machines: MachineItem[]; compact?: boolean }) {
  const view = projectSetup(project, machines);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (compact) {
    return <StatusPill tone={view.ready ? "ok" : view.pending ? "live" : "warn"}>{view.ready ? "可以开始" : view.pending ? "正在检查" : "设置未完成"}</StatusPill>;
  }
  return (
    <Card>
      <div className="flex items-center justify-between gap-3 border-b border-line px-4 py-3">
        <h2 className="text-[15px] font-semibold">{view.ready ? "项目可以开始接任务" : "项目还没准备好"}</h2>
        <Button
          loading={busy}
          onClick={() => {
            setBusy(true);
            setError(null);
            void apiPost(`/api/projects/${project.id}/setup`, {}).then(() => mutate("/api/projects")).catch((err: unknown) => {
              setError(err instanceof ApiError ? err.message : "没能重新检查");
            }).finally(() => setBusy(false));
          }}
        >
          重新检查
        </Button>
      </div>
      <ul className="grid gap-2 p-4 sm:grid-cols-2">
        {view.items.map((item) => (
          <li key={item.id} className="flex items-start gap-2 text-sm">
            <StatusPill tone={item.ok ? "ok" : item.pending ? "live" : "bad"}>{item.ok ? "通过" : item.pending ? "检查中" : "未通过"}</StatusPill>
            <span>
              <span className="font-medium">{item.label}</span>
              <span className="mt-0.5 block text-[13px] text-ink-2">{item.detail}</span>
            </span>
          </li>
        ))}
      </ul>
      {error ? <p className="px-4 pb-4 text-sm text-bad">{error}</p> : null}
    </Card>
  );
}
