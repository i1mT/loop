"use client";
import Link from "next/link";
import type { ButtonHTMLAttributes, ReactNode } from "react";
import { Button as CossButton } from "@/components/coss/controls/button";

const variants = { primary: "default", secondary: "outline", ghost: "ghost", danger: "destructive-outline" } as const;
type Variant = keyof typeof variants;
type Size = "sm" | "md";

export function Button({ variant = "secondary", size = "md", ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: Size; loading?: boolean }) {
  return <CossButton {...props} variant={variants[variant]} size={size === "md" ? "default" : "sm"} />;
}

export function LinkButton({ href, variant = "secondary", size = "md", className, children, external }: { href: string; variant?: Variant; size?: Size; className?: string; children: ReactNode; external?: boolean }) {
  const render = external ? <a href={href} target="_blank" rel="noreferrer noopener" /> : <Link href={href} />;
  return <CossButton render={render} variant={variants[variant]} size={size === "md" ? "default" : "sm"} className={className}>{children}</CossButton>;
}
