import { validatePlan, validatePlanTitle } from "@loop/core";
import { randomUUID } from "node:crypto";
import { linkSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const REPORT_TOOL = "report_environment_test";
export const VERDICTS = ["passed", "failed", "blocked"] as const;
export interface TestReport {
  verdict: typeof VERDICTS[number];
  summary: string;
}

export function validateReport(input: unknown): TestReport {
  const { verdict, summary } = (input ?? {}) as Partial<TestReport>;
  if (!verdict || !VERDICTS.includes(verdict)) throw new Error("verdict 必须是 passed、failed 或 blocked");
  if (typeof summary !== "string" || !summary.trim() || summary.length > 8000)
    throw new Error("summary 必须是 1 至 8000 个字符的测试摘要");
  return { verdict, summary: summary.trim() };
}

export const PROGRESS_TOOL = "report_task_progress";
export const PROGRESS_ACTIONS = ["development_complete", "blocked", "resume_preview", "resume_production"] as const;
export interface ProgressReport {
  action: typeof PROGRESS_ACTIONS[number];
  summary: string;
}

export function validateProgress(input: unknown): ProgressReport {
  const { action, summary } = (input ?? {}) as Partial<ProgressReport>;
  if (!action || !PROGRESS_ACTIONS.includes(action)) throw new Error(`action 必须是 ${PROGRESS_ACTIONS.join("、")} 之一`);
  if (typeof summary !== "string" || !summary.trim() || summary.length > 1500)
    throw new Error("summary 必须是 1 至 1500 个字符的说明");
  return { action, summary: summary.trim() };
}

export const PLAN_TOOL = "submit_technical_plan";
export const PUBLISH_TOOL = "report_publish_result";
export type PlanSubmission = { action: "submit_plan"; title: string; markdown: string };
export type WorkReport = ProgressReport | PlanSubmission;

export function validateWork(input: unknown): WorkReport {
  const plan = (input ?? {}) as Partial<PlanSubmission>;
  if (plan.action !== "submit_plan") return validateProgress(input);
  if (typeof plan.title !== "string" || typeof plan.markdown !== "string") throw new Error("需要方案标题和正文");
  const error = validatePlanTitle(plan.title) ?? validatePlan(plan.markdown.trim());
  if (error) throw new Error(error);
  return { action: "submit_plan", title: plan.title.trim(), markdown: plan.markdown.trim() };
}

export function readResult<T>(dir: string, validate: (input: unknown) => T): T | null {
  try {
    return validate(JSON.parse(readFileSync(join(dir, "result.json"), "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export const readReport = (dir: string) => readResult(dir, validateReport);
export const readProgress = (dir: string) => readResult(dir, validateWork);

/** 先写完整结果，再原子发布。重复提交相同的结论可成功返回。 */
export function submitResult<T>(dir: string, input: unknown, validate: (input: unknown) => T): void {
  const report = validate(input);
  const temp = join(dir, randomUUID());
  writeFileSync(temp, JSON.stringify(report), { flag: "wx", mode: 0o600 });
  try {
    linkSync(temp, join(dir, "result.json"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const existing = readResult(dir, validate);
    if (JSON.stringify(existing) !== JSON.stringify(report))
      throw new Error("本轮已有结论，无法覆盖");
  } finally {
    unlinkSync(temp);
  }
}

export const submitReport = (dir: string, input: unknown) => submitResult(dir, input, validateReport);
