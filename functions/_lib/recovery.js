// 忘记密码（恢复码）。密码加密方式与 api/[action].js 相同（enc1: AES-GCM，密钥 PW_KEY），改那边时这里要同步改。
const headers = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
export const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers });
export const options = () => new Response(null, { headers });
export const HIDDEN = ['admin', 'root'];   // 管理员不开放自助重置
const MAX_TRIES = 5, TRY_WINDOW_MS = 15 * 60 * 1000;
const b64 = (u8) => btoa(String.fromCharCode(...u8));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const bytes = (s) => new TextEncoder().encode(String(s));

async function pwKey(env) {
  const raw = await crypto.subtle.digest('SHA-256', bytes(env.PW_KEY));
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
export async function encPw(env, plain) {
  if (!env.PW_KEY) return plain;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await pwKey(env), bytes(plain)));
  const all = new Uint8Array(12 + ct.length); all.set(iv); all.set(ct, 12);
  return 'enc1:' + b64(all);
}
export async function pwMatch(env, stored, given) {
  stored = String(stored);
  if (!stored.startsWith('enc1:')) return stored === given;
  if (!env.PW_KEY) return false;
  try {
    const all = unb64(stored.slice(5));
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: all.slice(0, 12) }, await pwKey(env), all.slice(12));
    return new TextDecoder().decode(pt) === given;
  } catch (e) { return false; }
}
// 16 位随机字符，去掉容易混淆的 0 O 1 I
export function newCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => chars[b % chars.length]).join('').match(/.{4}/g).join('-');
}
// 数据库只存哈希；忽略大小写、空格和横线
export async function hashCode(code) {
  const clean = String(code).toUpperCase().replace(/[^A-Z0-9]/g, '');
  return b64(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes(clean))));
}
// 表字段自动创建，不用手动跑 SQL
export async function ensureRecovery(db) {
  try { await db.prepare('ALTER TABLE users ADD COLUMN recovery_hash TEXT').run(); } catch (e) {}
  await db.prepare('CREATE TABLE IF NOT EXISTS pw_attempts (key TEXT PRIMARY KEY, count INTEGER NOT NULL, first_at INTEGER NOT NULL)').run();
}
// 记一次尝试，15 分钟内超过 5 次返回 true
export async function tooMany(db, key) {
  const now = Date.now();
  const row = await db.prepare(
    'INSERT INTO pw_attempts (key, count, first_at) VALUES (?1, 1, ?2) ON CONFLICT(key) DO UPDATE SET ' +
    'count = CASE WHEN first_at < ?3 THEN 1 ELSE count + 1 END, ' +
    'first_at = CASE WHEN first_at < ?3 THEN ?2 ELSE first_at END RETURNING count'
  ).bind(key, now, now - TRY_WINDOW_MS).first();
  return row.count > MAX_TRIES;
}
export const clearTries = (db, key) => db.prepare('DELETE FROM pw_attempts WHERE key = ?').bind(key).run();
