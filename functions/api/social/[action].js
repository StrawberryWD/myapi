// 2901班 社交接口：群聊、动态（朋友圈 / 微博）、热搜、通知、App 同步。
// 地址 POST /api/social/<action>，和论坛接口共用同一个 D1（变量名 DB）、同一套登录令牌；第一次请求时自动建表。
// 私信、关注、拉黑、网盘上传仍然用 /api/forum/ 里原有的接口，这里不重复实现。

import { recordAccess } from '../../_lib/loginlog.js';
import { ensureSchema } from '../forum/[action].js';
import { ensureSocialSchema, momentVisible, removeMoment, removeGroup, afterLeave, dropMessageImages } from '../../_lib/social.js';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', ...cors } });

const SESSION_MS = 30 * 24 * 3600 * 1000;
const ADMINS = ['admin', 'root'];
const L = {
  GROUP_NAME: 30, NOTICE: 200, MEMBERS: 200, GROUPS_OWNED: 20, MSG: 500, MSG_GAP_MS: 800, MSG_DAILY: 1000, MSG_PAGE: 50, RECALL_MS: 2 * 60 * 1000,
  MOMENT: 1000, MOMENT_GAP_MS: 10000, MOMENT_DAILY: 50, MOMENT_PAGE: 20, IMGS: 9, TAGS: 5, MENTIONS: 10,
  COMMENT: 300, COMMENT_GAP_MS: 3000, COMMENTS_MAX: 200, PREVIEW: 3, LIKERS: 20,
  NOTIF: 50, SYNC: 20, BULLETIN: 100, BULLETIN_ACTIVE: 10, BULLETIN_MAX_MS: 90 * 86400000, BULLETIN_MIN_MS: 60000,
};
const EMSG = {
  group_gone: '群聊不存在，或你不在群里', group_name: '请填写群名称（最多 30 字）', group_notice: '群公告最多 200 字', group_full: '群成员最多 200 人',
  group_members: '请至少选择一位同学', group_owner: '只有群主能操作', group_many: '你创建的群太多了', group_nouser: '没有这个用户，或对方无法被邀请：',
  msg_empty: '消息不能为空', msg_len: '消息最多 500 字', msg_limit: '今天发的消息太多了，明天再试', msg_gone: '消息不存在', recall_time: '只能撤回 2 分钟内的消息',
  too_fast: '操作太快啦，稍等几秒再试',
  bulletin_empty: '请填写广播内容', bulletin_len: '广播最多 100 字', bulletin_time: '截止时间必须在 1 分钟之后、90 天之内', bulletin_full: '正在生效的广播已有 10 条，先删除一些', bulletin_gone: '广播不存在',
  moment_gone: '这条动态不存在或你看不到', moment_empty: '写点什么再发吧', moment_len: '动态最多 1000 字', moment_limit: '今天发的动态太多了，明天再试',
  moment_repost: '只能转发公开的动态', att_gone: '图片不存在', att_many: '最多 9 张图片', msg_att: '一条消息只能带一张图片',
  comment_empty: '评论不能为空', comment_len: '评论最多 300 字', comment_full: '这条动态评论已满', comment_gone: '评论不存在', forbidden: '没有权限',
};
const fail = (code, status = 400, extra) => json({ ok: false, error: EMSG[code] || code, code, ...(extra || {}) }, status);

function clean(s, max) {
  s = String(s == null ? '' : s).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  s = s.replace(/\n{4,}/g, '\n\n\n').trim();
  return Array.from(s).length > max ? null : s;
}
const cut = (s, n) => { const a = Array.from(String(s || '')); return a.length > n ? a.slice(0, n).join('') + '…' : a.join(''); };
const toInt = (x) => { const n = Math.floor(Number(x)); return Number.isFinite(n) && n > 0 ? n : 0; };
const marks = (a) => a.map(() => '?').join(',');

export async function onRequestOptions() { return new Response(null, { headers: cors }); }

// 浏览器直接打开 /api/social/ping：客户端也用它判断后端是否已经部署了社交功能
export async function onRequestGet({ env }) {
  if (!env.DB) return json({ ok: false, error: '数据库未绑定（变量名 DB）' }, 500);
  try { await ensureSchema(env.DB); await ensureSocialSchema(env.DB); return json({ ok: true, hint: 'social alive', social: 1 }); }
  catch (e) { return json({ ok: false, error: String((e && e.message) || e) }, 500); }
}

export async function onRequestPost(ctx) {
  try { return await route({ request: ctx.request, env: ctx.env, params: ctx.params, waitUntil: ctx.waitUntil ? ctx.waitUntil.bind(ctx) : null }); }
  catch (e) { return json({ ok: false, error: '服务器错误：' + (e && e.message ? e.message : e) }, 500); }
}

async function route({ request, env, params, waitUntil }) {
  const db = env.DB;
  if (!db) return json({ ok: false, error: '数据库未绑定（变量名 DB）' }, 500);
  const b = (await request.json().catch(() => null)) || {};
  let sess = null;
  if (b.token) {
    try { sess = await db.prepare('SELECT username, created_at FROM sessions WHERE token = ?').bind(String(b.token)).first(); } catch (e) {}
  }
  if (!sess || Date.now() - sess.created_at > SESSION_MS) return json({ ok: false, error: '登录已过期' }, 401);
  const user = sess.username;
  await recordAccess(db, request, env, user, 'visit', true, waitUntil, 'app');
  await ensureSchema(db);
  await ensureSocialSchema(db);
  const c = { db, b, user, now: Date.now(), isAdmin: ADMINS.includes(user.toLowerCase()) };
  const fn = Object.prototype.hasOwnProperty.call(ACTIONS, params.action) ? ACTIONS[params.action] : null;
  return fn ? fn(c) : json({ ok: false, error: 'not found' }, 404);
}

// ---------- 辅助：小喇叭 ----------
async function activeBulletins(c) {
  const { results } = await c.db.prepare('SELECT id, author, body, created_at, expires_at FROM bulletins WHERE expires_at > ?1 ORDER BY id DESC LIMIT ?2').bind(c.now, L.BULLETIN_ACTIVE).all();
  return results;
}

// ---------- 辅助：群 ----------
async function membership(c, gid) {
  return c.db.prepare(`SELECT g.id, g.name, g.owner, g.notice, g.created_at, m.from_id, m.read_id, m.muted
                       FROM g_groups g JOIN g_members m ON m.group_id = g.id AND m.username = ?2 WHERE g.id = ?1`).bind(toInt(gid), c.user).first();
}
const sysStmt = (c, gid, data) => c.db.prepare("INSERT INTO g_msgs (group_id, sender, body, kind, created_at) VALUES (?1, ?2, ?3, 'sys', ?4)")
  .bind(gid, c.user, JSON.stringify(data), c.now);
// 校验邀请名单：存在、不是自己、双方没有拉黑关系。出错返回 { bad: 名字 }。名单用 json_each 一次查完
async function checkInvitees(c, names) {
  const list = [...new Set((Array.isArray(names) ? names : []).map((x) => String(x).trim()).filter((x) => x && x !== c.user))];
  if (list.length > L.MEMBERS) return { tooMany: true };
  const { results } = await c.db.prepare(`SELECT u.username FROM users u WHERE u.username IN (SELECT value FROM json_each(?2))
      AND NOT EXISTS (SELECT 1 FROM blocks k WHERE (k.blocker = ?1 AND k.blocked = u.username) OR (k.blocker = u.username AND k.blocked = ?1))`)
    .bind(c.user, JSON.stringify(list)).all();
  const found = new Set(results.map((r) => r.username));
  const bad = list.find((n) => !found.has(n));
  return bad === undefined ? { list } : { bad };
}
const addMembers = (c, gid, users, from) => c.db.prepare('INSERT OR IGNORE INTO g_members (group_id, username, joined_at, from_id, read_id) SELECT ?1, value, ?2, ?3, ?3 FROM json_each(?4)')
  .bind(gid, c.now, from, JSON.stringify(users));
function parseMsg(r, user) {
  const sys = r.kind === 'sys';
  let data = null;
  if (sys) { try { data = JSON.parse(r.body); } catch (e) { data = {}; } }
  return { id: r.id, sender: r.sender, av: r.av || null, mine: !sys && r.sender === user, kind: r.kind, sys: data,
    body: sys || r.recalled ? '' : r.body, recalled: !!r.recalled, created_at: r.created_at };
}

// ---------- 辅助：动态 ----------
async function getVisible(c, id) {
  const v = momentVisible('m', c.user);
  return c.db.prepare(`SELECT m.* FROM moments m WHERE m.id = ? AND ${v.sql}`).bind(toInt(id), ...v.args).first();
}
const parseTags = (body) => {
  const out = [];
  for (const m of body.matchAll(/#([^#\n]{1,20})#/g)) {
    const t = m[1].trim();
    if (t && !out.some((x) => x.toLowerCase() === t.toLowerCase())) out.push(t);
    if (out.length >= L.TAGS) break;
  }
  return out;
};
async function parseMentions(c, body) {
  const names = [...new Set([...body.matchAll(/@([^\s@#:：,，。.!！?？;；、]{1,32})/g)].map((m) => m[1]))].slice(0, L.MENTIONS);
  const out = [];
  for (const n of names) {
    const u = await c.db.prepare('SELECT username FROM users WHERE username = ?1').bind(n).first();
    if (u && u.username !== c.user) out.push(u.username);
  }
  return out;
}
// 给动态列表补上图片、点赞人、评论、转发原文
async function decorate(c, rows, allComments) {
  if (!rows.length) return [];
  const { db, user } = c;
  const ids = rows.map((r) => r.id);
  const origIds = [...new Set(rows.map((r) => r.repost_of).filter(Boolean))];
  const origs = new Map();
  if (origIds.length) {
    const v = momentVisible('m', user);
    const { results } = await db.prepare(`SELECT m.*, a.updated_at AS av FROM moments m LEFT JOIN avatars a ON a.username = m.author WHERE m.id IN (${marks(origIds)}) AND ${v.sql}`).bind(...origIds, ...v.args).all();
    for (const r of results) origs.set(r.id, r);
  }
  const attIds = [...ids, ...origs.keys()];
  const atts = new Map();
  try {
    const { results } = await db.prepare(`SELECT a.ref, f.id, f.name, f.mime FROM drive_att a JOIN drive_files f ON f.id = a.file_id WHERE a.kind = 'moment' AND a.ref IN (${marks(attIds)}) ORDER BY a.rowid`).bind(...attIds).all();
    for (const r of results) { if (!atts.has(r.ref)) atts.set(r.ref, []); atts.get(r.ref).push({ id: r.id, name: r.name, mime: r.mime }); }
  } catch (e) {}
  const { results: likes } = await db.prepare(`SELECT moment_id, username FROM moment_likes WHERE moment_id IN (${marks(ids)}) ORDER BY created_at`).bind(...ids).all();
  const { results: coms } = await db.prepare(`SELECT k.id, k.moment_id, k.author, k.body, k.reply_to, k.created_at, a.updated_at AS av FROM moment_comments k LEFT JOIN avatars a ON a.username = k.author WHERE k.moment_id IN (${marks(ids)}) ORDER BY k.id`).bind(...ids).all();
  const { results: rp } = await db.prepare(`SELECT repost_of AS id, COUNT(*) AS n FROM moments WHERE repost_of IN (${marks(ids)}) GROUP BY repost_of`).bind(...ids).all();
  const reposts = new Map(rp.map((r) => [r.id, r.n]));
  return rows.map((r) => {
    const lk = likes.filter((x) => x.moment_id === r.id);
    const cm = coms.filter((x) => x.moment_id === r.id).map((x) => ({ id: x.id, author: x.author, av: x.av || null, body: x.body, reply_to: x.reply_to, created_at: x.created_at, can_delete: c.isAdmin || x.author === user || r.author === user }));
    const o = r.repost_of ? origs.get(r.repost_of) : null;
    return {
      id: r.id, author: r.author, av: r.av || null, body: r.body, vis: r.vis, created_at: r.created_at,
      atts: atts.get(r.id) || [],
      like_count: lk.length, liked: lk.some((x) => x.username === user), likers: lk.slice(0, L.LIKERS).map((x) => x.username),
      comment_count: cm.length, comments: allComments ? cm : cm.slice(-L.PREVIEW),
      repost_count: reposts.get(r.id) || 0,
      repost: !r.repost_of ? null : o ? { id: o.id, author: o.author, av: o.av || null, body: o.body, created_at: o.created_at, atts: atts.get(o.id) || [] } : { gone: true },
      can_delete: c.isAdmin || r.author === user,
    };
  });
}

// ---------- 通知：直接从现有数据里算，不需要在发帖 / 点赞时另外写一份 ----------
async function collectNotifs(c, since, limit) {
  const { db, user } = c;
  const noBlock = (col) => `NOT EXISTS (SELECT 1 FROM blocks k WHERE k.blocker = ?1 AND k.blocked = ${col})`;
  const noHide = (col) => (c.isAdmin ? '1' : `NOT EXISTS (SELECT 1 FROM post_hidden h WHERE h.post_id = ${col} AND h.username = ?1)`);
  const queries = [
    // 回复了我的帖子
    `SELECT 'post_reply' AS type, r.author AS actor, r.created_at AS at, r.post_id AS ref, r.id AS sub, substr(r.body, 1, 60) AS excerpt
       FROM replies r JOIN posts p ON p.id = r.post_id WHERE p.author = ?1 AND r.author != ?1 AND r.deleted = 0 AND r.created_at > ?2 AND ${noBlock('r.author')} ORDER BY r.created_at DESC LIMIT ?3`,
    // 回复了我的评论（帖子不是我的，避免重复）
    `SELECT 'comment_reply' AS type, r.author AS actor, r.created_at AS at, r.post_id AS ref, r.id AS sub, substr(r.body, 1, 60) AS excerpt
       FROM replies r JOIN replies q ON q.id = r.parent_id JOIN posts p ON p.id = r.post_id
       WHERE q.author = ?1 AND p.author != ?1 AND r.author != ?1 AND r.deleted = 0 AND r.created_at > ?2 AND ${noBlock('r.author')} AND ${noHide('p.id')} ORDER BY r.created_at DESC LIMIT ?3`,
    `SELECT 'post_like' AS type, l.username AS actor, l.created_at AS at, l.post_id AS ref, 0 AS sub, substr(p.title, 1, 60) AS excerpt
       FROM likes l JOIN posts p ON p.id = l.post_id WHERE p.author = ?1 AND l.username != ?1 AND l.created_at > ?2 AND ${noBlock('l.username')} ORDER BY l.created_at DESC LIMIT ?3`,
    `SELECT 'comment_like' AS type, l.username AS actor, l.created_at AS at, r.post_id AS ref, r.id AS sub, substr(r.body, 1, 60) AS excerpt
       FROM reply_likes l JOIN replies r ON r.id = l.reply_id JOIN posts p ON p.id = r.post_id WHERE r.author = ?1 AND l.username != ?1 AND l.created_at > ?2 AND ${noBlock('l.username')} AND ${noHide('p.id')} ORDER BY l.created_at DESC LIMIT ?3`,
    `SELECT 'follow' AS type, f.follower AS actor, f.created_at AS at, 0 AS ref, 0 AS sub, '' AS excerpt
       FROM follows f WHERE f.followee = ?1 AND f.created_at > ?2 AND ${noBlock('f.follower')} ORDER BY f.created_at DESC LIMIT ?3`,
    `SELECT 'moment_like' AS type, l.username AS actor, l.created_at AS at, l.moment_id AS ref, 0 AS sub, substr(m.body, 1, 60) AS excerpt
       FROM moment_likes l JOIN moments m ON m.id = l.moment_id WHERE m.author = ?1 AND l.username != ?1 AND l.created_at > ?2 AND ${noBlock('l.username')} ORDER BY l.created_at DESC LIMIT ?3`,
    `SELECT 'moment_comment' AS type, k.author AS actor, k.created_at AS at, k.moment_id AS ref, k.id AS sub, substr(k.body, 1, 60) AS excerpt
       FROM moment_comments k JOIN moments m ON m.id = k.moment_id WHERE (m.author = ?1 OR k.reply_to = ?1) AND k.author != ?1 AND k.created_at > ?2 AND ${noBlock('k.author')} ORDER BY k.created_at DESC LIMIT ?3`,
    `SELECT 'repost' AS type, n.author AS actor, n.created_at AS at, n.id AS ref, 0 AS sub, substr(n.body, 1, 60) AS excerpt
       FROM moments n JOIN moments m ON m.id = n.repost_of WHERE m.author = ?1 AND n.author != ?1 AND n.vis = 'public' AND n.created_at > ?2 AND ${noBlock('n.author')} ORDER BY n.created_at DESC LIMIT ?3`,
  ];
  let all = [];
  for (const q of queries) all = all.concat((await db.prepare(q).bind(user, since, limit).all()).results);
  // @我：只提醒我现在看得到的动态
  const v = momentVisible('m', user);
  const { results: at } = await db.prepare(`SELECT 'mention' AS type, m.author AS actor, x.created_at AS at, m.id AS ref, 0 AS sub, substr(m.body, 1, 60) AS excerpt
      FROM moment_mentions x JOIN moments m ON m.id = x.moment_id WHERE x.username = ? AND x.created_at > ? AND ${v.sql} ORDER BY x.created_at DESC LIMIT ?`)
    .bind(user, since, ...v.args, limit).all();
  all = all.concat(at);
  all.sort((a, b) => b.at - a.at);
  return all.slice(0, limit);
}
async function seenAt(c) {
  const r = await c.db.prepare('SELECT seen_at FROM notif_seen WHERE username = ?1').bind(c.user).first();
  return r ? r.seen_at : 0;
}
async function unreadCounts(c, notifCount) {
  const dm = await c.db.prepare(`SELECT COUNT(*) AS n FROM dm_msgs m JOIN dm_convs v ON v.id = m.conv_id
      WHERE m.sender != ?1 AND m.recalled = 0 AND (v.user_a = ?1 OR v.user_b = ?1)
        AND m.id > (CASE WHEN v.user_a = ?1 THEN MAX(v.a_read, v.a_clear) ELSE MAX(v.b_read, v.b_clear) END)`).bind(c.user).first();
  const group = await c.db.prepare(`SELECT COUNT(*) AS n FROM g_members me JOIN g_msgs m ON m.group_id = me.group_id AND m.id > me.read_id
      WHERE me.username = ?1 AND me.muted = 0 AND m.sender != ?1 AND m.kind = 'text' AND m.recalled = 0`).bind(c.user).first();
  const notif = notifCount !== undefined ? notifCount : (await collectNotifs(c, await seenAt(c), 100)).length;
  return { dm: dm.n, group: group.n, notif };
}

const ACTIONS = {
  // ========== 群聊 ==========
  async group_create(c) {
    const name = clean(String(c.b.name || '').replace(/\s+/g, ' '), L.GROUP_NAME);
    if (!name) return fail('group_name');
    const inv = await checkInvitees(c, c.b.members);
    if (inv.bad) return fail('group_nouser', 400, { nouser: inv.bad });
    if (inv.tooMany || inv.list.length + 1 > L.MEMBERS) return fail('group_full');
    if (!inv.list.length) return fail('group_members');
    const owned = await c.db.prepare('SELECT COUNT(*) AS n FROM g_groups WHERE owner = ?1').bind(c.user).first();
    if (!c.isAdmin && owned.n >= L.GROUPS_OWNED) return fail('group_many', 429);
    const r = await c.db.prepare('INSERT INTO g_groups (name, owner, created_at, last_at) VALUES (?1, ?2, ?3, ?3)').bind(name, c.user, c.now).run();
    const id = r.meta.last_row_id;
    await c.db.batch([
      addMembers(c, id, [c.user, ...inv.list], 0),
      sysStmt(c, id, { t: 'create', by: c.user, users: inv.list }),
    ]);
    return json({ ok: true, id });
  },

  async group_list(c) {
    const { results } = await c.db.prepare(`SELECT g.id, g.name, g.owner, g.last_at, me.muted,
          (SELECT COUNT(*) FROM g_members x WHERE x.group_id = g.id) AS members,
          (SELECT COUNT(*) FROM g_msgs m WHERE m.group_id = g.id AND m.id > me.read_id AND m.sender != ?1 AND m.kind = 'text' AND m.recalled = 0) AS unread,
          (SELECT MAX(m.id) FROM g_msgs m WHERE m.group_id = g.id AND m.id > me.from_id) AS last_id
        FROM g_members me JOIN g_groups g ON g.id = me.group_id WHERE me.username = ?1 ORDER BY g.last_at DESC LIMIT 100`).bind(c.user).all();
    const lastIds = results.map((g) => g.last_id).filter(Boolean);
    const lasts = new Map();
    if (lastIds.length) {
      const q = await c.db.prepare('SELECT * FROM g_msgs WHERE id IN (SELECT value FROM json_each(?1))').bind(JSON.stringify(lastIds)).all();
      for (const m of q.results) lasts.set(m.id, m);
    }
    const out = results.map((g) => {
      const lm = lasts.has(g.last_id) ? parseMsg(lasts.get(g.last_id), c.user) : null;
      if (lm) lm.body = cut(lm.body, 60);
      return { id: g.id, name: g.name, owner: g.owner, members: g.members, muted: !!g.muted, unread: g.unread, last_at: g.last_at, last: lm };
    });
    return json({ ok: true, me: c.user, groups: out });
  },

  async group_info(c) {
    const g = await membership(c, c.b.id);
    if (!g) return fail('group_gone', 404);
    const { results } = await c.db.prepare('SELECT m.username, a.updated_at AS av FROM g_members m LEFT JOIN avatars a ON a.username = m.username WHERE m.group_id = ?1 ORDER BY m.joined_at, m.rowid').bind(g.id).all();
    return json({ ok: true, me: c.user, group: { id: g.id, name: g.name, owner: g.owner, notice: g.notice, muted: !!g.muted, created_at: g.created_at }, members: results });
  },

  // 聊天记录；after 只取新消息（轮询），before 往前翻；读取即标记已读
  async group_messages(c) {
    const g = await membership(c, c.b.id);
    if (!g) return fail('group_gone', 404);
    const after = toInt(c.b.after), before = toInt(c.b.before);
    const sel = 'SELECT m.*, a.updated_at AS av FROM g_msgs m LEFT JOIN avatars a ON a.username = m.sender WHERE m.group_id = ?1 AND m.id > ?2';
    let rows;
    if (after) rows = (await c.db.prepare(`${sel} ORDER BY m.id LIMIT ?3`).bind(g.id, Math.max(after, g.from_id), L.MSG_PAGE).all()).results;
    else if (before) rows = (await c.db.prepare(`${sel} AND m.id < ?3 ORDER BY m.id DESC LIMIT ?4`).bind(g.id, g.from_id, before, L.MSG_PAGE + 1).all()).results.reverse();
    else rows = (await c.db.prepare(`${sel} ORDER BY m.id DESC LIMIT ?3`).bind(g.id, g.from_id, L.MSG_PAGE + 1).all()).results.reverse();
    let hasMore = false;
    if (!after && rows.length > L.MSG_PAGE) { hasMore = true; rows = rows.slice(1); }
    const max = rows.length ? rows[rows.length - 1].id : 0;
    if (max && !before) await c.db.prepare('UPDATE g_members SET read_id = MAX(read_id, ?3) WHERE group_id = ?1 AND username = ?2').bind(g.id, c.user, max).run();
    // 最近撤回的消息 id：轮询时让别人屏幕上的消息也变成“已撤回”
    const { results: rc } = await c.db.prepare('SELECT id FROM g_msgs WHERE group_id = ?1 AND recalled = 1 AND created_at > ?2').bind(g.id, c.now - L.RECALL_MS - 60000).all();
    const atts = new Map();
    if (rows.length) {
      try {
        const { results } = await c.db.prepare(`SELECT a.ref, f.id, f.mime FROM drive_att a JOIN drive_files f ON f.id = a.file_id WHERE a.kind = 'gmsg' AND a.ref IN (${marks(rows)})`).bind(...rows.map((r) => r.id)).all();
        for (const r of results) { if (!atts.has(r.ref)) atts.set(r.ref, []); atts.get(r.ref).push({ id: r.id, kind: 'img', mime: r.mime }); }
      } catch (e) {}
    }
    return json({ ok: true, me: c.user, group: { id: g.id, name: g.name, owner: g.owner, notice: g.notice, muted: !!g.muted }, hasMore, recalled: rc.map((x) => x.id), messages: rows.map((r) => ({ ...parseMsg(r, c.user), atts: r.recalled ? [] : (atts.get(r.id) || []) })) });
  },

  async group_send(c) {
    const g = await membership(c, c.b.id);
    if (!g) return fail('group_gone', 404);
    const body = clean(c.b.body, L.MSG);
    if (body === null) return fail('msg_len');
    const att = Array.isArray(c.b.att) ? c.b.att.map(String).filter((x) => /^[0-9a-f]{24}$/.test(x)) : [];
    if (att.length > 1) return fail('msg_att');
    if (att.length && !(await c.db.prepare("SELECT 1 AS x FROM drive_files WHERE owner = ?1 AND kind = 'img' AND id = ?2").bind(c.user, att[0]).first())) return fail('att_gone');
    if (!body && !att.length) return fail('msg_empty');
    const last = await c.db.prepare("SELECT MAX(created_at) AS t FROM g_msgs WHERE sender = ?1 AND kind = 'text'").bind(c.user).first();
    if (last && last.t && c.now - last.t < L.MSG_GAP_MS) return fail('too_fast', 429);
    const day = await c.db.prepare('SELECT COUNT(*) AS n FROM g_msgs WHERE sender = ?1 AND created_at > ?2').bind(c.user, c.now - 86400000).first();
    if (day.n >= L.MSG_DAILY) return fail('msg_limit', 429);
    const r = await c.db.prepare('INSERT INTO g_msgs (group_id, sender, body, created_at) VALUES (?1, ?2, ?3, ?4)').bind(g.id, c.user, body, c.now).run();
    const mid = r.meta.last_row_id;
    if (att.length) await c.db.prepare("INSERT OR IGNORE INTO drive_att (file_id, kind, ref) VALUES (?1, 'gmsg', ?2)").bind(att[0], mid).run();
    await c.db.batch([
      c.db.prepare('UPDATE g_groups SET last_at = ?2 WHERE id = ?1').bind(g.id, c.now),
      c.db.prepare('UPDATE g_members SET read_id = ?3 WHERE group_id = ?1 AND username = ?2').bind(g.id, c.user, mid),
    ]);
    return json({ ok: true, id: mid, created_at: c.now });
  },

  async group_recall(c) {
    const m = await c.db.prepare('SELECT * FROM g_msgs WHERE id = ?1').bind(toInt(c.b.id)).first();
    if (!m || m.sender !== c.user || m.kind !== 'text' || !(await membership(c, m.group_id))) return fail('msg_gone', 404);
    if (!m.recalled && c.now - m.created_at > L.RECALL_MS) return fail('recall_time');
    await c.db.prepare("UPDATE g_msgs SET recalled = 1, body = '' WHERE id = ?1").bind(m.id).run();
    await dropMessageImages(c.db, m.id);
    return json({ ok: true });
  },

  async group_invite(c) {
    const g = await membership(c, c.b.id);
    if (!g) return fail('group_gone', 404);
    const inv = await checkInvitees(c, c.b.users);
    if (inv.bad) return fail('group_nouser', 400, { nouser: inv.bad });
    if (inv.tooMany) return fail('group_full');
    const { results } = await c.db.prepare('SELECT username FROM g_members WHERE group_id = ?1').bind(g.id).all();
    const have = new Set(results.map((x) => x.username));
    const add = inv.list.filter((u) => !have.has(u));
    if (!add.length) return fail('group_members');
    if (have.size + add.length > L.MEMBERS) return fail('group_full');
    const max = (await c.db.prepare('SELECT MAX(id) AS m FROM g_msgs WHERE group_id = ?1').bind(g.id).first()).m || 0;
    await c.db.batch([
      addMembers(c, g.id, add, max),
      sysStmt(c, g.id, { t: 'invite', by: c.user, users: add }),
      c.db.prepare('UPDATE g_groups SET last_at = ?2 WHERE id = ?1').bind(g.id, c.now),
    ]);
    return json({ ok: true, added: add });
  },

  async group_leave(c) {
    const g = await membership(c, c.b.id);
    if (!g) return fail('group_gone', 404);
    await c.db.batch([
      c.db.prepare('DELETE FROM g_members WHERE group_id = ?1 AND username = ?2').bind(g.id, c.user),
      sysStmt(c, g.id, { t: 'leave', by: c.user }),
    ]);
    await afterLeave(c.db, g.id);
    return json({ ok: true });
  },

  async group_kick(c) {
    const g = await membership(c, c.b.id);
    if (!g) return fail('group_gone', 404);
    if (g.owner !== c.user) return fail('group_owner', 403);
    const target = String(c.b.user || '');
    if (target === c.user || !(await c.db.prepare('SELECT 1 AS x FROM g_members WHERE group_id = ?1 AND username = ?2').bind(g.id, target).first())) return fail('forbidden', 400);
    await c.db.batch([
      c.db.prepare('DELETE FROM g_members WHERE group_id = ?1 AND username = ?2').bind(g.id, target),
      sysStmt(c, g.id, { t: 'kick', by: c.user, users: [target] }),
    ]);
    return json({ ok: true });
  },

  // 改群名 / 公告（群主）
  async group_update(c) {
    const g = await membership(c, c.b.id);
    if (!g) return fail('group_gone', 404);
    if (g.owner !== c.user) return fail('group_owner', 403);
    const name = c.b.name === undefined ? g.name : clean(String(c.b.name).replace(/\s+/g, ' '), L.GROUP_NAME);
    if (!name) return fail('group_name');
    const notice = c.b.notice === undefined ? g.notice : clean(c.b.notice, L.NOTICE);
    if (notice === null) return fail('group_notice');
    const st = [c.db.prepare('UPDATE g_groups SET name = ?2, notice = ?3 WHERE id = ?1').bind(g.id, name, notice)];
    if (name !== g.name) st.push(sysStmt(c, g.id, { t: 'rename', by: c.user, name }));
    if (notice !== g.notice) st.push(sysStmt(c, g.id, { t: 'notice', by: c.user, name: cut(notice, 60) }));
    await c.db.batch(st);
    return json({ ok: true });
  },

  async group_mute(c) {
    const g = await membership(c, c.b.id);
    if (!g) return fail('group_gone', 404);
    await c.db.prepare('UPDATE g_members SET muted = ?3 WHERE group_id = ?1 AND username = ?2').bind(g.id, c.user, c.b.on ? 1 : 0).run();
    return json({ ok: true, muted: !!c.b.on });
  },

  async group_dissolve(c) {
    const g = await membership(c, c.b.id);
    if (!g) return fail('group_gone', 404);
    if (g.owner !== c.user) return fail('group_owner', 403);
    await removeGroup(c.db, g.id);
    return json({ ok: true });
  },

  // ========== 动态 ==========
  async moment_create(c) {
    let body = clean(c.b.body, L.MOMENT);
    if (body === null) return fail('moment_len');
    const vis = ['public', 'friends', 'self'].includes(c.b.vis) ? c.b.vis : 'public';
    let repost = null;
    if (c.b.repost_of) {
      let o = await getVisible(c, c.b.repost_of);
      if (!o) return fail('moment_gone', 404);
      if (o.repost_of) { o = await getVisible(c, o.repost_of); if (!o) return fail('moment_gone', 404); }   // 转发链统一指向原文
      if (o.vis !== 'public') return fail('moment_repost', 403);
      repost = o.id;
    }
    const ids = [...new Set((Array.isArray(c.b.att) ? c.b.att : []).map(String).filter((x) => /^[0-9a-f]{24}$/.test(x)))];
    if (ids.length > L.IMGS) return fail('att_many');
    if (ids.length) {
      const { results } = await c.db.prepare(`SELECT id FROM drive_files WHERE owner = ? AND kind = 'img' AND id IN (${marks(ids)})`).bind(c.user, ...ids).all();
      if (results.length !== ids.length) return fail('att_gone');
    }
    if (!body && !ids.length && !repost) return fail('moment_empty');
    const last = await c.db.prepare('SELECT MAX(created_at) AS t FROM moments WHERE author = ?1').bind(c.user).first();
    if (!c.isAdmin && last && last.t && c.now - last.t < L.MOMENT_GAP_MS) return fail('too_fast', 429);
    const day = await c.db.prepare('SELECT COUNT(*) AS n FROM moments WHERE author = ?1 AND created_at > ?2').bind(c.user, c.now - 86400000).first();
    if (!c.isAdmin && day.n >= L.MOMENT_DAILY) return fail('moment_limit', 429);
    const r = await c.db.prepare('INSERT INTO moments (author, body, vis, repost_of, created_at) VALUES (?1, ?2, ?3, ?4, ?5)').bind(c.user, body, vis, repost, c.now).run();
    const id = r.meta.last_row_id;
    const st = ids.map((f) => c.db.prepare("INSERT OR IGNORE INTO drive_att (file_id, kind, ref) VALUES (?1, 'moment', ?2)").bind(f, id));
    for (const t of parseTags(body)) st.push(c.db.prepare('INSERT OR IGNORE INTO moment_tags (moment_id, tag) VALUES (?1, ?2)').bind(id, t));
    if (vis !== 'self') for (const u of await parseMentions(c, body)) st.push(c.db.prepare('INSERT OR IGNORE INTO moment_mentions (moment_id, username, created_at) VALUES (?1, ?2, ?3)').bind(id, u, c.now));
    if (st.length) await c.db.batch(st);
    return json({ ok: true, id });
  },

  // feed: all 广场 / following 关注 / user 某人；tag 话题；q 搜索；before 翻页
  async moment_list(c) {
    const v = momentVisible('m', c.user);
    const where = [v.sql], args = [...v.args];
    if (c.b.feed === 'following') { where.push('(m.author = ? OR m.author IN (SELECT followee FROM follows WHERE follower = ?))'); args.push(c.user, c.user); }
    if (c.b.feed === 'user') { where.push('m.author = ?'); args.push(String(c.b.name || '')); }
    const tag = clean(String(c.b.tag || '').replace(/^#+|#+$/g, ''), 20);
    if (tag) { where.push('m.id IN (SELECT moment_id FROM moment_tags WHERE tag = ?)'); args.push(tag); }
    const q = clean(String(c.b.q || ''), 30);
    if (q) { where.push("m.body LIKE ? ESCAPE '\\'"); args.push('%' + q.replace(/[\\%_]/g, (x) => '\\' + x) + '%'); }
    const before = toInt(c.b.before);
    if (before) { where.push('m.id < ?'); args.push(before); }
    const { results } = await c.db.prepare(`SELECT m.*, a.updated_at AS av FROM moments m LEFT JOIN avatars a ON a.username = m.author WHERE ${where.join(' AND ')} ORDER BY m.id DESC LIMIT ?`)
      .bind(...args, L.MOMENT_PAGE + 1).all();
    return json({ ok: true, me: c.user, moments: await decorate(c, results.slice(0, L.MOMENT_PAGE)), hasMore: results.length > L.MOMENT_PAGE });
  },

  async moment_get(c) {
    const m = await getVisible(c, c.b.id);
    if (!m) return fail('moment_gone', 404);
    const av = await c.db.prepare('SELECT updated_at FROM avatars WHERE username = ?1').bind(m.author).first();
    const [out] = await decorate(c, [{ ...m, av: av ? av.updated_at : null }], true);
    return json({ ok: true, me: c.user, moment: out });
  },

  async moment_delete(c) {
    const m = await c.db.prepare('SELECT id, author FROM moments WHERE id = ?1').bind(toInt(c.b.id)).first();
    if (!m || (m.author !== c.user && !c.isAdmin)) return fail('moment_gone', 404);
    await removeMoment(c.db, m.id);
    return json({ ok: true });
  },

  async moment_like(c) {
    const m = await getVisible(c, c.b.id);
    if (!m) return fail('moment_gone', 404);
    const had = await c.db.prepare('SELECT 1 AS x FROM moment_likes WHERE moment_id = ?1 AND username = ?2').bind(m.id, c.user).first();
    const want = c.b.on === undefined ? !had : !!c.b.on;
    if (want && !had) await c.db.prepare('INSERT OR IGNORE INTO moment_likes (moment_id, username, created_at) VALUES (?1, ?2, ?3)').bind(m.id, c.user, c.now).run();
    if (!want && had) await c.db.prepare('DELETE FROM moment_likes WHERE moment_id = ?1 AND username = ?2').bind(m.id, c.user).run();
    const n = await c.db.prepare('SELECT COUNT(*) AS n FROM moment_likes WHERE moment_id = ?1').bind(m.id).first();
    return json({ ok: true, liked: want, count: n.n });
  },

  async moment_comment(c) {
    const m = await getVisible(c, c.b.id);
    if (!m) return fail('moment_gone', 404);
    const body = clean(c.b.body, L.COMMENT);
    if (body === null) return fail('comment_len');
    if (!body) return fail('comment_empty');
    const n = await c.db.prepare('SELECT COUNT(*) AS n FROM moment_comments WHERE moment_id = ?1').bind(m.id).first();
    if (n.n >= L.COMMENTS_MAX) return fail('comment_full');
    const last = await c.db.prepare('SELECT MAX(created_at) AS t FROM moment_comments WHERE author = ?1').bind(c.user).first();
    if (!c.isAdmin && last && last.t && c.now - last.t < L.COMMENT_GAP_MS) return fail('too_fast', 429);
    let replyTo = null;
    if (c.b.reply_to) {
      const p = await c.db.prepare('SELECT author FROM moment_comments WHERE id = ?1 AND moment_id = ?2').bind(toInt(c.b.reply_to), m.id).first();
      if (!p) return fail('comment_gone', 404);
      replyTo = p.author;
    }
    const r = await c.db.prepare('INSERT INTO moment_comments (moment_id, author, body, reply_to, created_at) VALUES (?1, ?2, ?3, ?4, ?5)').bind(m.id, c.user, body, replyTo, c.now).run();
    return json({ ok: true, id: r.meta.last_row_id });
  },

  // 评论作者、动态作者、管理员可删
  async moment_comment_delete(c) {
    const k = await c.db.prepare('SELECT k.id, k.author, m.author AS owner FROM moment_comments k JOIN moments m ON m.id = k.moment_id WHERE k.id = ?1').bind(toInt(c.b.id)).first();
    if (!k || !(c.isAdmin || k.author === c.user || k.owner === c.user)) return fail('comment_gone', 404);
    await c.db.prepare('DELETE FROM moment_comments WHERE id = ?1').bind(k.id).run();
    return json({ ok: true });
  },

  // 热搜：近 7 天公开动态里的热门话题 + 热门帖子
  async hot(c) {
    const since = c.now - 7 * 86400000;
    const { results: tags } = await c.db.prepare(`SELECT t.tag AS tag, COUNT(*) AS n,
          SUM((SELECT COUNT(*) FROM moment_likes l WHERE l.moment_id = m.id) + (SELECT COUNT(*) FROM moment_comments k WHERE k.moment_id = m.id)) AS heat
        FROM moment_tags t JOIN moments m ON m.id = t.moment_id WHERE m.vis = 'public' AND m.created_at > ?1
        GROUP BY t.tag COLLATE NOCASE ORDER BY (COUNT(*) * 3 + heat) DESC LIMIT 10`).bind(since).all();
    const hidden = c.isAdmin ? '' : 'AND NOT EXISTS (SELECT 1 FROM post_hidden h WHERE h.post_id = p.id AND h.username = ?2)';
    const st = c.db.prepare(`SELECT p.id, p.title, p.author, p.reply_count, (SELECT COUNT(*) FROM likes l WHERE l.post_id = p.id) AS like_count
        FROM posts p WHERE p.last_at > ?1 ${hidden} ORDER BY (p.reply_count * 2 + like_count) DESC, p.last_at DESC LIMIT 10`);
    const { results: posts } = await (c.isAdmin ? st.bind(since) : st.bind(since, c.user)).all();
    return json({ ok: true, tags: tags.map((t) => ({ tag: t.tag, count: t.n, heat: t.n * 3 + (t.heat || 0) })), posts });
  },

  // ========== 小喇叭（广播公告）==========
  // bulletin_list：所有登录用户；返回还没到截止时间的广播，新的在前
  async bulletin_list(c) { return json({ ok: true, now: c.now, items: await activeBulletins(c) }); },
  // bulletin_add：仅 admin / root。expires_at（毫秒时间戳）或 hours（小时数）二选一
  async bulletin_add(c) {
    if (!c.isAdmin) return fail('forbidden', 403);
    const body = clean(c.b.body, L.BULLETIN);
    if (body === null) return fail('bulletin_len');
    if (!body) return fail('bulletin_empty');
    const until = c.b.expires_at ? Math.floor(Number(c.b.expires_at)) : c.now + Math.floor(Number(c.b.hours) * 3600000);
    if (!Number.isFinite(until) || until < c.now + L.BULLETIN_MIN_MS || until > c.now + L.BULLETIN_MAX_MS) return fail('bulletin_time');
    if ((await activeBulletins(c)).length >= L.BULLETIN_ACTIVE) return fail('bulletin_full');
    const r = await c.db.prepare('INSERT INTO bulletins (author, body, created_at, expires_at) VALUES (?1, ?2, ?3, ?4)').bind(c.user, body, c.now, until).run();
    return json({ ok: true, id: r.meta.last_row_id });
  },
  // bulletin_delete：仅 admin / root，提前结束一条广播
  async bulletin_delete(c) {
    if (!c.isAdmin) return fail('forbidden', 403);
    const r = await c.db.prepare('DELETE FROM bulletins WHERE id = ?1').bind(toInt(c.b.id)).run();
    if (!r.meta.changes) return fail('bulletin_gone', 404);
    await c.db.prepare('DELETE FROM bulletins WHERE expires_at < ?1').bind(c.now - 30 * 86400000).run();   // 顺手清理一个月前过期的
    return json({ ok: true });
  },

  // ========== 通知 / 同步 ==========
  async notif_list(c) {
    const seen = await seenAt(c);
    const list = await collectNotifs(c, 0, L.NOTIF);
    const names = [...new Set(list.map((x) => x.actor))];
    const av = new Map();
    if (names.length) {
      const { results } = await c.db.prepare(`SELECT username, updated_at FROM avatars WHERE username IN (${marks(names)})`).bind(...names).all();
      for (const r of results) av.set(r.username, r.updated_at);
    }
    return json({ ok: true, seen_at: seen, items: list.map((x) => ({ ...x, av: av.get(x.actor) || null, unread: x.at > seen })) });
  },

  async notif_read(c) {
    await c.db.prepare('INSERT INTO notif_seen (username, seen_at) VALUES (?1, ?2) ON CONFLICT(username) DO UPDATE SET seen_at = ?2').bind(c.user, c.now).run();
    return json({ ok: true });
  },

  async unread(c) { return json({ ok: true, unread: await unreadCounts(c) }); },

  // App 后台轮询：返回未读数，以及 since 之后的新私信 / 群消息 / 通知（用来弹系统通知）。不会把消息标记为已读。
  // 第一次调用不传 since，只返回未读数和当前时间。查询向前多看 5 秒，客户端按 id 去重。
  async sync(c) {
    const unseen = await collectNotifs(c, await seenAt(c), 100);   // 只算一次，省查询次数
    const out = { ok: true, now: c.now, unread: await unreadCounts(c, unseen.length), dm: [], groups: [], notifs: [] };
    out.bulletins = await activeBulletins(c);
    const since = toInt(c.b.since);
    if (!since) return json(out);
    const from = Math.max(since - 5000, c.now - 3 * 86400000);
    out.dm = (await c.db.prepare(`SELECT m.id, m.sender AS "from", substr(m.body, 1, 100) AS body, m.created_at AS at FROM dm_msgs m JOIN dm_convs v ON v.id = m.conv_id
        WHERE (v.user_a = ?1 OR v.user_b = ?1) AND m.sender != ?1 AND m.recalled = 0 AND m.created_at > ?2
          AND m.id > (CASE WHEN v.user_a = ?1 THEN MAX(v.a_read, v.a_clear) ELSE MAX(v.b_read, v.b_clear) END)
        ORDER BY m.id DESC LIMIT ?3`).bind(c.user, from, L.SYNC).all()).results.reverse();
    out.groups = (await c.db.prepare(`SELECT m.id, g.id AS group_id, g.name AS "group", m.sender AS "from", substr(m.body, 1, 100) AS body, m.created_at AS at
        FROM g_members me JOIN g_msgs m ON m.group_id = me.group_id AND m.id > me.read_id JOIN g_groups g ON g.id = m.group_id
        WHERE me.username = ?1 AND me.muted = 0 AND m.sender != ?1 AND m.kind = 'text' AND m.recalled = 0 AND m.created_at > ?2
          AND NOT EXISTS (SELECT 1 FROM blocks k WHERE k.blocker = ?1 AND k.blocked = m.sender)
        ORDER BY m.id DESC LIMIT ?3`).bind(c.user, from, L.SYNC).all()).results.reverse();
    out.notifs = unseen.filter((x) => x.at > from).slice(0, L.SYNC);
    return json(out);
  },
};
