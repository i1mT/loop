import installer from "../../../../../../skills/loop/install.sh?raw";
import skill from "../../../../../../skills/loop/SKILL.md?raw";
import script from "../../../../../../skills/loop/scripts/loop.mjs?raw";

const files: Record<string, { body: string; type: string }> = {
  "SKILL.md": { body: skill, type: "text/markdown; charset=utf-8" },
  "install.sh": { body: installer, type: "text/plain; charset=utf-8" },
  "scripts/loop.mjs": { body: script, type: "text/javascript; charset=utf-8" },
};

/** 把 skill 文件交给用户的智能体下载。内容跟着这次部署走。 */
export async function GET(_req: Request, ctx: { params: Promise<{ path?: string[] }> }) {
  const path = ((await ctx.params).path ?? []).join("/");
  const file = files[path];
  if (!file) return new Response("找不到这个文件", { status: 404 });
  return new Response(file.body, {
    headers: { "content-type": file.type, "cache-control": "no-cache" },
  });
}
