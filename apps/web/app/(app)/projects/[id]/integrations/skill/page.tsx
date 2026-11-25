"use client";
import { IntegrationBack } from "@/components/project/integration-back.tsx";
import { useProjectCtx } from "@/components/project/project-context.tsx";
import { CopyBlock } from "@/components/ui/copy-block.tsx";
import { Card } from "@/components/ui/page-header.tsx";
import { useApi } from "@/lib/client-api.ts";

/** 让用户自己的 AI 安装 skill，聊完方案后把任务交给这个项目。 */
export default function SkillIntegration() {
  const { project } = useProjectCtx();
  const status = useApi<{ base: string }>("/api/status");
  const base = status.data?.base ?? "https://你的网关地址";
  const install = `curl -fsSL ${base}/skills/loop/install.sh | sh -s -- ${base}`;
  const claude = `curl -fsSL ${base}/skills/loop/install.sh | LOOP_SKILL_DIR="$HOME/.claude/skills/loop" sh -s -- ${base}`;

  const config = `{
  "url": "${base}",
  "key": "lp_你的密钥"
}`;
  return (
    <>
      <IntegrationBack projectId={project.id} title="Skill 接入" />
      <p className="mb-4 max-w-2xl text-sm text-ink-2">
        在你自己的 AI 里把方案聊清楚，然后让它使用 Loop skill 提交。提交后不用继续盯着那段对话。执行机器上的 loopd 需要是当前版本，旧版本不会领取“从已有提交继续”的任务。
      </p>
      <Card className="mb-6 p-4">
        <h3 className="mb-2 text-[15px] font-semibold">1. 让 AI 安装 skill</h3>
        <p className="mb-3 text-[13px] text-ink-2">Pi、Codex 等会从 ~/.agents/skills 读取。把下面这行交给你的 AI 执行。</p>
        <CopyBlock text={install} />
        <p className="mb-2 mt-4 text-[13px] text-ink-2">Claude Code 用这个，装到 ~/.claude/skills/loop。</p>
        <CopyBlock text={claude} />
      </Card>
      <Card className="mb-6 p-4">
        <h3 className="mb-2 text-[15px] font-semibold">2. 在仓库里写下这个项目的密钥</h3>
        <p className="mb-3 text-[13px] text-ink-2">先到 API 接入创建一个密钥。密钥只给这个项目使用。写到仓库根目录的 .loop/config.json，不要提交。</p>
        <CopyBlock text={config} />
      </Card>
      <Card className="p-4">
        <h3 className="mb-2 text-[15px] font-semibold">3. 聊完后交给 Loop</h3>
        <p className="text-[13px] text-ink-2">
          跟你的 AI 说：方案定了，用 Loop skill 提交到“{project.name}”。它会先看这段对话里有没有已经写上的代码。有的话先提交并推送，Loop 从那次提交接着做，不会从主分支把整个任务重做一遍。聊天里的图片也会一起带上。
        </p>
      </Card>
    </>
  );
}
