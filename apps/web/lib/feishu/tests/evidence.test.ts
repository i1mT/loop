import assert from "node:assert/strict";
import test from "node:test";
import { withEvidence } from "../manager/conversation.ts";

const evidence = "## 一、数据是不是过时\nbackend/app/overview.py:28-72 里近 14 天的统计口径是全平台。\n\n## 二、图表\nweb/src/routes/_workspace/overview.tsx:7 直接从 recharts 导入。";

test("引用的原文原样附在任务正文后面，需求说明保持在前", () => {
  const body = withEvidence("把总览页的图表改成项目自己的 shadcn 图表封装。", evidence);
  assert.ok(body.startsWith("把总览页的图表改成项目自己的 shadcn 图表封装。"));
  assert.ok(body.includes("## 依据：用户引用的原文"));
  assert.ok(body.endsWith(evidence), "原文一字不差");
});

test("没有引用时任务正文不变", () => {
  assert.equal(withEvidence("整理报表接口", undefined), "整理报表接口");
  assert.equal(withEvidence("整理报表接口", ""), "整理报表接口");
});

test("模型已经把原文完整放进正文时不重复附", () => {
  const body = "按下面的分析处理：\n" + evidence;
  assert.equal(withEvidence(body, evidence), body);
});

test("原文太长时按剩余空间裁剪，需求说明完整保留，总长不超过上限", () => {
  const need = "需求说明。".repeat(200);
  const body = withEvidence(need, "证".repeat(30000));
  assert.ok(body.startsWith(need));
  assert.ok(body.length <= 20000, "总长 " + body.length);
  assert.ok(body.includes("后面的部分已省略"));
});

test("需求说明本身已经占满时不再附依据，也不会把说明截掉", () => {
  const need = "需".repeat(19990);
  assert.equal(withEvidence(need, evidence), need);
});
