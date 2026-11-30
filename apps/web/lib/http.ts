import { canonicalPath } from "./machine-access/path.ts";
import { requestOrigin } from "@/lib/public-url.ts";
import { authenticateDaemon } from "./machine-access/daemon-auth.ts";
import { machineRequestAllowed, rememberUser } from "./machine-access/request.ts";
import { getEnv } from "./env.ts";
import { sessionUser } from "./auth-server.ts";
import { foreignResource, loadRequestSpace } from "./spaces.ts";
import { getDb } from "./db.ts";
import { authenticateUserToken, validUserToken } from "./user-token.ts";

export function json(data: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", ...headers } });
}

export function fail(status: number, error: string, extra?: Record<string, unknown>): Response {
  return json({ ok: false, error, ...extra }, status);
}

function bearer(req: Request): string | null {
  const h = req.headers.get("authorization") ?? "";
  return h.startsWith("Bearer ") ? h.slice(7).trim() : null;
}

/** 认证：Bearer 令牌（守护进程与脚本），或用户登录会话（浏览器）。失败返回 null。 */
export async function authRole(req: Request): Promise<"admin" | "daemon" | null> {
  const env = getEnv();
  const t = bearer(req);
  if (t) {
    if (env.LOOP_ADMIN_TOKEN && t === env.LOOP_ADMIN_TOKEN) return "admin";
    if (validUserToken(t) && await authenticateUserToken(await getDb(), t)) return "admin";
    if (canonicalPath(req)?.startsWith("/api/daemon/") && await authenticateDaemon(await getDb(), req, t, env.LOOP_DAEMON_TOKEN)) return "daemon";
    return null;
  }
  if (await sessionUser(req.headers, requestOrigin(req.headers, req.headers.get("host") ?? new URL(req.url).host))) return "admin";
  return null;
}

/** 页面请求选定空间，并拒绝跨空间按 id 读取。守护进程不经过这里。 */
async function pinSpace(req: Request): Promise<Response | null> {
  const token = bearer(req);
  let userId: string | null = null;
  if (!token) {
    userId = (await sessionUser(req.headers, requestOrigin(req.headers, req.headers.get("host") ?? new URL(req.url).host)))?.id ?? null;
  } else if (token && validUserToken(token)) {
    userId = await authenticateUserToken(await getDb(), token);
  } else if (token === getEnv().LOOP_ADMIN_TOKEN) {
    // 本地网关换成云端令牌转发，并用 x-loop-user 带上登录邮箱
    const email = req.headers.get("x-loop-user")?.trim().toLowerCase();
    if (email) {
      const db = await getDb();
      const row = await db.prepare(`SELECT id FROM "user" WHERE lower(email)=?`).bind(email).first<{ id: string }>();
      userId = row?.id ?? null;
    }
  }
  if(!userId && canonicalPath(req)!=="/api/status")return fail(403,"请先登录账号并选择空间");
  const spaceId = await loadRequestSpace(req, userId);
  const db = await getDb();
  rememberUser(req, userId);
  const path = canonicalPath(req)!;
  if (!path.startsWith("/api/machines/") && await foreignResource(db, spaceId, path)) return fail(404, "不存在");
  if (!await machineRequestAllowed(db, req, userId, spaceId)) return fail(403, "这台机器仅限所有者使用，或你没有管理权限");
  return null;
}

export async function requireRole(req: Request, role: "admin" | "daemon"): Promise<Response | null> {
  if(canonicalPath(req)===null)return fail(400,"请求路径格式无效");
  const got = await authRole(req);
  if (got === null) return fail(401, "未认证");
  if (got !== role) return fail(403, `需要 ${role} 权限`);
  if (role === "admin") {
    const blocked = await pinSpace(req);
    if (blocked) return blocked;
  }
  return null;
}

export async function readJson<T>(req: Request): Promise<T | null> {
  try {
    return (await req.json()) as T;
  } catch {
    return null;
  }
}
