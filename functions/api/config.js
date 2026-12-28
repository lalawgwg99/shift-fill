// 排班設定 API：GET 讀取公開設定；POST 修改設定（需管理密碼）。
// 同時匯出共用 helper 給其他 API 使用：ensureSchema、getConfig。
//
// 可調設定（存在 D1 config 表，管理頁可改，不用改程式）：
//   maxLeave  每天最多休假人數（預設 4）
//   weeklyCap 每人每週最多休假天數（預設 2，先排兩天）
//   openFrom  開放選擇起始日 YYYY-MM-DD（此日期之前的日期變透明、不能選；空白=不限制）
//   staff     員工名單（陣列）
//   exempt    不佔每日名額的人員（陣列，須為 staff 子集）
//   adminToken 管理密碼（永不經由 GET 回傳）

const DEFAULT_STAFF = ['榮德','耀南','淑玲','泰霖','蓬逸','建發','敏誠','瑜芳','宜萱','俊霖','英豪','明誼','季澤','柏凱','哲誠'];
const DEFAULT_EXEMPT = ['榮德','俊霖','英豪','明誼','季澤','柏凱','哲誠'];
const DEFAULT_GROUPS = {
  '銷售': ['淑玲','泰霖','蓬逸','建發','敏誠','瑜芳','宜萱','耀南'],
  '外送': ['英豪','明誼','季澤','柏凱','哲誠'],
  '後場': ['俊霖'],
  '管理': ['榮德']
};
const GROUP_ORDER = ['銷售','外送','後場','管理'];

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS submissions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    month TEXT NOT NULL,
    leave_dates TEXT NOT NULL DEFAULT '[]',
    prefs TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(name, month)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_submissions_month ON submissions(month)`,
  `CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS pins (name TEXT PRIMARY KEY, pin_hash TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT (datetime('now')))`,
  `CREATE TABLE IF NOT EXISTS pin_fails (name TEXT PRIMARY KEY, fails INTEGER NOT NULL DEFAULT 0, last_fail TEXT NOT NULL DEFAULT (datetime('now')))`,
  `CREATE TABLE IF NOT EXISTS day_caps (day TEXT PRIMARY KEY, cap INTEGER NOT NULL)`, // 單日自訂休假人數上限（無資料=用預設 maxLeave）
  `CREATE TABLE IF NOT EXISTS board (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, from_date TEXT NOT NULL, to_date TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT (datetime('now')))`, // 連休留言板（公開、不佔名額）
  `CREATE TABLE IF NOT EXISTS wishes (name TEXT NOT NULL, month TEXT NOT NULL, date TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (name, month, date))` // 滿日想排（不保證、只給主管看、每人每月限2天）
];

// 資料表自動建置：第一次被呼叫時若表不存在就自己建好，
// 就算 Cloudflare 那邊沒手動跑過 migration 也能正常運作。
export async function ensureSchema(env) {
  for (const sql of SCHEMA) await env.DB.prepare(sql).run();
}

function parseNameList(v) {
  const arr = Array.isArray(v) ? v : String(v || '').split('\n');
  const out = [];
  for (let n of arr) {
    n = String(n).trim();
    if (n && !out.includes(n)) out.push(n);
    if (out.length >= 50) break;
  }
  return out;
}

// 從 config 表讀出的值可能是 JSON 字串（寫入時 JSON.stringify），先還原再解析
function parseStoredNameList(v) {
  if (typeof v === 'string') {
    try { const a = JSON.parse(v); if (Array.isArray(a)) return parseNameList(a); } catch {}
  }
  return parseNameList(v);
}

function parseCap(v, def, min, max) {
  const n = parseInt(v, 10);
  return (n >= min && n <= max) ? n : def;
}

function normalizeGroups(rawGroups, staff, exempt) {
  const out = { '銷售': [], '外送': [], '後場': [], '管理': [] };
  const placed = new Set();
  if (rawGroups && typeof rawGroups === 'object' && !Array.isArray(rawGroups)) {
    for (const g of GROUP_ORDER) {
      const list = parseNameList(rawGroups[g] || []);
      for (const n of list) {
        if (staff.includes(n) && !placed.has(n)) {
          out[g].push(n);
          placed.add(n);
        }
      }
    }
  } else {
    for (const g of GROUP_ORDER) {
      for (const n of DEFAULT_GROUPS[g]) {
        if (staff.includes(n) && !placed.has(n)) {
          out[g].push(n);
          placed.add(n);
        }
      }
    }
  }
  for (const n of staff) {
    if (!placed.has(n)) {
      if (exempt && exempt.includes(n)) out['管理'].push(n);
      else out['銷售'].push(n);
      placed.add(n);
    }
  }
  return out;
}

export function groupOf(cfg, name) {
  const groups = cfg.groups || {};
  for (const g of GROUP_ORDER) {
    if ((groups[g] || []).includes(name)) return g;
  }
  return (cfg.exempt || []).includes(name) ? '管理' : '銷售';
}

export function isUnlimited(cfg, name) {
  const g = groupOf(cfg, name);
  return g !== '銷售' || (cfg.exempt || []).includes(name);
}

// 讀取目前設定；config 表沒值就用預設（環境變數可覆寫預設）
export async function getConfig(env) {
  const cfg = {
    maxLeave: parseCap(env.MAX_LEAVE, 4, 1, 20),
    weeklyCap: parseCap(env.WEEKLY_CAP, 2, 1, 7),
    openFrom: '',
    openTo: '',
    fillFrom: '',
    fillTo: '',
    staff: [...DEFAULT_STAFF],
    exempt: [...DEFAULT_EXEMPT],
    groups: null
  };
  let storedGroups = null;
  try {
    const rows = await env.DB.prepare('SELECT key, value FROM config').all();
    for (const r of (rows.results || [])) {
      if (r.key === 'maxLeave') cfg.maxLeave = parseCap(r.value, cfg.maxLeave, 1, 20);
      else if (r.key === 'weeklyCap') cfg.weeklyCap = parseCap(r.value, cfg.weeklyCap, 1, 7);
      else if (r.key === 'openFrom') cfg.openFrom = String(r.value || '');
      else if (r.key === 'openTo') cfg.openTo = String(r.value || '');
      else if (r.key === 'fillFrom') cfg.fillFrom = String(r.value || '');
      else if (r.key === 'fillTo') cfg.fillTo = String(r.value || '');
      else if (r.key === 'staff') { const a = parseStoredNameList(r.value); if (a.length) cfg.staff = a; }
      else if (r.key === 'exempt') cfg.exempt = parseStoredNameList(r.value).filter(n => cfg.staff.includes(n));
      else if (r.key === 'groups') { try { storedGroups = JSON.parse(r.value); } catch {} }
    }
  } catch {}
  cfg.groups = normalizeGroups(storedGroups, cfg.staff, cfg.exempt);
  // 確保外送、後場、管理皆自動列入 exempt（不佔銷售每日名額）
  const exSet = new Set(cfg.exempt);
  for (const g of ['外送','後場','管理']) {
    for (const n of cfg.groups[g]) exSet.add(n);
  }
  cfg.exempt = [...exSet].filter(n => cfg.staff.includes(n));
  return cfg;
}

async function sha256hex(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('shift-fill-admin:' + s));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

export async function getAdminToken(env) {
  try {
    const row = await env.DB.prepare("SELECT value FROM config WHERE key = 'adminToken'").first();
    return row ? row.value : null;
  } catch { return null; }
}

export async function verifyAdmin(env, token) {
  const cur = await getAdminToken(env);
  if (!cur) return false;
  return (await sha256hex(String(token || ''))) === cur;
}

async function setConfigValue(env, key, value) {
  await env.DB.prepare(
    'INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).bind(key, value).run();
}

export function nowTW() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 16);
}
// 排假填寫時段：fillFrom/fillTo 為台灣時間 YYYY-MM-DDTHH:mm，空白=不限制
export function fillWindowState(cfg) {
  const now = nowTW();
  if (cfg.fillFrom && now < cfg.fillFrom) return 'not_open';
  if (cfg.fillTo && now > cfg.fillTo) return 'fill_closed';
  return 'open';
}

function publicConfig(cfg, hasAdminToken) {
  return { maxLeave: cfg.maxLeave, weeklyCap: cfg.weeklyCap, openFrom: cfg.openFrom, openTo: cfg.openTo, fillFrom: cfg.fillFrom, fillTo: cfg.fillTo, serverNow: nowTW(), staff: cfg.staff, exempt: cfg.exempt, groups: cfg.groups, hasAdminToken };
}

// GET /api/config -> { maxLeave, weeklyCap, staff, exempt, hasAdminToken }
export async function onRequestGet({ env }) {
  if (!env.DB) return Response.json({ error: 'db_not_bound' }, { status: 500 });
  await ensureSchema(env);
  const cfg = await getConfig(env);
  const token = await getAdminToken(env);
  return Response.json(publicConfig(cfg, !!token));
}

// POST /api/config { token?, newToken?, maxLeave?, weeklyCap?, openFrom?, staff?, exempt? }
// 第一次使用（還沒設密碼）：帶 newToken（至少 4 碼）即完成初次設定，可同時帶其他設定。
// 之後：需帶正確 token；帶 newToken 可順便換密碼。
export async function onRequestPost({ request, env }) {
  let body;
  try { body = await request.json(); } catch { return Response.json({ error: 'bad json' }, { status: 400 }); }
  if (!env.DB) return Response.json({ error: 'db_not_bound' }, { status: 500 });
  await ensureSchema(env);
  const cur = await getAdminToken(env);
  if (!cur) {
    const nt = String(body.newToken || '');
    if (nt.length < 4) return Response.json({ error: 'setup_required' }, { status: 403 });
    await setConfigValue(env, 'adminToken', await sha256hex(nt));
  } else {
    if (await sha256hex(String(body.token || '')) !== cur) return Response.json({ error: 'forbidden' }, { status: 403 });
    if (body.newToken !== undefined) {
      const nt = String(body.newToken || '');
      if (nt.length < 4) return Response.json({ error: 'weak_token' }, { status: 400 });
      await setConfigValue(env, 'adminToken', await sha256hex(nt));
    }
  }
  if (body.maxLeave !== undefined) {
    const n = parseInt(body.maxLeave, 10);
    if (!(n >= 1 && n <= 20)) return Response.json({ error: 'bad maxLeave' }, { status: 400 });
    await setConfigValue(env, 'maxLeave', String(n));
  }
  if (body.weeklyCap !== undefined) {
    const n = parseInt(body.weeklyCap, 10);
    if (!(n >= 1 && n <= 7)) return Response.json({ error: 'bad weeklyCap' }, { status: 400 });
    await setConfigValue(env, 'weeklyCap', String(n));
  }
  const curCfg = await getConfig(env);
  if (body.openFrom !== undefined) {
    const v = String(body.openFrom || '').trim();
    if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) return Response.json({ error: 'bad openFrom' }, { status: 400 });
    const t = body.openTo !== undefined ? String(body.openTo || '').trim() : curCfg.openTo;
    if (v && t && t < v) return Response.json({ error: 'bad range' }, { status: 400 });
    await setConfigValue(env, 'openFrom', v);
  }
  if (body.openTo !== undefined) {
    const v = String(body.openTo || '').trim();
    if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) return Response.json({ error: 'bad openTo' }, { status: 400 });
    const f = body.openFrom !== undefined ? String(body.openFrom || '').trim() : curCfg.openFrom;
    if (v && f && v < f) return Response.json({ error: 'bad range' }, { status: 400 });
    await setConfigValue(env, 'openTo', v);
  }
  const DT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
  if (body.fillFrom !== undefined) {
    const v = String(body.fillFrom || '').trim();
    if (v && !DT_RE.test(v)) return Response.json({ error: 'bad fillFrom' }, { status: 400 });
    const t = body.fillTo !== undefined ? String(body.fillTo || '').trim() : curCfg.fillTo;
    if (v && t && t < v) return Response.json({ error: 'bad fill range' }, { status: 400 });
    await setConfigValue(env, 'fillFrom', v);
  }
  if (body.fillTo !== undefined) {
    const v = String(body.fillTo || '').trim();
    if (v && !DT_RE.test(v)) return Response.json({ error: 'bad fillTo' }, { status: 400 });
    const f = body.fillFrom !== undefined ? String(body.fillFrom || '').trim() : curCfg.fillFrom;
    if (v && f && v < f) return Response.json({ error: 'bad fill range' }, { status: 400 });
    await setConfigValue(env, 'fillTo', v);
  }
  let staff = null;
  if (body.groups !== undefined && body.groups && typeof body.groups === 'object' && !Array.isArray(body.groups)) {
    const merged = [];
    const seen = new Set();
    const cleanedGroups = { '銷售': [], '外送': [], '後場': [], '管理': [] };
    for (const g of GROUP_ORDER) {
      for (const n of parseNameList(body.groups[g] || [])) {
        if (!seen.has(n)) {
          seen.add(n);
          merged.push(n);
          cleanedGroups[g].push(n);
        }
      }
    }
    if (!merged.length) return Response.json({ error: 'bad groups' }, { status: 400 });
    staff = merged;
    const autoExempt = [...cleanedGroups['外送'], ...cleanedGroups['後場'], ...cleanedGroups['管理']];
    await setConfigValue(env, 'staff', JSON.stringify(staff));
    await setConfigValue(env, 'groups', JSON.stringify(cleanedGroups));
    await setConfigValue(env, 'exempt', JSON.stringify(autoExempt));
  } else {
    if (body.staff !== undefined) {
      staff = parseNameList(body.staff);
      if (!staff.length) return Response.json({ error: 'bad staff' }, { status: 400 });
      await setConfigValue(env, 'staff', JSON.stringify(staff));
    }
    if (body.exempt !== undefined) {
      const base = staff || (await getConfig(env)).staff;
      const ex = parseNameList(body.exempt).filter(n => base.includes(n));
      await setConfigValue(env, 'exempt', JSON.stringify(ex));
    }
  }
  if (body.resetPin !== undefined) {
    const base = staff || (await getConfig(env)).staff;
    const n = String(body.resetPin || '').trim();
    if (!base.includes(n)) return Response.json({ error: 'bad name' }, { status: 400 });
    await env.DB.prepare('DELETE FROM pins WHERE name = ?').bind(n).run();
    await env.DB.prepare('DELETE FROM pin_fails WHERE name = ?').bind(n).run();
  }
  const cfg = await getConfig(env);
  const pinRows = await env.DB.prepare('SELECT name FROM pins').all();
  const pinSet = (pinRows.results || []).map(r => r.name);
  return Response.json({ ok: true, ...publicConfig(cfg, true), pinSet });
}
