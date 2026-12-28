import { ensureSchema, getConfig, isUnlimited, fillWindowState } from './config.js';
import { checkPin } from './pin.js';
import { readCaps } from './caps.js';

// 該日期所在週（週一起算）的 key：同屬一週的日期 key 相同
function weekKey(ds) {
  const p = ds.split('-').map(Number);
  const dt = new Date(Date.UTC(p[0], p[1] - 1, p[2]));
  dt.setUTCDate(dt.getUTCDate() - ((dt.getUTCDay() + 6) % 7));
  return dt.toISOString().slice(0, 10);
}

function addMonths(month, k) {
  const p = month.split('-').map(Number);
  let y = p[0], m = p[1] + k;
  while (m < 1) { m += 12; y--; }
  while (m > 12) { m -= 12; y++; }
  return y + '-' + String(m).padStart(2, '0');
}

// POST /api/submit { name, month, leave: ["YYYY-MM-DD", ...] }
// 強制執行三條規則：開放起始日、每天上限人數（豁免人員不計）、每人每週最多天數。
// 回傳 { ok, accepted, rejected, rejectedWeekly, rejectedClosed, maxLeave, weeklyCap }。
export async function onRequestPost({ request, env }) {
  let body;
  try { body = await request.json(); } catch { return Response.json({ error: 'bad json' }, { status: 400 }); }
  const { name, month } = body;
  if (!env.DB) return Response.json({ error: 'db_not_bound' }, { status: 500 });
  await ensureSchema(env);
  const cfg = await getConfig(env);
  if (!cfg.staff.includes(name)) return Response.json({ error: 'bad name' }, { status: 400 });
  if (!/^\d{4}-\d{2}$/.test(month || '')) return Response.json({ error: 'bad month' }, { status: 400 });
  // 個人 4 位數密碼驗證
  const chk = await checkPin(env, name, body.pin);
  if (chk !== 'ok') return Response.json({ error: chk }, { status: 403 });
  const win = fillWindowState(cfg);
  if (win !== 'open') return Response.json({ error: win, fillFrom: cfg.fillFrom, fillTo: cfg.fillTo }, { status: 403 });
  const cap = cfg.maxLeave;
  const caps = await readCaps(env, month);
  const capFor = d => (caps[d] != null ? caps[d] : cap); // 單日自訂上限優先，否則用預設
  const raw = Array.isArray(body.leave) ? body.leave : [];
  // 未開放的日期（開放起始日之前＝已排完，開放結束日之後＝未開放）：直接退回，不計入任何規則
  const openFrom = cfg.openFrom || '', openTo = cfg.openTo || '';
  const picked = raw.filter(isValidDate);
  const all = [...new Set(picked)].sort();

  function isValidDate(d) {
    if (typeof d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
    if (d < month + '-01') return false;
    // 跨月尾巴（下個月前 7 天內，如 12 月排到 1/3）算這個月；兩個完整月份分開選，避免資料歸錯月
    if (openTo && openTo.slice(0, 7) === addMonths(month, 1) && +openTo.slice(8, 10) <= 7) return d <= openTo;
    return d.startsWith(month);
  }

  // 讀本月＋前後月：每天上限只看本月；每週上限要含跨月同週（例如 10/31 六跟 11/1 日是同一週）
  const rows = await env.DB.prepare(
    'SELECT name, month, leave_dates FROM submissions WHERE month IN (?,?,?)'
  ).bind(addMonths(month, -1), month, addMonths(month, 1)).all();
  const counts = {};
  const weeklyCount = {};
  const existing = new Set();
  for (const r of rows.results || []) {
    let ds = [];
    try { ds = JSON.parse(r.leave_dates); } catch {}
    if (r.month === month) {
      if (r.name === name) { for (const d of ds) existing.add(d); continue; }
      if (cfg.exempt.includes(r.name)) continue;
      for (const d of ds) counts[d] = (counts[d] || 0) + 1;
    } else if (r.name === name) {
      for (const d of ds) { const w = weekKey(d); weeklyCount[w] = (weeklyCount[w] || 0) + 1; }
    }
  }
  // 已存過的日期一律保留：開放區間縮小、上限調低後編輯其他日期，不能把舊假洗掉
  const invalid = [...new Set(raw.filter(d => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && !isValidDate(d) && !existing.has(d)))];
  const rejectedClosed = [...invalid, ...all.filter(d => !existing.has(d) && ((openFrom && d < openFrom) || (openTo && d > openTo)))].sort();
  const dates = all.filter(d => !rejectedClosed.includes(d));
  const kept = dates.filter(d => existing.has(d));
  const fresh = dates.filter(d => !existing.has(d));

  const unlimitedSelf = isUnlimited(cfg, name);
  const passedDaily = unlimitedSelf ? fresh : fresh.filter(d => (counts[d] || 0) < capFor(d));
  const rejected = unlimitedSelf ? [] : fresh.filter(d => (counts[d] || 0) >= capFor(d));

  // 外送、後場、管理人員沒有每日上限與每週上限限制；銷售人員每人每週最多 weeklyCap 天
  const accepted = [...kept], rejectedWeekly = [];
  if (unlimitedSelf) {
    accepted.push(...passedDaily);
  } else {
    for (const d of kept) { const w = weekKey(d); weeklyCount[w] = (weeklyCount[w] || 0) + 1; }
    for (const d of passedDaily) {
      const w = weekKey(d);
      weeklyCount[w] = weeklyCount[w] || 0;
      if (weeklyCount[w] < cfg.weeklyCap) { weeklyCount[w]++; accepted.push(d); }
      else rejectedWeekly.push(d);
    }
  }
  accepted.sort();

  await env.DB.prepare(
    `INSERT INTO submissions (name, month, leave_dates, prefs, updated_at)
     VALUES (?, ?, ?, '{}', datetime('now'))
     ON CONFLICT(name, month) DO UPDATE SET leave_dates = excluded.leave_dates, updated_at = datetime('now')`
  ).bind(name, month, JSON.stringify(accepted)).run();

  return Response.json({ ok: true, accepted, rejected, rejectedWeekly, rejectedClosed, maxLeave: cap, weeklyCap: cfg.weeklyCap });
}
