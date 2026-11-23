import { Badge } from "@/components/coss/controls/badge";
import clsx from "clsx";
import type { ReactNode } from "react";
import type { Tone } from "@/lib/status.ts";

const TONES: Record<Tone, { pill: string; dot: string }> = {
  idle: { pill: "bg-sunken text-ink-2", dot: "bg-ink-3" },
  live: { pill: "bg-signal-soft text-info-foreground", dot: "bg-signal" },
  review: { pill: "bg-card text-ink border border-ink", dot: "bg-card border border-ink" },
  ok: { pill: "bg-ok-soft text-ok", dot: "bg-ok" },
  bad: { pill: "bg-bad-soft text-bad", dot: "bg-bad" },
  warn: { pill: "bg-warn-soft text-warn", dot: "bg-warn" },
};

/** 状态胶囊可用图标替换默认圆点。 */
export function StatusPill({ tone, children, icon, className }: { tone: Tone; children: ReactNode; icon?: ReactNode; className?: string }) {
  const t = TONES[tone];
  return (
    <Badge variant="secondary" className={clsx("h-auto sm:h-auto gap-1.5 rounded-full px-2 py-0.5 text-xs leading-4", t.pill, className)}>
      {icon ?? <span className={clsx("size-1.5 rounded-full", t.dot)} aria-hidden />}
      {children}
    </Badge>
  );
}

export function Chip({ children, className, title }: { children: ReactNode; className?: string; title?: string }) {
  return (
    <Badge title={title} variant="outline" className={clsx("gap-1 text-ink-2", className)}>
      {children}
    </Badge>
  );
}

export function CountBadge({ n, tone = "warn" }: { n: number; tone?: "warn" | "ink" }) {
  if (n <= 0) return null;
  return <Badge size="sm" variant={tone === "warn" ? "warning" : "secondary"} className="num ml-auto rounded-full">{n > 99 ? "99+" : n}</Badge>;
}
