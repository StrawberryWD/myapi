// 生成 / 更换恢复码：要登录令牌，并再输一次当前密码
import { json, options, HIDDEN, pwMatch, newCode, hashCode, ensureRecovery, tooMany, clearTries } from '../_lib/recovery.js';

export const onRequestOptions = options;
const SESSION_MS = 30 * 24 * 3600 * 1000;

export async function onRequestPost({ request, env }) {
  const db = env.DB;
  if (!db) return json({ error: '数据库未绑定' }, 500);
  const body = (await request.json().catch(() => null)) || {};
  const sess = body.token
    ? await db.prepare('SELECT username, created_at FROM sessions WHERE token = ?').bind(String(body.token)).first()
    : null;
  if (!sess || Date.now() - sess.created_at > SESSION_MS) return json({ error: '登录已过期' }, 401);
  if (HIDDEN.includes(sess.username.toLowerCase())) return json({ error: '该账户不支持自助重置' }, 403);

  await ensureRecovery(db);
  const key = 'verify:' + sess.username;
  if (await tooMany(db, key)) return json({ error: '尝试次数太多，请 15 分钟后再试' }, 429);
  const row = await db.prepare('SELECT password FROM users WHERE username = ?').bind(sess.username).first();
  if (!row || !(await pwMatch(env, row.password, String(body.password || '')))) return json({ error: '当前密码不正确' }, 403);
  await clearTries(db, key);

  const code = newCode();
  await db.prepare('UPDATE users SET recovery_hash = ? WHERE username = ?').bind(await hashCode(code), sess.username).run();
  return json({ ok: true, recoveryCode: code });
}
