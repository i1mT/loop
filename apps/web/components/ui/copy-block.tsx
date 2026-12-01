"use client";
import { Check, Copy } from "lucide-react";
import { useState } from "react";
import { Button } from "./button.tsx";

/** 代码或文本块，右上角一键复制 */
/** copy：复制的内容，默认就是显示的 text（显示做了遮盖时用它指定真实内容） */
export function CopyBlock({ text, className = "", copy, prominent = false }: { text: string; className?: string; copy?: string; prominent?: boolean }) {
  const [done, setDone] = useState(false);
  return (
    <div className="relative">
      <pre className={`overflow-x-auto whitespace-pre-wrap break-all rounded-control bg-sunken pr-12 text-left ${prominent ? "p-5 text-base leading-relaxed text-ink" : "num p-3 text-xs leading-relaxed"} ${className}`}>{text}</pre>
      <Button
        size="sm"
        variant="ghost"
        aria-label="复制"
        className="absolute right-2 top-2 size-7 px-0"
        onClick={() => {
          void navigator.clipboard?.writeText(copy ?? text);
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        }}
      >
        {done ? <Check className="size-4 text-ok" /> : <Copy className="size-4" />}
      </Button>
    </div>
  );
}
