export const PLAN_SECTIONS = [
  "背景",
  "目标",
  "技术实现",
  "改动点",
  "验证方式",
  "风险与回滚",
] as const;
export function validatePlanTitle(title: string): string | null {
  const value = title.trim();
  if (value.length < 2 || value.length > 120)
    return "技术方案标题需要包含 2 至 120 个字符";
  return null;
}
export function validatePlan(markdown: string): string | null {
  if (markdown.length < 100 || markdown.length > 60000)
    return "技术方案需要包含 100 至 60000 个字符";
  for (const section of PLAN_SECTIONS)
    if (!new RegExp(`^#{1,3}\\s+${section}`, "m").test(markdown))
      return `技术方案缺少“${section}”章节`;
  return null;
}
