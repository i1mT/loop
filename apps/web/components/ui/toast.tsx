"use client";
import { useCallback } from "react";
import { ToastPrimitive } from "@/components/coss/overlays/toast";

export { ToastProvider } from "@/components/coss/overlays/toast";

export function useToast() {
  const { add } = ToastPrimitive.useToastManager();
  return useCallback((kind: "ok" | "error", text: string) => {
    add({ title: text, type: kind === "ok" ? "success" : "error", timeout: kind === "error" ? 6000 : text.length > 24 ? 12000 : 3500 });
  }, [add]);
}
