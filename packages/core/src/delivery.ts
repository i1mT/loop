export interface TestEnvironment {
  url: string;
  username: string;
  password: string;
  workflow: string;
}

export interface DeliverySettings {
  preview: TestEnvironment;
  production: TestEnvironment;
}

export const DELIVERY_STAGES = ["preview_deploy", "preview_test", "production_review", "production_deploy", "production_test"] as const;
export type DeliveryStage = (typeof DELIVERY_STAGES)[number];
export function isDeliveryStage(stage: string): stage is DeliveryStage {
  return DELIVERY_STAGES.some((value) => value === stage);
}

export interface DeploymentRun {
  id: string;
  url: string;
  attempt?: string;
  status: "pending" | "success" | "failed" | "cancelled" | "skipped";
}

export interface ReleaseTask {
  id: string;
  round: number;
  title: string;
  verification?: "passed" | "pending" | "repairing" | "failed";
  testedSha?: string | null;
}

export interface DeliveryRecovery {
  environment: "preview" | "production";
  sha: string;
  runId?: string;
  attempt?: string;
  retryKey?: string;
  requestId?: string;
  sentAt?: number;
  action: "retry" | "repair" | "blocked" | "feedback";
  reason: string;
}

export interface ReleaseRequest {
  number: number;
  url: string;
  head: string;
  tasks: ReleaseTask[];
}

export interface DeliveryState {
  retryDeployment?: string | null;
  /** 用户在预览阶段提了修改意见，等执行机取走后回到开发。收件箱里的原话由网关保存。 */
  feedbackRequest?: { id: string; at: number } | null;
  previewMerge?: string | null;
  includedPreviewMerge?: string;
  repairCount?: number;
  repairReasons?: string[];
  /** 测试智能体连续没有提交结论的次数，有结论后清零。 */
  unclearTests?: number;
  /** 生产合并被托管平台拒绝、又没有检测到冲突时已重试的次数。 */
  productionMergeRetries?: number;
  recovery?: DeliveryRecovery[];
  previewSha?: string;
  previewRun?: DeploymentRun | null;
  previewResult?: string;
  previewPassed?: boolean;
  release?: ReleaseRequest | null;
  productionApproval?: string | null;
  productionMerge?: string;
  productionSha?: string;
  productionRun?: DeploymentRun | null;
  productionResult?: string;
}
