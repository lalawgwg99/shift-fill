// 連休留言板：每週上限 2 天點不下去的連休需求，公開留言給主管和大家看。
// 不佔名額、不保證核准；正式休假仍在月曆點選。
// GET  /api/board                        -> 公開列表（未結束的留言，依起始日排序）
// POST /api/board {name,pin,from,to,reason}        -> 新增（需個人 PIN，每人最多 3 則未結束）
// POST /api/board {action:'delete',name,pin,id}    -> 刪自己的
// POST /api/board {action:'admin-delete',token,id} -> 主管刪任何一則
import { ensureSchema, getConfig, verifyAdmin } from './config.js';
import { checkPin } from './pin.js';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
function todayTW() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

export async function onRequestGet({ env }) {
  if (!env.DB) return Response.json({ error: 'db_not_bound' }, { status: 500 });
  await ensureSchema(env);
  const rows = await env.DB.prepare(
    'SELECT id, name, from_date, to_date, reason, created_at FROM board WHERE to_date >= ? ORDER BY from_date, id'
  ).bind(todayTW()).all();
  return Response.json({ ok: true, posts: rows.results || [] });
}

export async function onRequestPost({ request, env }) {
  let body;
  try { body = await request.json(); } catch { return Response.json({ error: 'bad json' }, { status: 400 }); }
  if (!env.DB) return Response.json({ error: 'db_not_bound' }, { status: 500 });
  await ensureSchema(env);

  if (body.action === 'admin-delete') {
    if (!(await verifyAdmin(env, body.token))) return Response.json({ error: 'forbidden' }, { status: 403 });
    await env.DB.prepare('DELETE FROM board WHERE id = ?').bind(Number(body.id) || 0).run();
    return Response.json({ ok: true });
  }

  const cfg = await getConfig(env);
  const name = String(body.name || '');
  if (!cfg.staff.includes(name)) return Response.json({ error: 'bad name' }, { status: 400 });
  const chk = await checkPin(env, name, body.pin);
  if (chk !== 'ok') return Response.json({ error: chk }, { status: 403 });

  if (body.action === 'delete') {
    const r = await env.DB.prepare('DELETE FROM board WHERE id = ? AND name = ?').bind(Number(body.id) || 0, name).run();
    return Response.json({ ok: true, deleted: r.meta?.changes ?? 0 });
  }

  const from = String(body.from || ''), to = String(body.to || '');
  const reason = String(body.reason || '').trim().slice(0, 100);
  if (!DATE_RE.test(from) || !DATE_RE.test(to) || from > to) {
    return Response.json({ error: 'bad range' }, { status: 400 });
  }
  const span = Math.round((Date.parse(to) - Date.parse(from)) / 86400000) + 1;
  if (span > 31) return Response.json({ error: 'too long' }, { status: 400 });
  if (to < todayTW()) return Response.json({ error: 'past' }, { status: 400 });
  if (cfg.openTo && from > cfg.openTo) return Response.json({ error: 'out of range' }, { status: 400 });

  const cnt = await env.DB.prepare(
    'SELECT COUNT(*) AS c FROM board WHERE name = ? AND to_date >= ?'
  ).bind(name, todayTW()).first();
  if ((cnt?.c || 0) >= 3) return Response.json({ error: 'limit' }, { status: 400 });

  const r = await env.DB.prepare(
    'INSERT INTO board (name, from_date, to_date, reason) VALUES (?, ?, ?, ?)'
  ).bind(name, from, to, reason).run();
  return Response.json({ ok: true, id: r.meta?.last_row_id ?? null });
}
