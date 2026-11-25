import { getEnv } from "@/lib/env.ts";
import { fail, json } from "@/lib/http.ts";
import { imageObjectName, MAX_IMAGE_BYTES } from "@/lib/images.ts";
import { projectFromApiKey } from "@/lib/project-key-auth.ts";

// 项目密钥上传图片。请求体就是图片本身。返回的链接写进任务说明，智能体和任务页都能打开。
export async function POST(req: Request) {
  const auth = await projectFromApiKey(req);
  if (!auth) return fail(401, "API 密钥无效或已撤销");
  const type = (req.headers.get("content-type") ?? "").split(";")[0].trim();
  const file = imageObjectName(type);
  if (!file) return fail(400, "只支持 PNG、JPEG、GIF、WebP 图片");
  const bytes = new Uint8Array(await req.arrayBuffer());
  if (!bytes.byteLength) return fail(400, "图片为空");
  if (bytes.byteLength > MAX_IMAGE_BYTES) return fail(413, "图片不能超过 5MB");
  try {
    await getEnv().FILES.put(file, bytes, { httpMetadata: { contentType: type } });
  } catch {
    return fail(502, "图片保存失败，请重试");
  }
  return json({ ok: true, url: `${new URL(req.url).origin}/api/files/${file}`, file }, 201);
}
