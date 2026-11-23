"use client";
import type { ReactNode } from "react";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/coss/controls/select";
import { cn } from "@/components/coss/utils";

export interface SelectOption {
  value: string;
  label: ReactNode;
  disabled?: boolean;
}

export function Picker({ value, onChange, options, id, placeholder = "请选择", ariaLabel, className, header }: {
  value: string;
  onChange: (value: string) => void;
  options: SelectOption[];
  id?: string;
  placeholder?: string;
  ariaLabel?: string;
  className?: string;
  header?: ReactNode;
}) {
  const current = options.find((option) => option.value === value);
  return (
    <Select value={current?.value ?? null} onValueChange={(next) => { if (next !== null) onChange(next); }}>
      <SelectTrigger id={id} aria-label={ariaLabel} className={cn("w-full", className)}>
        <SelectValue placeholder={placeholder}>{current?.label}</SelectValue>
      </SelectTrigger>
      <SelectPopup alignItemWithTrigger={false}>
        {header}
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value} disabled={option.disabled}>{option.label}</SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}
