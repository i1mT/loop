"use client";
import { CopyBlock } from "@/components/ui/copy-block.tsx";
import { Card } from "@/components/ui/page-header.tsx";
import { useApi } from "@/lib/client-api.ts";

const ABILITIES = [
  { title: "安装机器", detail: "把这台电脑接到 Loop，并看它装了哪些智能体。" },
  { title: "创建项目", detail: "用当前仓库建项目，写入密钥，设置智能体、模型和思考程度。" },
  { title: "提交任务", detail: "方案聊完后交给 Loop。已经写上的代码会先提交，再从那次提交接着做。" },
  { title: "查询进度", detail: "列出任务，说明每个任务停在哪一步。" },
  { title: "回复智能体", detail: "在任务里补充说明，或回答它停下来问的选项。" },
  { title: "处理节点", detail: "批准或驳回方案、审核代码、合并到 main、确认上线、取消或重来。" },
];

const SCENES = [
  {
    title: "还没有项目",
    lines: [
      "你：帮我登录 Loop，把这台电脑接上。",
      "你：给当前仓库建一个项目，用 claude。",
      "AI：按仓库现有的部署方式，说明要补的 dev 分支、两个 workflow 和预览、生产地址。你同意后再改仓库并建项目。",
    ],
  },
  {
    title: "把方案交出去",
    lines: [
      "你：登录按钮改成“进入”，方案就这样。用 Loop 提交。",
      "AI：先看本地有没有写了一半的代码。有的话提交并推送，然后创建任务。",
    ],
  },
  {
    title: "看进度并接着处理",
    lines: [
      "你：我的任务现在到哪了？",
      "AI：登录页停在方案审核，另外一个还在跑。",
      "你：方案通过，让它开始做。",
      "你：它问能不能跑测试，同意。",
      "你：告诉它按钮文案用“进入”。",
    ],
  },
  {
    title: "审核和发布",
    lines: [
      "你：这个 PR 可以合并。",
      "你：预览看过了，把这批合进 main。",
      "你：线上没问题，确认发布成功。",
      "你：这个先不做了，取消掉。",
    ],
  },
];

/** 侧边栏入口：不依赖已有项目，教用户把 skill 交给自己的 AI。 */
export default function SkillPage() {
  const status = useApi<{ base: string }>("/api/status");
  const base = status.data?.base;
  const prompt = base
    ? `帮我安装 loop-skill，地址在 ${base}/skills/loop/loop-skill.zip 之后介绍loop如何使用`
    : "正在读取网关地址…";

  return (
    <div className="mx-auto grid max-w-3xl gap-8">
      <header className="text-center">
        <h1 className="font-heading text-2xl font-semibold tracking-tight sm:text-[26px]">用你的 AI 操作 Loop</h1>
        <p className="mx-auto mt-2 max-w-xl text-sm text-ink-2">把下面这句话发给你的 AI。它会下载 skill，然后告诉你 Loop 怎么用。没有项目也能从这里开始。</p>
      </header>
      <CopyBlock text={prompt} prominent />
      <section>
        <h2 className="mb-3 text-[15px] font-semibold">现在能做的事</h2>
        <div className="grid gap-3 sm:grid-cols-2">
          {ABILITIES.map((item) => (
            <Card key={item.title} className="p-4">
              <h3 className="text-sm font-semibold">{item.title}</h3>
              <p className="mt-1 text-[13px] text-ink-2">{item.detail}</p>
            </Card>
          ))}
        </div>
      </section>
      <section>
        <h2 className="mb-3 text-[15px] font-semibold">你可以这样说</h2>
        <div className="grid gap-3">
          {SCENES.map((scene) => (
            <Card key={scene.title} className="p-4">
              <h3 className="mb-2 text-sm font-semibold">{scene.title}</h3>
              <ul className="grid gap-1.5 text-[13px] text-ink-2">
                {scene.lines.map((line) => <li key={line}>{line}</li>)}
              </ul>
            </Card>
          ))}
        </div>
      </section>
    </div>
  );
}
