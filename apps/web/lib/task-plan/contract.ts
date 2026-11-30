export type PlanPhase =
  "analyzing" | "syncing" | "awaiting_review" | "implementing";
export interface TechnicalPlan {
  taskId: string;
  round: number;
  revision: number;
  /** AI 自己起的方案标题；旧方案可能为空，展示时回落到任务标题。 */
  title: string;
  phase: PlanPhase;
  markdown: string;
  contentHash: string;
  baselineHead: string | null;
  documentUrl: string | null;
  syncError: string | null;
  updatedAt: number;
  continuationId: string | null;
}
export { PLAN_SECTIONS, validatePlan, validatePlanTitle } from "@loop/core";
export function blocksImplementation(phase: PlanPhase | undefined): boolean {
  return phase !== undefined && phase !== "implementing";
}
