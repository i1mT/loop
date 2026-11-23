"use client";
import type { ReactNode } from "react";
import { Dialog as Root, DialogDescription, DialogHeader, DialogPopup, DialogTitle } from "@/components/coss/overlays/dialog";

export function Dialog({ open, onOpenChange, title, description, children, wide, wider }: { open: boolean; onOpenChange: (v: boolean) => void; title: string; description?: string; children: ReactNode; wide?: boolean; wider?: boolean }) {
  return (
    <Root open={open} onOpenChange={onOpenChange}>
      <DialogPopup bottomStickOnMobile={false} closeProps={{ "aria-label": "关闭" }} className={`overflow-y-auto p-5 ${wider ? "max-w-5xl" : wide ? "max-w-2xl" : ""}`}>
        <DialogHeader className="mb-4 p-0 pr-8">
          <DialogTitle>{title}</DialogTitle>
          {description && <DialogDescription>{description}</DialogDescription>}
        </DialogHeader>
        {children}
      </DialogPopup>
    </Root>
  );
}
