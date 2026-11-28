import { sha256Hex, newId } from "./integrations.ts";
import type { Db } from "./pg.ts";
import { now } from "./time.ts";

const randomHex = (bytes: number) => [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");

export function validUserToken(token: string): boolean {
  return /^lu_[0-9a-f]{48}$/.test(token);
}

/** 发给 skill 的账号凭证。明文只返回一次。 */
export async function issueUserToken(db: Db, userId: string, name = "skill"): Promise<string> {
  const token = `lu_${randomHex(24)}`;
  await db.prepare(
    `INSERT INTO user_tokens (id, user_id, name, token_hash, token_prefix, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
  ).bind(newId(), userId, name.slice(0, 40) || "skill", await sha256Hex(token), token.slice(0, 7), now()).run();
  return token;
}

export async function authenticateUserToken(db: Db, token: string): Promise<string | null> {
  if (!validUserToken(token)) return null;
  const row = await db.prepare(`SELECT id, user_id FROM user_tokens WHERE token_hash=? AND revoked_at IS NULL`).bind(await sha256Hex(token)).first<{ id: string; user_id: string }>();
  if (!row) return null;
  await db.prepare(`UPDATE user_tokens SET last_used_at=? WHERE id=?`).bind(now(), row.id).run();
  return row.user_id;
}
