// 群聊 / 动态 / 通知 的公共部分：建表、注销账号时的清理、改名、动态图片的访问权限。
// 账号接口（api/[action].js）、论坛接口（api/forum/[action].js）和社交接口（api/social/[action].js）共用。

export const SOCIAL_SCHEMA = [
  // 群聊：g_members.read_id 是已读到的最大消息 id；from_id 是入群时的最大消息 id（入群前的聊天记录看不到）
  "CREATE TABLE IF NOT EXISTS g_groups (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, owner TEXT NOT NULL, notice TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, last_at INTEGER NOT NULL)",
  'CREATE TABLE IF NOT EXISTS g_members (group_id INTEGER NOT NULL, username TEXT NOT NULL, joined_at INTEGER NOT NULL, from_id INTEGER NOT NULL DEFAULT 0, read_id INTEGER NOT NULL DEFAULT 0, muted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (group_id, username))',
  'CREATE INDEX IF NOT EXISTS idx_gm_user ON g_members (username)',
  "CREATE TABLE IF NOT EXISTS g_msgs (id INTEGER PRIMARY KEY AUTOINCREMENT, group_id INTEGER NOT NULL, sender TEXT NOT NULL, body TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'text', recalled INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)",
  'CREATE INDEX IF NOT EXISTS idx_gmsg_group ON g_msgs (group_id, id)',
  'CREATE INDEX IF NOT EXISTS idx_gmsg_sender ON g_msgs (sender, created_at)',
  // 动态（朋友圈 / 微博）：vis = public 所有登录同学 / friends 互相关注 / self 仅自己
  "CREATE TABLE IF NOT EXISTS moments (id INTEGER PRIMARY KEY AUTOINCREMENT, author TEXT NOT NULL, body TEXT NOT NULL, vis TEXT NOT NULL DEFAULT 'public', repost_of INTEGER, created_at INTEGER NOT NULL)",
  'CREATE INDEX IF NOT EXISTS idx_moments_author ON moments (author, id)',
  'CREATE INDEX IF NOT EXISTS idx_moments_time ON moments (created_at)',
  'CREATE TABLE IF NOT EXISTS moment_likes (moment_id INTEGER NOT NULL, username TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (moment_id, username))',
  'CREATE INDEX IF NOT EXISTS idx_mlikes_user ON moment_likes (username)',
  'CREATE TABLE IF NOT EXISTS moment_comments (id INTEGER PRIMARY KEY AUTOINCREMENT, moment_id INTEGER NOT NULL, author TEXT NOT NULL, body TEXT NOT NULL, reply_to TEXT, created_at INTEGER NOT NULL)',
  'CREATE INDEX IF NOT EXISTS idx_mcom_moment ON moment_comments (moment_id, id)',
  'CREATE INDEX IF NOT EXISTS idx_mcom_author ON moment_comments (author, created_at)',
  'CREATE TABLE IF NOT EXISTS moment_tags (moment_id INTEGER NOT NULL, tag TEXT NOT NULL COLLATE NOCASE, PRIMARY KEY (moment_id, tag))',
  'CREATE INDEX IF NOT EXISTS idx_mtag_tag ON moment_tags (tag, moment_id)',
  'CREATE TABLE IF NOT EXISTS moment_mentions (moment_id INTEGER NOT NULL, username TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (moment_id, username))',
  'CREATE INDEX IF NOT EXISTS idx_mmention_user ON moment_mentions (username, created_at)',
  // 小喇叭（广播公告）：管理员发布，到 expires_at 之前在各端顶部滚动显示
  'CREATE TABLE IF NOT EXISTS bulletins (id INTEGER PRIMARY KEY AUTOINCREMENT, author TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)',
  'CREATE INDEX IF NOT EXISTS idx_bulletins_exp ON bulletins (expires_at)',
  // 通知“看到哪儿了”
  'CREATE TABLE IF NOT EXISTS notif_seen (username TEXT PRIMARY KEY, seen_at INTEGER NOT NULL)',
];

let ready = false;
export async function ensureSocialSchema(db) {
  if (ready) return;
  await db.batch(SOCIAL_SCHEMA.map((q) => db.prepare(q)));
  ready = true;
}

// 谁能看一条动态：作者本人；公开的（管理员也能看公开的）；仅好友 = 互相关注。任意一方拉黑了对方就看不到。
// 返回 SQL 条件和它需要绑定的参数（m 是 moments 表的别名）
export function momentVisible(m, user) {
  return {
    sql: `(${m}.author = ? OR ((${m}.vis = 'public' OR (${m}.vis = 'friends'
             AND EXISTS (SELECT 1 FROM follows f1 WHERE f1.follower = ? AND f1.followee = ${m}.author)
             AND EXISTS (SELECT 1 FROM follows f2 WHERE f2.follower = ${m}.author AND f2.followee = ?)))
           AND NOT EXISTS (SELECT 1 FROM blocks k WHERE (k.blocker = ? AND k.blocked = ${m}.author) OR (k.blocker = ${m}.author AND k.blocked = ?))))`,
    args: [user, user, user, user, user],
  };
}

// 网盘图片权限：挂在某条动态上（且这个用户看得到那条动态），或挂在某条群消息上（且这个用户在群里、消息没撤回、是入群之后发的）
export async function canReadSocialFile(db, user, fileId) {
  try {
    const v = momentVisible('m', user);
    if (await db.prepare(`SELECT 1 AS x FROM drive_att a JOIN moments m ON m.id = a.ref WHERE a.file_id = ? AND a.kind = 'moment' AND ${v.sql} LIMIT 1`)
      .bind(fileId, ...v.args).first()) return true;
    return !!(await db.prepare("SELECT 1 AS x FROM drive_att a JOIN g_msgs g ON g.id = a.ref JOIN g_members me ON me.group_id = g.group_id AND me.username = ?2 WHERE a.file_id = ?1 AND a.kind = 'gmsg' AND g.recalled = 0 AND g.id > me.from_id LIMIT 1")
      .bind(fileId, user).first());
  } catch (e) { return false; /* 动态 / 群聊表还没建 */ }
}

// 去掉附件关系；只挂在这里的图片进清理队列。where 里用 ?2 指代 ref
async function dropImages(db, kind, where, ref) {
  const cond = `kind = 'img' AND id IN (SELECT file_id FROM drive_att WHERE kind = ?1 AND ${where}) AND id NOT IN (SELECT file_id FROM drive_att WHERE NOT (kind = ?1 AND ${where}))`;
  try {
    await db.batch([
      db.prepare(`INSERT INTO drive_gc (repo, path, sha) SELECT repo, path, sha FROM drive_files WHERE ${cond}`).bind(kind, ref),
      db.prepare(`DELETE FROM drive_files WHERE ${cond}`).bind(kind, ref),
      db.prepare(`DELETE FROM drive_att WHERE kind = ?1 AND ${where}`).bind(kind, ref),
    ]);
  } catch (e) { /* 网盘表还没建 */ }
}
export const dropMessageImages = (db, msgId) => dropImages(db, 'gmsg', 'ref = ?2', msgId);

// 删一条动态：点赞、评论、话题、提及、图片一起删
export async function removeMoment(db, id) {
  await dropImages(db, 'moment', 'ref = ?2', id);
  await db.batch([
    db.prepare('DELETE FROM moment_likes WHERE moment_id = ?1').bind(id),
    db.prepare('DELETE FROM moment_comments WHERE moment_id = ?1').bind(id),
    db.prepare('DELETE FROM moment_tags WHERE moment_id = ?1').bind(id),
    db.prepare('DELETE FROM moment_mentions WHERE moment_id = ?1').bind(id),
    db.prepare('DELETE FROM moments WHERE id = ?1').bind(id),
  ]);
}

// 群主离开：交给最早入群的人；群里没人了就整个删掉
export async function afterLeave(db, groupId) {
  const next = await db.prepare('SELECT username FROM g_members WHERE group_id = ?1 ORDER BY joined_at, rowid LIMIT 1').bind(groupId).first();
  if (!next) { await removeGroup(db, groupId); return; }
  const g = await db.prepare('SELECT owner FROM g_groups WHERE id = ?1').bind(groupId).first();
  if (g && !(await db.prepare('SELECT 1 AS x FROM g_members WHERE group_id = ?1 AND username = ?2').bind(groupId, g.owner).first())) {
    await db.prepare('UPDATE g_groups SET owner = ?2 WHERE id = ?1').bind(groupId, next.username).run();
  }
}

export async function removeGroup(db, groupId) {
  await dropImages(db, 'gmsg', 'ref IN (SELECT id FROM g_msgs WHERE group_id = ?2)', groupId);
  await db.batch([
    db.prepare('DELETE FROM g_msgs WHERE group_id = ?1').bind(groupId),
    db.prepare('DELETE FROM g_members WHERE group_id = ?1').bind(groupId),
    db.prepare('DELETE FROM g_groups WHERE id = ?1').bind(groupId),
  ]);
}

// 注销账号：删掉他的动态、评论、点赞、群消息，退出所有群。
// 全部用整批的语句，不按条数循环（Cloudflare 免费版限制单次请求的查询次数）
export async function socialCleanup(db, u) {
  await ensureSocialSchema(db);
  const mine = 'SELECT id FROM moments WHERE author = ?1';
  await dropImages(db, 'moment', 'ref IN (SELECT id FROM moments WHERE author = ?2)', u);
  await dropImages(db, 'gmsg', 'ref IN (SELECT id FROM g_msgs WHERE sender = ?2)', u);
  await db.batch([
    db.prepare(`DELETE FROM moment_likes WHERE username = ?1 OR moment_id IN (${mine})`).bind(u),
    db.prepare(`DELETE FROM moment_comments WHERE author = ?1 OR moment_id IN (${mine})`).bind(u),
    db.prepare(`DELETE FROM moment_tags WHERE moment_id IN (${mine})`).bind(u),
    db.prepare(`DELETE FROM moment_mentions WHERE username = ?1 OR moment_id IN (${mine})`).bind(u),
    db.prepare('UPDATE moment_comments SET reply_to = NULL WHERE reply_to = ?1').bind(u),
    db.prepare('DELETE FROM moments WHERE author = ?1').bind(u),
    db.prepare('DELETE FROM g_msgs WHERE sender = ?1').bind(u),
    db.prepare('DELETE FROM g_members WHERE username = ?1').bind(u),
    db.prepare('DELETE FROM notif_seen WHERE username = ?1').bind(u),
    // 他当群主的群：交给最早入群的人；没人剩下的群删掉
    db.prepare('UPDATE g_groups SET owner = COALESCE((SELECT username FROM g_members m WHERE m.group_id = g_groups.id ORDER BY joined_at, rowid LIMIT 1), owner) WHERE owner = ?1').bind(u),
    db.prepare('DELETE FROM g_msgs WHERE group_id NOT IN (SELECT group_id FROM g_members)'),
    db.prepare('DELETE FROM g_groups WHERE id NOT IN (SELECT group_id FROM g_members)'),
  ]);
}

// 改用户名时要一起换名字的列（api/[action].js 的 rename 用）
export const SOCIAL_NAME_COLUMNS = [
  ['g_groups', 'owner'], ['g_members', 'username'], ['g_msgs', 'sender'],
  ['moments', 'author'], ['moment_likes', 'username'], ['moment_comments', 'author'], ['moment_comments', 'reply_to'],
  ['moment_mentions', 'username'], ['notif_seen', 'username'],
];
