// 忘记密码：用户名 + 恢复码 + 新密码（不需要登录）
import { json, options, HIDDEN, encPw, newCode, hashCode, ensureRecovery, tooMany, clearTries } from '../_lib/recovery.js';

export const onRequestOptions = options;

export async function onRequestPost({ request, env }) {
  const db = env.DB;
  if (!db) return json({ error: '数据库未绑定' }, 500);
  const body = (await request.json().catch(() => null)) || {};
  const username = String(body.username || '').trim();
  const code = String(body.code || ''), pw = String(body.new || '');
  if (!username || !code || !pw) return json({ error: '请填写用户名、恢复码和新密码' }, 400);
  if (username.length > 32) return json({ error: '用户名太长' }, 400);
  if (HIDDEN.includes(username.toLowerCase())) return json({ error: '该账户不支持自助重置' }, 403);
  if (!/^[\x21-\x7E]{6,64}$/.test(pw)) return json({ error: '密码须为 6–64 位英文字母、数字或符号' }, 400);

  await ensureRecovery(db);
  const key = 'reset:' + username;
  if (await tooMany(db, key)) return json({ error: '尝试次数太多，请 15 分钟后再试' }, 429);

  const next = newCode();
  // 同一条语句里核对并更换恢复码，旧恢复码只能用一次
  const r = await db.prepare('UPDATE users SET password = ?, recovery_hash = ? WHERE username = ? AND recovery_hash = ?')
    .bind(await encPw(env, pw), await hashCode(next), username, await hashCode(code)).run();
  if (!r.meta.changes) return json({ error: '用户名或恢复码错误' }, 401);
  await db.prepare('DELETE FROM sessions WHERE username = ?').bind(username).run();
  await clearTries(db, key);
  return json({ ok: true, recoveryCode: next });
}
