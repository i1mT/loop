export interface TechnicalPlanState {
  title: string;
  phase: "analyzing" | "syncing" | "awaiting_review" | "implementing";
  round: number;
  revision: number;
  markdown: string;
  documentUrl: string | null;
  syncError: string | null;
  continuationId: string | null;
}
export const TECHNICAL_PLAN_INSTRUCTION = `\n\n## 本轮要求：先形成技术方案
本轮只阅读代码、分析需求。方案正文使用 Markdown，包含「背景、目标、技术实现、改动点、验证方式、风险与回滚」六节。目标说明非目标，改动点列出模块与文件，技术实现说明数据和接口。用 submit_technical_plan 提交 title 和 markdown，再结束本轮。等 Loop 保存方案并完成所需审核后开始实现。`;
export function continuationPrompt(plan: TechnicalPlanState): string {
  return `【Loop 方案执行 ${plan.continuationId}】\n技术方案已经保存${plan.documentUrl ? `：${plan.documentUrl}` : ""}，并且已获得所需的审核。现在开始按以下方案实现，完成后报告实际改动、方案偏差和验证结果。\n\n${plan.markdown}`;
}
