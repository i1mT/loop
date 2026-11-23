"use client";
import { AlertTriangle, Inbox } from "lucide-react";
import type { ReactNode } from "react";
import { Alert, AlertDescription } from "@/components/coss/layout/alert";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/coss/layout/empty";
import { Skeleton as CossSkeleton } from "@/components/coss/layout/skeleton";
import { Button } from "./button.tsx";

export function Skeleton({ className }: { className?: string }) {
  return <CossSkeleton className={className} aria-hidden />;
}

export function RowsSkeleton({ rows = 6 }: { rows?: number }) {
  return (
    <div className="grid gap-px" role="status" aria-label="加载中">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex items-center gap-4 px-4 py-3.5">
          <Skeleton className="h-5 w-16" />
          <Skeleton className="h-4 flex-1 max-w-sm" />
          <Skeleton className="hidden h-4 w-24 sm:block" />
          <Skeleton className="hidden h-4 w-20 md:block" />
        </div>
      ))}
    </div>
  );
}

export function EmptyState({ icon, title, children, action }: { icon?: ReactNode; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <Empty className="border-0">
      <EmptyHeader>
        <EmptyMedia variant="icon">{icon ?? <Inbox aria-hidden />}</EmptyMedia>
        <EmptyTitle>{title}</EmptyTitle>
        {children && <EmptyDescription>{children}</EmptyDescription>}
      </EmptyHeader>
      {action && <EmptyContent>{action}</EmptyContent>}
    </Empty>
  );
}

export function ErrorState({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return <div role="alert"><EmptyState icon={<AlertTriangle aria-hidden />} title="加载失败" action={onRetry && <Button onClick={onRetry}>重试</Button>}>{message}</EmptyState></div>;
}

export function InlineError({ children }: { children: ReactNode }) {
  return <Alert variant="error" role="alert"><AlertDescription className="min-w-0 [overflow-wrap:anywhere]">{children}</AlertDescription></Alert>;
}
