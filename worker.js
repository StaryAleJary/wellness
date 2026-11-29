// Cloudflare Worker: przypomnienia o piciu wody (Web Push bez treści, podpis VAPID)
const enc = new TextEncoder();
const b64u = b => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const json = (o, s = 200, h = {}) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json', ...h } });
const clamp = (v, a, b) => Math.min(b, Math.max(a, Number.isFinite(v) ? v : a));
const sha = async s => b64u(await crypto.subtle.digest('SHA-256', enc.encode(s))).slice(0, 22);
const load = async env => (await env.DB.get('db', 'json')) || { subs: {} };

function cors(env, req) {
  const o = req.headers.get('Origin');
  return o && o === env.ALLOWED_ORIGIN
    ? { 'Access-Control-Allow-Origin': o, 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'content-type', Vary: 'Origin' }
    : null;
}

// Czas polski (z uwzględnieniem zmiany czasu letni/zimowy)
function warsaw(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Warsaw', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(d).map(x => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, min: +p.hour * 60 + +p.minute };
}

// Identyfikator ostatniego terminu przypomnienia (dzień#minuta) lub null poza oknem godzin
function latestSlot(rem, w) {
  const st = rem.from * 60, en = rem.to * 60, step = rem.every * 60;
  if (w.min < st || w.min > en) return null;
  return w.day + '#' + (st + Math.floor((w.min - st) / step) * step);
}

let keyP;
const signKey = env => keyP ??= crypto.subtle.importKey('jwk', JSON.parse(env.VAPID_PRIVATE_JWK), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);

async function sendPush(env, endpoint) {
  const aud = new URL(endpoint).origin;
  const h = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const p = b64u(enc.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 43200, sub: env.VAPID_SUBJECT })));
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, await signKey(env), enc.encode(h + '.' + p));
  return fetch(endpoint, {
    method: 'POST',
    headers: { Authorization: `vapid t=${h}.${p}.${b64u(sig)}, k=${env.VAPID_PUBLIC}`, TTL: '3600', Urgency: 'normal' }
  });
}

export default {
  async fetch(req, env) {
    const c = cors(env, req), url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { status: c ? 204 : 403, headers: c || {} });
    if (!c) return json({ error: 'forbidden' }, 403);
    if (req.method !== 'POST') return json({ error: 'method' }, 405, c);
    const raw = await req.text();
    if (raw.length > 4096) return json({ error: 'too large' }, 413, c);
    let b; try { b = JSON.parse(raw); } catch { return json({ error: 'bad json' }, 400, c); }

    if (url.pathname === '/sync') {
      const s = b.sub;
      if (!s || typeof s.endpoint !== 'string' || !s.endpoint.startsWith('https://') || !s.keys || !b.rem) return json({ error: 'bad sub' }, 400, c);
      const rem = {
        on: !!b.rem.on, from: clamp(+b.rem.from, 0, 23), to: clamp(+b.rem.to, 1, 24),
        every: [1, 1.5, 2, 3].includes(+b.rem.every) ? +b.rem.every : 2
      };
      if (rem.to <= rem.from) rem.to = Math.min(24, rem.from + 1);
      const db = await load(env), id = await sha(s.endpoint), old = db.subs[id];
      if (!old && Object.keys(db.subs).length >= 20) return json({ error: 'limit' }, 429, c);
      const changed = !old || JSON.stringify(old.rem) !== JSON.stringify(rem);
      db.subs[id] = {
        sub: { endpoint: s.endpoint, keys: s.keys }, rem, day: String(b.day || ''),
        ml: clamp(+b.ml, 0, 100000), goal: clamp(+b.goal, 1, 100000),
        last: changed ? latestSlot(rem, warsaw()) : (old.last || null)
      };
      await env.DB.put('db', JSON.stringify(db));
      return json({ ok: true }, 200, c);
    }
    if (url.pathname === '/unsub') {
      const db = await load(env), id = await sha(String(b.endpoint || ''));
      if (db.subs[id]) { delete db.subs[id]; await env.DB.put('db', JSON.stringify(db)); }
      return json({ ok: true }, 200, c);
    }
    return json({ error: 'not found' }, 404, c);
  },

  async scheduled(event, env) {
    const db = await load(env), w = warsaw();
    let dirty = false;
    for (const [id, r] of Object.entries(db.subs)) {
      if (!r.rem.on) continue;
      const slot = latestSlot(r.rem, w);
      if (!slot || slot === r.last) continue;
      r.last = slot; dirty = true;
      const ml = r.day === w.day ? r.ml : 0;
      if (ml >= r.goal) continue; // cel osiągnięty – pomijamy
      try {
        const res = await sendPush(env, r.sub.endpoint);
        if (res.status === 404 || res.status === 410) delete db.subs[id];
        else if (!res.ok) console.log('push error', res.status);
      } catch (e) { console.log('push fail', e.message); }
    }
    if (dirty) await env.DB.put('db', JSON.stringify(db));
  }
};
