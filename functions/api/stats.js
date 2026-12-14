import { ensureSchema, getConfig, groupOf } from './config.js';
import { readCaps } from './caps.js';

// GET /api/stats?month=YYYY-MM -> { month, maxLeave, caps, groups, days: { "YYYY-MM-DD": { count, names, byGroup } } }
// count = 銷售佔限額人數；names = 當天所有休假的人；byGroup = 依組別分開的休假名單
export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  const month = url.searchParams.get('month') || '';
  if (!/^\d{4}-\d{2}$/.test(month)) return Response.json({ error: 'bad month' }, { status: 400 });
  if (!env.DB) return Response.json({ error: 'db_not_bound' }, { status: 500 });
  await ensureSchema(env);
  const cfg = await getConfig(env);
  const rows = await env.DB.prepare(
    'SELECT name, leave_dates FROM submissions WHERE month = ?'
  ).bind(month).all();
  const days = {};
  for (const r of rows.results || []) {
    let dates = [];
    try { dates = JSON.parse(r.leave_dates); } catch {}
    const g = groupOf(cfg, r.name);
    for (const d of dates) {
      if (!days[d]) days[d] = { count: 0, names: [], byGroup: { '銷售': [], '外送': [], '後場': [], '管理': [] } };
      if (!cfg.exempt.includes(r.name)) days[d].count++;
      days[d].names.push(r.name);
      if (!days[d].byGroup[g]) days[d].byGroup[g] = [];
      days[d].byGroup[g].push(r.name);
    }
  }
  const order = n => { const i = cfg.staff.indexOf(n); return i < 0 ? 999 : i; };
  for (const d of Object.values(days)) {
    d.names.sort((a, b) => order(a) - order(b));
    for (const g of Object.keys(d.byGroup)) d.byGroup[g].sort((a, b) => order(a) - order(b));
  }
  return Response.json({ month, maxLeave: cfg.maxLeave, caps: await readCaps(env, month), groups: cfg.groups, days });
}
