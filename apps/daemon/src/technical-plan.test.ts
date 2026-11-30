import {test} from "node:test";
import assert from "node:assert/strict";
import {validateWork} from "./delivery-tools/result.ts";
import {continuationPrompt} from "./technical-plan/contract.ts";
const valid=["背景","目标","技术实现","改动点","验证方式","风险与回滚"].map(x=>`## ${x}\n这是用于验证完整方案的具体内容。`).join("\n");
test("方案交接校验其标题与完整章节", () => {
  const plan = { action: "submit_plan", title: "登录态自动续期方案", markdown: valid };
  assert.deepEqual(validateWork(plan), plan);
  assert.throws(() => validateWork({ ...plan, title: "" }), /标题/);
  assert.throws(() => validateWork({ ...plan, markdown: valid.replace("## 改动点", "改动点") }), /改动点/);
});
test("实现消息绑定明确轮次与方案版本",()=>{
  const prompt=continuationPrompt({title:"标题",phase:"implementing",round:2,revision:3,markdown:valid,documentUrl:"https://example.com/wiki/x",syncError:null,continuationId:"task:2:3"});
  assert.ok(prompt.startsWith("【Loop 方案执行 task:2:3】"));
  assert.ok(prompt.includes(valid));
});
