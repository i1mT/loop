"use client";
import { Picker } from "@/components/ui/select.tsx";
import clsx from "clsx";
import { Bot } from "lucide-react";
import type { ReactNode } from "react";
import { AGENT_LABEL } from "@/lib/status.ts";

// 智能体图标：原样取自 LobeHub icons 这一个库（见 public/agents/README.md），不裁剪、不重画、不套底色。
// 有彩色版的用彩色版（claude、codex、deepseek），其余是库里的单色版。
const KNOWN = new Set(["claude", "codex", "grok", "opencode", "pi", "dsh"]);

/** 智能体图标。未知的智能体显示通用机器人图标。 */
export function AgentIcon({ kind, size = 18, className }: { kind: string; size?: number; className?: string }) {
  if (!KNOWN.has(kind)) return <Bot aria-hidden width={size} height={size} className={clsx("shrink-0 text-ink-2", className)} />;
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={`/agents/${kind}.svg`} alt="" aria-hidden width={size} height={size} className={clsx("shrink-0", className)} />;
}

/** 图标 + 名称。页面里所有展示智能体的地方都用它，不要再单写 AGENT_LABEL。 */
export function AgentName({ kind, className, size = 16 }: { kind: string | null | undefined; className?: string; size?: number }) {
  const k = kind ?? "";
  return (
    <span className={clsx("inline-flex items-center gap-1.5 align-middle", className)}>
      <AgentIcon kind={k} size={size} />
      <span>{AGENT_LABEL[k] ?? (k || "未选择")}</span>
    </span>
  );
}

export interface AgentOption {
  value: string;
  /** 不是智能体的选项（如“沿用项目”），用 label 自定义 */
  label?: ReactNode;
  disabled?: boolean;
}

/** 带图标的智能体下拉（原生 select 的选项里放不了图标）。value 为空串表示“未选”，用 placeholder 或对应的 label 选项展示。 */
export function AgentSelect({ value, onChange, options, id, className, placeholder = "请选择", ariaLabel }: { value: string; onChange: (v: string) => void; options: AgentOption[]; id?: string; className?: string; placeholder?: string; ariaLabel?: string }) {
  return <Picker id={id} ariaLabel={ariaLabel} className={className} value={value} onChange={onChange} placeholder={placeholder}
    options={options.map((option) => ({ ...option, label: option.label ?? <AgentName kind={option.value} /> }))} />;
}
