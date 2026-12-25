// ตัวกลางคุยกับ Turso : Token อยู่ฝั่งเซิร์ฟเวอร์ และรันได้เฉพาะคำสั่งที่กำหนดไว้
const NOW = "CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)";
let ready;

async function run(list){
  const base = process.env.TURSO_DATABASE_URL.replace(/^libsql:/, 'https:').replace(/\/$/, '');
  const arg = v => v == null ? { type:'null' } : typeof v === 'number'
    ? { type:'integer', value:String(Math.round(v)) } : { type:'text', value:String(v) };
  const res = await fetch(base + '/v2/pipeline', {
    method:'POST', signal: AbortSignal.timeout(7000),
    headers:{ Authorization:'Bearer ' + process.env.TURSO_AUTH_TOKEN, 'Content-Type':'application/json' },
    body: JSON.stringify({ requests:[...list.map(([sql, a = []]) =>
      ({ type:'execute', stmt:{ sql, args:a.map(arg) } })), { type:'close' }] })
  });
  if (!res.ok) throw new Error('Turso HTTP ' + res.status);
  return (await res.json()).results.slice(0, list.length).map(r => {
    if (r.type === 'error') throw new Error(r.error.message);
    const { cols, rows, affected_row_count } = r.response.result;
    return { affected: affected_row_count, rows: rows.map(row => Object.fromEntries(row.map((c, i) =>
      [cols[i].name, c.type === 'null' ? null : c.type === 'integer' ? Number(c.value) : c.value]))) };
  });
}

const init = () => ready ??= run([
  [`CREATE TABLE IF NOT EXISTS results (id INTEGER PRIMARY KEY AUTOINCREMENT, player_name TEXT NOT NULL,
    pieces INTEGER NOT NULL, time_ms INTEGER NOT NULL, moves INTEGER NOT NULL, mode TEXT NOT NULL,
    room_code TEXT, created_at TEXT NOT NULL)`],
  [`CREATE TABLE IF NOT EXISTS rooms (code TEXT PRIMARY KEY, pieces INTEGER NOT NULL, image TEXT NOT NULL,
    order_json TEXT NOT NULL, host_name TEXT NOT NULL, guest_name TEXT, status TEXT NOT NULL DEFAULT 'waiting',
    started_at INTEGER, host_progress INTEGER DEFAULT 0, guest_progress INTEGER DEFAULT 0,
    host_time INTEGER, guest_time INTEGER, created_at INTEGER NOT NULL)`],
  [`DELETE FROM rooms WHERE created_at < ${NOW} - 86400000`]
]).catch(e => { ready = null; throw e; });

const one = async (sql, a) => (await run([[sql, a]]))[0];
const name = s => String(s ?? '').trim().slice(0, 30) || 'ผู้เล่น';
const side = r => r === 'host' ? 'host' : 'guest';

const actions = {
  ping: async () => ({}),
  save: async d => one(`INSERT INTO results (player_name,pieces,time_ms,moves,mode,room_code,created_at)
    VALUES (?,?,?,?,?,?,?)`, [name(d.player_name), d.pieces, d.time_ms, d.moves, d.mode, d.room_code, d.created_at]),
  board: async d => one(`SELECT player_name,pieces,time_ms,moves,mode,created_at FROM results
    ${d.pieces ? 'WHERE pieces = ?' : ''} ORDER BY time_ms LIMIT 20`, d.pieces ? [Number(d.pieces)] : []),
  create: async d => {
    if (!/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(d.image) || d.image.length > 400000) throw new Error('รูปไม่ถูกต้อง');
    for (let i = 0; i < 5; i++){
      const code = String(Math.floor(1000 + Math.random() * 9000));
      const r = await one(`INSERT OR IGNORE INTO rooms (code,pieces,image,order_json,host_name,created_at)
        VALUES (?,?,?,?,?,${NOW})`, [code, d.pieces, d.image, JSON.stringify(d.order), name(d.name)]);
      if (r.affected) return { code };
    }
    throw new Error('สร้างห้องไม่สำเร็จ ลองอีกครั้ง');
  },
  join: async d => {
    const u = await one(`UPDATE rooms SET guest_name=? WHERE code=? AND guest_name IS NULL AND status='waiting'`, [name(d.name), d.code]);
    if (!u.affected) throw new Error('ไม่พบห้อง หรือห้องเต็มแล้ว');
    return (await one('SELECT pieces,image,order_json,host_name FROM rooms WHERE code=?', [d.code])).rows[0];
  },
  room: async d => ({ room: (await one(`SELECT guest_name,status,started_at,host_progress,guest_progress,
    host_time,guest_time, ${NOW} AS now FROM rooms WHERE code=?`, [d.code])).rows[0] ?? null }),
  start: async d => {
    await one(`UPDATE rooms SET status='playing', started_at=${NOW}+5000
      WHERE code=? AND status='waiting' AND guest_name IS NOT NULL`, [d.code]);
    return actions.room(d);
  },
  leave: async d => d.role === 'host'
    ? one(`DELETE FROM rooms WHERE code=? AND status='waiting'`, [d.code])
    : one(`UPDATE rooms SET guest_name=NULL WHERE code=? AND status='waiting'`, [d.code]),
  progress: async d => one(`UPDATE rooms SET ${side(d.role)}_progress=? WHERE code=?`, [d.value, d.code]),
  finish: async d => one(`UPDATE rooms SET ${side(d.role)}_time=? WHERE code=? AND ${side(d.role)}_time IS NULL`, [d.time, d.code])
};

export default async req => {
  try {
    if (req.method !== 'POST') return Response.json({ error:'POST only' }, { status:405 });
    if (!process.env.TURSO_DATABASE_URL || !process.env.TURSO_AUTH_TOKEN) throw new Error('ยังไม่ได้ตั้ง Environment variables');
    const { action, data = {} } = await req.json();
    if (!Object.hasOwn(actions, action)) return Response.json({ error:'unknown action' }, { status:400 });
    await init();
    return Response.json(await actions[action](data));
  } catch (e){
    return Response.json({ error: e.message }, { status:500 });
  }
};
export const config = { path: '/api/db' };
