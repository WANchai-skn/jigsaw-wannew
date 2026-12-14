/**
 * netlify/functions/api.mjs — เซิร์ฟเวอร์ตัวกลางระหว่างเกมจิ๊กซอว์กับ Turso (Netlify Function)
 *
 * Token ของ Turso เก็บเป็น Environment variable ของ Netlify เท่านั้น
 * ไม่อยู่ในโค้ด ไม่อยู่ใน GitHub ไม่ถูกส่งไปที่เบราว์เซอร์
 *
 * ฟังก์ชันนี้ "ไม่ใช่ทางลัดรัน SQL ใดก็ได้" — มีแค่ endpoint ของเกมตามรายการด้านล่าง
 * ทุกค่าที่รับเข้ามาถูกตรวจก่อนลงฐานข้อมูล
 *
 * ตัวแปรที่ต้องตั้งใน Netlify (Site configuration › Environment variables)
 *   TURSO_URL       เช่น libsql://ชื่อ-db-ชื่อผู้ใช้.turso.io
 *   TURSO_TOKEN     Token ของ Turso  → ติ๊ก "Contains secret values"
 *   ALLOWED_ORIGIN  (ไม่บังคับ) ต้องใช้เฉพาะเมื่อโฮสต์หน้าเกมไว้ที่อื่น (เช่น GitHub Pages)
 *                   ถ้าโฮสต์ทั้งเกมและฟังก์ชันบน Netlify เว็บเดียวกัน ไม่ต้องตั้ง
 *
 * Endpoint (ทุกตัวขึ้นต้นด้วย /api)
 *   GET  /api/ping
 *   GET  /api/board?pieces=16
 *   POST /api/result
 *   POST /api/room/create     → { code, key }
 *   POST /api/room/join       → { pieces, image, order, host_name, key }
 *   GET  /api/room/state?code=1234
 *   POST /api/room/start      (เฉพาะเจ้าของห้อง)
 *   POST /api/room/progress
 *   POST /api/room/finish     (time_ms = -1 คือยอมแพ้)
 */
import { randomUUID } from 'node:crypto';

const PIECES = [9, 16, 25, 36, 49, 64];
const MODES = ['solo', 'turn', 'online'];
const MAX_IMAGE_CHARS = 1_500_000;           // รูป JPEG 500×500 จากเกมมีขนาดราว 50–150 KB
const MAX_TIME_MS = 24 * 60 * 60 * 1000;
const ROOM_TTL_MS = 24 * 60 * 60 * 1000;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const bad = (msg, status = 400) => new HttpError(status, msg);

/* ======================================================================
   เชื่อมต่อ Turso (โค้ดส่วนนี้ย้ายมาจาก index.html เดิม)
   ====================================================================== */
function toArg(v) {
  if (v === null || v === undefined) return { type: 'null' };
  if (typeof v === 'number')
    return Number.isInteger(v) ? { type: 'integer', value: String(v) } : { type: 'float', value: v };
  return { type: 'text', value: String(v) };
}

async function sql(env, query, params = []) {
  if (!env.TURSO_URL || !env.TURSO_TOKEN)
    throw new HttpError(500, 'เซิร์ฟเวอร์ยังไม่ได้ตั้งค่า TURSO_URL / TURSO_TOKEN');

  const url = env.TURSO_URL.replace(/^libsql:\/\//, 'https://').replace(/\/$/, '') + '/v2/pipeline';
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + env.TURSO_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      requests: [
        { type: 'execute', stmt: { sql: query, args: params.map(toArg) } },
        { type: 'close' },
      ],
    }),
  });
  if (res.status === 401 || res.status === 403)
    throw new HttpError(502, 'Turso ปฏิเสธ Token — ตรวจสอบค่า TURSO_TOKEN ใน Netlify');
  if (!res.ok) throw new Error('Turso ตอบกลับ HTTP ' + res.status);

  const data = await res.json();
  const r = data.results[0];
  if (r.type === 'error') throw new Error(r.error.message);

  const { cols, rows, affected_row_count } = r.response.result;
  const out = rows.map(row => {
    const obj = {};
    row.forEach((cell, i) => {
      obj[cols[i].name] = cell.type === 'null' ? null
        : cell.type === 'integer' ? Number(cell.value)
        : cell.value;
    });
    return obj;
  });
  out.affected = affected_row_count;
  return out;
}

// สร้างตารางอัตโนมัติ (ทำครั้งเดียวต่อรอบการทำงานของฟังก์ชัน)
let schemaReady = null;
function ensureSchema(env) {
  schemaReady ??= (async () => {
    await sql(env, `CREATE TABLE IF NOT EXISTS results (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      player_name TEXT    NOT NULL,
      pieces      INTEGER NOT NULL,
      time_ms     INTEGER NOT NULL,
      moves       INTEGER NOT NULL,
      mode        TEXT    NOT NULL,
      room_code   TEXT,
      created_at  TEXT    NOT NULL)`);
    await sql(env, `CREATE TABLE IF NOT EXISTS rooms (
      code           TEXT PRIMARY KEY,
      pieces         INTEGER NOT NULL,
      image          TEXT    NOT NULL,
      order_json     TEXT    NOT NULL,
      host_name      TEXT    NOT NULL,
      guest_name     TEXT,
      status         TEXT    NOT NULL DEFAULT 'waiting',
      started_at     INTEGER,
      host_progress  INTEGER DEFAULT 0,
      guest_progress INTEGER DEFAULT 0,
      host_time      INTEGER,
      guest_time     INTEGER,
      created_at     INTEGER NOT NULL,
      host_key       TEXT,
      guest_key      TEXT)`);
    // ตาราง rooms เวอร์ชันเก่าไม่มีสองคอลัมน์นี้ → เพิ่มให้ (ถ้ามีอยู่แล้วจะ error แล้วข้ามไป)
    for (const col of ['host_key', 'guest_key']) {
      try { await sql(env, `ALTER TABLE rooms ADD COLUMN ${col} TEXT`); } catch { /* มีอยู่แล้ว */ }
    }
  })().catch(e => { schemaReady = null; throw e; });
  return schemaReady;
}

/* ======================================================================
   ตัวช่วยตรวจข้อมูล
   ====================================================================== */
function cleanName(v) {
  const s = String(v ?? '').trim().slice(0, 30);
  if (!s) throw bad('กรุณากรอกชื่อ');
  return s;
}
function cleanCode(v) {
  const s = String(v ?? '');
  if (!/^\d{4}$/.test(s)) throw bad('รหัสห้องต้องเป็นตัวเลข 4 หลัก');
  return s;
}
function isPermutation(a, n) {
  return Array.isArray(a) && a.length === n
    && a.every(v => Number.isInteger(v) && v >= 0 && v < n)
    && new Set(a).size === n;
}

// ตรวจกุญแจของผู้เล่น: กุญแจนี้ออกให้ตอนสร้าง/เข้าห้อง เพื่อให้แก้ได้เฉพาะข้อมูลฝั่งตัวเอง
async function authRoom(env, body) {
  const code = cleanCode(body.code);
  const key = String(body.key ?? '');
  const [room] = await sql(env,
    'SELECT guest_name, status, host_key, guest_key FROM rooms WHERE code = ?', [code]);
  if (!room) throw bad('ไม่พบห้อง', 404);
  // role มาจากการเทียบกุญแจเท่านั้น (host / guest) จึงนำไปต่อในชื่อคอลัมน์ได้อย่างปลอดภัย
  const role = key && key === room.host_key ? 'host'
             : key && key === room.guest_key ? 'guest' : null;
  if (!role) throw bad('ไม่มีสิทธิ์ในห้องนี้', 403);
  return { code, role, room };
}

/* ======================================================================
   Endpoint ทั้งหมดของเกม
   ====================================================================== */
const routes = {
  'GET /api/ping': async () => ({ ok: true }),

  'GET /api/board': async ({ env, url }) => {
    const p = url.searchParams.get('pieces');
    const base = 'SELECT player_name, pieces, time_ms, moves, mode, created_at FROM results';
    if (p) {
      if (!PIECES.includes(Number(p))) throw bad('จำนวนชิ้นไม่ถูกต้อง');
      return { rows: await sql(env, `${base} WHERE pieces = ? ORDER BY time_ms ASC LIMIT 20`, [Number(p)]) };
    }
    return { rows: await sql(env, `${base} ORDER BY time_ms ASC LIMIT 20`) };
  },

  'POST /api/result': async ({ env, body }) => {
    const name = cleanName(body.player_name);
    const pieces = Number(body.pieces), time = Number(body.time_ms), moves = Number(body.moves);
    if (!PIECES.includes(pieces)) throw bad('จำนวนชิ้นไม่ถูกต้อง');
    if (!Number.isInteger(time) || time < 1 || time > MAX_TIME_MS) throw bad('เวลาไม่ถูกต้อง');
    if (!Number.isInteger(moves) || moves < 0 || moves > 100000) throw bad('จำนวนครั้งที่ย้ายไม่ถูกต้อง');
    if (!MODES.includes(body.mode)) throw bad('โหมดไม่ถูกต้อง');
    const room = body.room_code ? cleanCode(body.room_code) : null;
    await sql(env,
      `INSERT INTO results (player_name, pieces, time_ms, moves, mode, room_code, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [name, pieces, time, moves, body.mode, room, new Date().toISOString()]);
    return { ok: true };
  },

  'POST /api/room/create': async ({ env, body }) => {
    const name = cleanName(body.name);
    const pieces = Number(body.pieces);
    if (!PIECES.includes(pieces)) throw bad('จำนวนชิ้นไม่ถูกต้อง');
    const image = String(body.image ?? '');
    // รับเฉพาะ JPEG แบบ base64 ที่เกมสร้างเอง (กันข้อความแปลกปลอมที่จะถูกนำไปใส่ใน CSS ของอีกเครื่อง)
    if (image.length > MAX_IMAGE_CHARS || !/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(image))
      throw bad('รูปภาพไม่ถูกต้องหรือใหญ่เกินไป');
    if (!isPermutation(body.order, pieces)) throw bad('ลำดับชิ้นไม่ถูกต้อง');

    // ล้างห้องเก่า (ห้องเก็บรูปไว้ จึงควรล้างเป็นระยะ)
    await sql(env, 'DELETE FROM rooms WHERE created_at < ?', [Date.now() - ROOM_TTL_MS]);

    const key = randomUUID();
    for (let i = 0; ; i++) {
      const code = String(Math.floor(1000 + Math.random() * 9000));
      try {
        await sql(env,
          `INSERT INTO rooms (code, pieces, image, order_json, host_name, status, created_at, host_key)
           VALUES (?, ?, ?, ?, ?, 'waiting', ?, ?)`,
          [code, pieces, image, JSON.stringify(body.order), name, Date.now(), key]);
        return { code, key };
      } catch (e) {
        if (i >= 4 || !/UNIQUE|constraint/i.test(e.message)) throw e;   // รหัสซ้ำ → สุ่มใหม่
      }
    }
  },

  'POST /api/room/join': async ({ env, body }) => {
    const name = cleanName(body.name);
    const code = cleanCode(body.code);
    const [r] = await sql(env,
      `SELECT pieces, image, order_json, host_name, guest_name, status FROM rooms WHERE code = ?`, [code]);
    if (!r) throw bad('ไม่พบห้องรหัสนี้', 404);
    if (r.guest_name || r.status !== 'waiting') throw bad('ห้องนี้เต็มหรือเริ่มแข่งไปแล้ว', 409);

    const key = randomUUID();
    const upd = await sql(env,
      'UPDATE rooms SET guest_name = ?, guest_key = ? WHERE code = ? AND guest_name IS NULL',
      [name, key, code]);
    if (!upd.affected) throw bad('มีคนเข้าห้องนี้ไปก่อนแล้ว', 409);
    return { pieces: r.pieces, image: r.image, order: JSON.parse(r.order_json), host_name: r.host_name, key };
  },

  // ใช้ poll ทุก 1.5 วินาที — ไม่ส่งรูปกลับไป จึงเบา
  'GET /api/room/state': async ({ env, url }) => {
    const code = cleanCode(url.searchParams.get('code'));
    const [r] = await sql(env,
      `SELECT guest_name, status, started_at, host_progress, guest_progress, host_time, guest_time
         FROM rooms WHERE code = ?`, [code]);
    if (!r) throw bad('ไม่พบห้อง', 404);
    return r;
  },

  'POST /api/room/start': async ({ env, body }) => {
    const { code, role, room } = await authRoom(env, body);
    if (role !== 'host') throw bad('เฉพาะเจ้าของห้องเท่านั้นที่เริ่มเกมได้', 403);
    if (!room.guest_name) throw bad('ยังไม่มีผู้เล่นคนที่ 2 เข้าห้อง', 409);
    if (room.status !== 'waiting') throw bad('เกมในห้องนี้เริ่มไปแล้ว', 409);
    const startedAt = Date.now() + 4000;     // ใช้เวลาของเซิร์ฟเวอร์เป็นหลัก ให้อีกฝั่งเห็นสถานะก่อนเริ่มจริง
    await sql(env,
      `UPDATE rooms SET status = 'playing', started_at = ? WHERE code = ? AND status = 'waiting'`,
      [startedAt, code]);
    return { started_at: startedAt };
  },

  'POST /api/room/progress': async ({ env, body }) => {
    const { code, role } = await authRoom(env, body);
    const p = Math.round(Number(body.progress));
    if (!Number.isFinite(p) || p < 0 || p > 100) throw bad('ความคืบหน้าไม่ถูกต้อง');
    await sql(env, `UPDATE rooms SET ${role}_progress = ? WHERE code = ? AND ${role}_time IS NULL`, [p, code]);
    return { ok: true };
  },

  'POST /api/room/finish': async ({ env, body }) => {
    const { code, role } = await authRoom(env, body);
    const t = Number(body.time_ms);
    if (!Number.isInteger(t) || t === 0 || t < -1 || t > MAX_TIME_MS) throw bad('เวลาไม่ถูกต้อง');
    // บันทึกได้ครั้งเดียว (… IS NULL) กันการแก้เวลาย้อนหลัง
    if (t > 0)
      await sql(env, `UPDATE rooms SET ${role}_time = ?, ${role}_progress = 100 WHERE code = ? AND ${role}_time IS NULL`, [t, code]);
    else
      await sql(env, `UPDATE rooms SET ${role}_time = -1 WHERE code = ? AND ${role}_time IS NULL`, [code]);
    return { ok: true };
  },
};

/* ======================================================================
   ตัวรับคำขอ + CORS
   ====================================================================== */
function corsHeaders(request, env) {
  const allowed = (env.ALLOWED_ORIGIN || '*').split(',').map(s => s.trim()).filter(Boolean);
  const origin = request.headers.get('Origin') || '';
  const h = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
  if (allowed.includes('*')) h['Access-Control-Allow-Origin'] = '*';
  else if (allowed.includes(origin)) h['Access-Control-Allow-Origin'] = origin;
  return h;
}

function json(data, status, cors) {
  // แนบเวลาของเซิร์ฟเวอร์ (now) ทุกครั้ง เพื่อให้เกมคำนวณส่วนต่างนาฬิกาของเครื่อง
  return new Response(JSON.stringify({ ...data, now: Date.now() }), {
    status,
    headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

export const config = { path: '/api/*' };

export default async (request) => {
  // อ่านค่าลับจาก Environment variables ของ Netlify (ไม่เคยอยู่ในโค้ด)
  const env = {
    TURSO_URL: process.env.TURSO_URL,
    TURSO_TOKEN: process.env.TURSO_TOKEN,
    ALLOWED_ORIGIN: process.env.ALLOWED_ORIGIN,
  };
  const cors = corsHeaders(request, env);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

  try {
    const url = new URL(request.url);
    const handler = routes[`${request.method} ${url.pathname}`];
    if (!handler) throw bad('ไม่พบ endpoint นี้', 404);

    let body = null;
    if (request.method === 'POST') {
      body = await request.json().catch(() => null);
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('ข้อมูลที่ส่งมาไม่ใช่ JSON ที่ถูกต้อง');
    }

    await ensureSchema(env);
    return json(await handler({ env, url, body }), 200, cors);
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.message }, e.status, cors);
    console.error(e);                       // ดูรายละเอียดได้ในหน้า Functions › Logs ของ Netlify
    return json({ error: 'เซิร์ฟเวอร์ผิดพลาด ลองใหม่อีกครั้ง' }, 500, cors);
  }
};
