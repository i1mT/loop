import { verifyPassword } from "better-auth/crypto";
import { fail, json, readJson } from "@/lib/http.ts";
import { getDb } from "@/lib/db.ts";
import { issueUserToken } from "@/lib/user-token.ts";

/** skill 用邮箱密码换一张长期凭证，之后不用再把密码放进命令。 */
export async function POST(req: Request) {
  const body = await readJson<{ email?: string; password?: string }>(req);
  const email = body?.email?.trim().toLowerCase() ?? "";
  const password = body?.password ?? "";
  if (!email || !password) return fail(400, "需要邮箱和密码");
  const db = await getDb();
  const row = await db.prepare(
    `SELECT u.id, a.password FROM "user" u JOIN account a ON a."userId"=u.id AND a."providerId"='credential' WHERE lower(u.email)=?`,
  ).bind(email).first<{ id: string; password: string | null }>();
  if (!row?.password || !(await verifyPassword({ hash: row.password, password }))) return fail(401, "邮箱或密码不对");
  const token = await issueUserToken(db, row.id);
  return json({ ok: true, email, token }, 201);
}
