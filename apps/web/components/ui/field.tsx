"use client";
import { useId, type ReactNode } from "react";
import { Checkbox as CheckboxControl } from "@/components/coss/controls/checkbox";
import { Field as CossField, FieldDescription, FieldError, FieldLabel } from "@/components/coss/controls/field";

export { Input } from "@/components/coss/controls/input";
export { Textarea } from "@/components/coss/controls/textarea";
export { CheckboxControl };

export function Field({ label, hint, error, children, htmlFor, action }: { label: string; hint?: ReactNode; error?: string | null; children: (id: string) => ReactNode; htmlFor?: string; action?: ReactNode }) {
  const auto = useId();
  const id = htmlFor ?? auto;
  return (
    <CossField invalid={!!error} className="grid gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <FieldLabel htmlFor={id}>{label}</FieldLabel>
        {action}
      </div>
      {children(id)}
      {error ? <FieldError match>{error}</FieldError> : hint && <FieldDescription>{hint}</FieldDescription>}
    </CossField>
  );
}

export function Checkbox({ checked, onChange, label, hint }: { checked: boolean; onChange: (v: boolean) => void; label: string; hint?: string }) {
  return (
    <CossField className="grid gap-1">
      <FieldLabel className="cursor-pointer"><CheckboxControl checked={checked} onCheckedChange={onChange} />{label}</FieldLabel>
      {hint && <FieldDescription>{hint}</FieldDescription>}
    </CossField>
  );
}
