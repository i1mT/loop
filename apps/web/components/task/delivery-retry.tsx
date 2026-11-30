"use client";
import { RotateCw } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button.tsx";
import { useToast } from "@/components/ui/toast.tsx";
import { ApiError, apiPost, mutate } from "@/lib/client-api.ts";
import type { DeliveryRetry as RetryAction } from "@/lib/delivery.ts";
import { shortSha } from "@/lib/format.ts";

export function DeliveryRetry({ taskId, retry, reload }: { taskId: string; retry: RetryAction; reload: () => void }) {
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const resume = retry.action === "resume-production";

  async function submit() {
    setBusy(true);
    try {
      await apiPost(`/api/tasks/${taskId}/delivery`, retry);
      mutate("/api/tasks");
      reload();
      toast("ok", resume ? "已安排继续生产部署" : "已安排重试当前步骤");
    } catch (error) {
      toast("error", error instanceof ApiError ? error.message : "操作失败，请重试");
    } finally {
      setBusy(false);
    }
  }

  return <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
    <Button size="sm" loading={busy} onClick={() => void submit()}>
      {!busy && <RotateCw className="size-3.5" aria-hidden />}
      {resume ? "继续生产部署" : "重试当前步骤"}
    </Button>
    {resume && <p className="text-xs text-ink-2">继续部署已合入 main 的版本 <span className="num">{shortSha(retry.sha)}</span>，成功后执行生产回归。</p>}
  </div>;
}
