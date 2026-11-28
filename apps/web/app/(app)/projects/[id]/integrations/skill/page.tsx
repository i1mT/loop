"use client";
import { IntegrationBack } from "@/components/project/integration-back.tsx";
import { useProjectCtx } from "@/components/project/project-context.tsx";
import { CopyBlock } from "@/components/ui/copy-block.tsx";
import { Card } from "@/components/ui/page-header.tsx";
import { useApi } from "@/lib/client-api.ts";

/** 教用户把 skill 装进自己的 AI，并用它安装机器、创建项目、提交任务。 */
export default function SkillIntegration() {
  const { project } = useProjectCtx();
  const status = useApi<{ base: string }>("/api/status");
  const base = status.data?.base ?? "https://你的网关地址";
  const script = 'node "$HOME/.agents/skills/loop/scripts/loop.mjs"';
  const install = `curl -fsSL ${base}/skills/loop/install.sh | sh -s -- ${base}`;
  const claude = `curl -fsSL ${base}/skills/loop/install.sh | LOOP_SKILL_DIR="$HOME/.claude/skills/loop" sh -s -- ${base}`;
  const login = `export LOOP_SKILL_PASSWORD='你的密码'\n${script} login --url ${base} --email 你的邮箱`;
  const machine = `${script} machine install --name 我的电脑\n${script} machines`;
  const projectCreate = `${script} project create --name ${project.name} --repo ${project.github_repo ?? "owner/name"} --machine 机器id --agent claude`;
  const machineConfig = `${script} machine config --machine 机器id --agent claude --model 模型 --effort high --project ${project.id}`;
  const config = `{
  "url": "${base}",
  "key": "lp_你的密钥"
}`;

  return (
    <>
      <IntegrationBack projectId={project.id} title="Skill 接入" />
      <p className="mb-4 max-w-2xl text-sm text-ink-2">
        把 Loop skill 装进你自己的 AI。它可以安装这台电脑、创建项目、设置机器使用的智能体，也可以在方案聊完后把任务交给“{project.name}”。登录凭证留在本机，不要提交，也不要贴到对话里。
      </p>
      <Card className="mb-6 p-4">
        <h3 className="mb-2 text-[15px] font-semibold">1. 安装 skill</h3>
        <p className="mb-3 text-[13px] text-ink-2">Pi、Codex 从 ~/.agents/skills 读取。把下面这行交给你的 AI 执行。</p>
        <CopyBlock text={install} />
        <p className="mb-2 mt-4 text-[13px] text-ink-2">Claude Code 用这个，装到 ~/.claude/skills/loop。后面的命令把 node 路径换成那边的脚本。</p>
        <CopyBlock text={claude} />
      </Card>
      <Card className="mb-6 p-4">
        <h3 className="mb-2 text-[15px] font-semibold">2. 登录</h3>
        <p className="mb-3 text-[13px] text-ink-2">用 Loop 账号登录一次。密码通过环境变量传入，凭证写到 ~/.config/loop/skill.json。</p>
        <CopyBlock text={login} />
      </Card>
      <Card className="mb-6 p-4">
        <h3 className="mb-2 text-[15px] font-semibold">3. 安装机器并查看智能体</h3>
        <p className="mb-3 text-[13px] text-ink-2">这台电脑还没连接时，会生成连接码并交给本机的 loopd。已经连着同一个网关就不会重复安装。machines 列出机器 id，以及能用的智能体。</p>
        <CopyBlock text={machine} />
      </Card>
      <Card className="mb-6 p-4">
        <h3 className="mb-2 text-[15px] font-semibold">4. 创建项目，或给当前项目写密钥</h3>
        <p className="mb-3 text-[13px] text-ink-2">还没有项目时，用仓库地址和上一步的机器 id 创建。命令会把项目密钥写入仓库的 .loop/config.json，不要提交这个文件。</p>
        <CopyBlock text={projectCreate} />
        <p className="mb-2 mt-4 text-[13px] text-ink-2">“{project.name}”已经存在时，不必再建一次。到 API 接入创建密钥，写成：</p>
        <CopyBlock text={config} />
      </Card>
      <Card className="mb-6 p-4">
        <h3 className="mb-2 text-[15px] font-semibold">5. 设置机器用哪个智能体</h3>
        <p className="mb-3 text-[13px] text-ink-2">模型和思考程度必须是这台机器实际提供的选项。还没探测到列表时不要猜，先只指定智能体。</p>
        <CopyBlock text={machineConfig} />
      </Card>
      <Card className="p-4">
        <h3 className="mb-2 text-[15px] font-semibold">6. 聊完后交给 Loop</h3>
        <p className="text-[13px] text-ink-2">
          跟你的 AI 说：方案定了，用 Loop skill 提交到“{project.name}”。它会先看这段对话里有没有已经写上的代码。有的话先提交并推送到单独分支，Loop 从那次提交接着做。没有写过代码就从主分支开始。聊天里的图片也会一起带上。
        </p>
      </Card>
    </>
  );
}
