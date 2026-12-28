// 滿日想排：已滿的日期，銷售人員可「記給主管看」（每人每月限 2 天、不保證、不自動遞補、不公開名單）。
// POST /api/wish { name, month, date, pin, on }        -> 同事切換自己的想排（需個人 PIN）
// POST /api/wish { action:'list', token, month }       -> 主管後台看全月想排名單（需管理密碼）
import { ensureSchema, getConfig, isUnlimited, verifyAdmin, fillWindowState } from './config.js';
import { checkPin } from './pin.js';
import { readCaps } from './caps.js';

export const WISH_LIMIT = 2;

export async function onRequestPost({ request, env }) {
  let body;
  try { body = await request.json(); } catch { return Response.json({ error: 'bad json' }, { status: 400 }); }
  if (!env.DB) return Response.json({ error: 'db_not_bound' }, { status: 500 });
  await ensureSchema(env);
  const month = String(body.month || '');
  if (!/^\d{4}-\d{2}$/.test(month)) return Response.json({ error: 'bad month' }, { status: 400 });

  if (body.action === 'list') {
    if (!(await verifyAdmin(env, body.token))) return Response.json({ error: 'forbidden' }, { status: 403 });
    const rows = await env.DB.prepare(
      'SELECT name, date FROM wishes WHERE month = ? ORDER BY date, name'
    ).bind(month).all();
    return Response.json({ ok: true, month, wishes: rows.results || [] });
  }

  const cfg = await getConfig(env);
  const name = String(body.name || '');
  const date = String(body.date || '');
  if (!cfg.staff.includes(name)) return Response.json({ error: 'bad name' }, { status: 400 });
  if (isUnlimited(cfg, name)) return Response.json({ error: 'unlimited' }, { status: 400 });
  const chk = await checkPin(env, name, body.pin);
  if (chk !== 'ok') return Response.json({ error: chk }, { status: 403 });
  const win = fillWindowState(cfg);
  if (win !== 'open') return Response.json({ error: win, fillFrom: cfg.fillFrom, fillTo: cfg.fillTo }, { status: 403 });

  const openFrom = cfg.openFrom || '', openTo = cfg.openTo || '';
  const inMonth = date.startsWith(month);
  const nextM = (() => { const p = month.split('-').map(Number); let y = p[0], m = p[1] + 1; if (m > 12) { m = 1; y++; } return y + '-' + String(m).padStart(2, '0'); })();
  const tail = openTo && openTo.slice(0, 7) === nextM && +openTo.slice(8, 10) <= 7 && date > month + '-31' && date <= openTo;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !(inMonth || tail)) {
    return Response.json({ error: 'bad date' }, { status: 400 });
  }
  if ((openFrom && date < openFrom) || (openTo && date > openTo)) {
    return Response.json({ error: 'closed' }, { status: 400 });
  }

  const mineRows = await env.DB.prepare(
    'SELECT date FROM wishes WHERE name = ? AND month = ? ORDER BY date'
  ).bind(name, month).all();
  const mine = (mineRows.results || []).map(r => r.date);

  if (!body.on) {
    await env.DB.prepare('DELETE FROM wishes WHERE name = ? AND month = ? AND date = ?')
      .bind(name, month, date).run();
    return Response.json({ ok: true, wishes: mine.filter(d => d !== date) });
  }

  if (mine.includes(date)) return Response.json({ ok: true, wishes: mine });
  if (mine.length >= WISH_LIMIT) return Response.json({ error: 'wish_limit', wishes: mine }, { status: 409 });

  // 已排到這天就不用想排
  const sub = await env.DB.prepare(
    'SELECT leave_dates FROM submissions WHERE name = ? AND month = ?'
  ).bind(name, month).first();
  let myLeave = [];
  if (sub) { try { myLeave = JSON.parse(sub.leave_dates); } catch {} }
  if (myLeave.includes(date)) return Response.json({ error: 'already_leave' }, { status: 409 });

  // 只有真的滿了才能記（避免把想排當第二志願亂點）
  const caps = await readCaps(env, date.slice(0, 7));
  const cap = caps[date] != null ? caps[date] : cfg.maxLeave;
  const rows = await env.DB.prepare(
    'SELECT name, leave_dates FROM submissions WHERE month = ?'
  ).bind(month).all();
  let cnt = 0;
  for (const r of rows.results || []) {
    if (cfg.exempt.includes(r.name)) continue;
    let ds = [];
    try { ds = JSON.parse(r.leave_dates); } catch {}
    if (ds.includes(date)) cnt++;
  }
  if (cnt < cap) return Response.json({ error: 'not_full', count: cnt, cap }, { status: 409 });

  await env.DB.prepare(
    'INSERT OR IGNORE INTO wishes (name, month, date) VALUES (?, ?, ?)'
  ).bind(name, month, date).run();
  return Response.json({ ok: true, wishes: [...mine, date].sort() });
}
