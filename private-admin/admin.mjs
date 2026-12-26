import { upload } from './uploads.mjs';
export { randomLoaderName } from './uploads.mjs';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import dashboard from './dashboard.mjs';
import { sealKey, openKey } from './key-vault.mjs';

const html = `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Zest Hub private upload</title>
<link rel="stylesheet" href="https://zesthub.win/style.css">
<style>body{max-width:35rem;margin:0 auto}main{background:#202020;border:1px solid #363636;border-radius:14px;padding:2rem}
h1{margin-top:0}input,button{display:block;margin:1rem auto}p{line-height:1.5}</style>
<main><h1>Private DLL upload</h1><p>Upload the latest ZestHub.dll. This replaces the current private download.</p>
<form id="upload"><input type="file" id="file" accept=".dll" required><button>Upload DLL</button></form>
<p id="status" role="status"></p><hr><h2>Licenses</h2>
<form id="create"><label>Duration in days <input id="days" type="number" min="1" max="3650" value="30" required></label><button>Generate key</button></form>
<p id="newkey" role="status"></p><p>Copy the key now; it is only shown once.</p><div id="licenses"></div></main><script>
document.getElementById('upload').addEventListener('submit',async event=>{event.preventDefault();
const file=document.getElementById('file').files[0], status=document.getElementById('status');
if(!file)return; status.textContent='Uploading…';
try{const response=await fetch('/upload',{method:'PUT',body:file,headers:{'Content-Type':'application/octet-stream'}});
status.textContent=response.ok?'Upload complete.':'Upload failed ('+response.status+').';}
catch{status.textContent='Upload failed. Check your connection.';}});
async function refresh(){const box=document.getElementById('licenses');box.replaceChildren();const r=await fetch('/api/licenses');
if(!r.ok){box.textContent='Unable to load licenses.';return} const data=await r.json();
for(const l of data.licenses){const card=document.createElement('div');card.style.cssText='border-top:1px solid #444;padding:1em 0';
const info=document.createElement('p');info.textContent=l.id+' | '+(l.username||'Unclaimed')+' | '+(l.revoked?'Revoked':l.expires_at?'Expires '+new Date(l.expires_at*1000).toLocaleString():'Not activated')+(l.device_banned?' | Device banned':'');card.append(info);
for(const [action,label] of [['reset','Reset device'],['ban','Ban device'],['unban','Unban device'],['revoke','Revoke license']]){const b=document.createElement('button');b.type='button';b.textContent=label;b.onclick=async()=>{if(!confirm(label+' for this license?'))return;const res=await fetch('/api/licenses/'+l.id+'/'+action,{method:'POST'});if(!res.ok)alert('Action failed ('+res.status+').');refresh()};card.append(b)}box.append(card)}}
document.getElementById('create').onsubmit=async event=>{event.preventDefault();const output=document.getElementById('newkey');
const r=await fetch('/api/licenses',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({days:Number(document.getElementById('days').value)})});
if(!r.ok){output.textContent='Could not generate key.';return}const data=await r.json();output.textContent=data.key;refresh()};refresh();</script></html>`;

function randomHex(size) { return Array.from(crypto.getRandomValues(new Uint8Array(size)), x => x.toString(16).padStart(2, '0')).join(''); }
async function hash(text) { return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))), x => x.toString(16).padStart(2, '0')).join(''); }

export async function createInviteCodes(db, count, maxUses) {
  if (!Number.isInteger(count) || count < 1 || count > 50 || !Number.isInteger(maxUses) || maxUses < 0 || maxUses > 1000)
    throw new RangeError('Invalid invite quantity or use limit');
  const keys = Array.from({ length: count }, () => 'ZEST-' + randomHex(16).toUpperCase());
  const statements = await Promise.all(keys.map(async key => db.prepare('INSERT INTO site_invites(code_hash,max_uses,expires_at) VALUES (?,?,NULL)')
    .bind(await hash('site-invite:' + key), maxUses)));
  await db.batch(statements);
  return keys;
}

async function authorize(request, env) {
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD || !env.OWNER_EMAIL) return false;
  if (!/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/i.test(env.ACCESS_TEAM_DOMAIN)) return false;
  const token = request.headers.get('Cf-Access-Jwt-Assertion');
  if (!token) return false;
  try {
    const keys = createRemoteJWKSet(new URL(env.ACCESS_TEAM_DOMAIN + '/cdn-cgi/access/certs'));
    const { payload } = await jwtVerify(token, keys, { issuer: env.ACCESS_TEAM_DOMAIN, audience: env.ACCESS_AUD,
      algorithms: ['RS256'], requiredClaims: ['exp', 'iat', 'email'] });
    return typeof payload.email === 'string' && payload.email.toLowerCase() === env.OWNER_EMAIL.toLowerCase();
  } catch { return false; }
}

export default {
  async fetch(request, env) {
    if (!env.DLL_BUCKET || !await authorize(request, env)) return new Response('Forbidden', { status: 403 });
    const url = new URL(request.url);
    const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline' https://zesthub.win; script-src 'self' 'unsafe-inline'; img-src https://zesthub.win; connect-src 'self'; form-action 'self'; frame-ancestors 'none'" };
    if (url.pathname === '/' && request.method === 'GET')
      return new Response(dashboard, { headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8' } });
    if (url.pathname === '/api/invites') {
      if (!env.LICENSE_DB) return new Response('Not configured', { status: 503, headers });
      if (request.method !== 'POST') return new Response('Method not allowed', { status: 405, headers });
      if (request.headers.get('Origin') !== url.origin) return new Response('Forbidden', { status: 403, headers });
      let data;
      try {
        const body = await request.text();
        if (body.length > 1024) return new Response('Invalid request', { status: 400, headers });
        data = JSON.parse(body);
      } catch { return new Response('Invalid request', { status: 400, headers }); }
      try {
        const keys = await createInviteCodes(env.LICENSE_DB, data.count, data.maxUses);
        return Response.json({ keys }, { status: 201, headers });
      } catch (error) {
        if (error instanceof RangeError) return new Response(error.message, { status: 400, headers });
        return new Response('Database error. Run discord-login/invite-schema.sql first.', { status: 503, headers });
      }
    }
    if (url.pathname === '/api/logs' && request.method === 'GET') {
      if (!env.LICENSE_DB) return new Response('Not configured', { status: 503, headers });
      try {
        const after = Number(url.searchParams.get('after') || '0');
        if (!Number.isSafeInteger(after) || after < 0) return new Response('Invalid cursor', { status: 400, headers });
        const rows = await env.LICENSE_DB.prepare(`SELECT g.id,g.at,g.discord_id,g.action,g.detail,g.ip,u.username
          FROM activity_log g LEFT JOIN website_users u ON u.discord_id=g.discord_id
          WHERE g.id>? ORDER BY g.id DESC LIMIT 500`).bind(after).all();
        const since = Math.floor(Date.now() / 1000) - 86400;
        const [totals, ips] = await Promise.all([
          env.LICENSE_DB.prepare(`SELECT
              SUM(action LIKE 'sec_%') AS suspicious,
              SUM(action IN ('sec_wrong_origin','sec_forbidden')) AS blocked,
              SUM(action='sec_rate_limited') AS rate_limited,
              SUM(action IN ('download_denied','licence_redeem_failed','login_banned')) AS denied,
              SUM(action='login') AS logins,
              COUNT(DISTINCT CASE WHEN action LIKE 'sec_%' THEN ip END) AS suspicious_ips
            FROM activity_log WHERE at>=?`).bind(since).first(),
          env.LICENSE_DB.prepare(`SELECT g.ip, COUNT(*) AS hits, MAX(g.at) AS last_at,
              MAX(u.username) AS username, MAX(g.discord_id) AS discord_id
            FROM activity_log g LEFT JOIN website_users u ON u.discord_id=g.discord_id
            WHERE g.at>=? AND (g.action LIKE 'sec_%' OR g.action IN ('download_denied','licence_redeem_failed','login_banned')) AND g.ip<>''
            GROUP BY g.ip ORDER BY hits DESC LIMIT 10`).bind(since).all()
        ]);
        return Response.json({ logs: rows.results, totals, topIps: ips.results }, { headers });
      } catch { return new Response('Database error. Run discord-login/security-schema.sql first.', { status: 503, headers }); }
    }
    if (url.pathname.startsWith('/api/users')) {
      if (!env.LICENSE_DB) return new Response('Not configured', { status: 503, headers });
      if (request.method !== 'GET' && request.headers.get('Origin') !== url.origin)
        return new Response('Forbidden', { status: 403, headers });
      try {
        if (url.pathname === '/api/users' && request.method === 'GET') {
          const now = Math.floor(Date.now() / 1000);
          const rows = await env.LICENSE_DB.prepare(`SELECT u.*,
            b.reason AS ban_reason, b.banned_at,
            (SELECT COUNT(*) FROM website_account_licenses a WHERE a.discord_id=u.discord_id) AS licence_count,
            (SELECT MAX(l.expires_at) FROM website_account_licenses a JOIN licenses l ON l.id=a.license_id
              WHERE a.discord_id=u.discord_id AND l.revoked=0) AS licence_expires,
            EXISTS(SELECT 1 FROM website_account_licenses a JOIN licenses l ON l.id=a.license_id
              WHERE a.discord_id=u.discord_id AND l.revoked=0 AND l.activated_at IS NOT NULL
              AND (l.expires_at IS NULL OR l.expires_at>?)) AS licence_active,
            (SELECT COUNT(*) FROM activity_log g WHERE g.discord_id=u.discord_id AND g.action='download') AS downloads,
            (SELECT COUNT(*) FROM activity_log g WHERE g.discord_id=u.discord_id AND g.action='download_denied') AS denied_downloads,
            (SELECT g.action FROM activity_log g WHERE g.discord_id=u.discord_id ORDER BY g.id DESC LIMIT 1) AS last_action,
            (SELECT g.at FROM activity_log g WHERE g.discord_id=u.discord_id ORDER BY g.id DESC LIMIT 1) AS last_action_at
            FROM website_users u LEFT JOIN banned_users b ON b.discord_id=u.discord_id
            ORDER BY u.last_seen DESC LIMIT 2000`).bind(now).all();
          return Response.json({ users: rows.results }, { headers });
        }
        const activity = /^\/api\/users\/(\d{15,22})\/activity$/.exec(url.pathname);
        if (activity && request.method === 'GET') {
          const rows = await env.LICENSE_DB.prepare('SELECT at,action,detail,ip FROM activity_log WHERE discord_id=? ORDER BY id DESC LIMIT 200')
            .bind(activity[1]).all();
          return Response.json({ activity: rows.results }, { headers });
        }
        const ban = /^\/api\/users\/(\d{15,22})\/(ban|unban)$/.exec(url.pathname);
        if (ban && request.method === 'POST') {
          const [, id, action] = ban;
          if (action === 'ban') {
            const length = Number(request.headers.get('Content-Length') || '0');
            if (length > 1024) return new Response('Invalid request', { status: 400, headers });
            const body = length ? await request.json() : {};
            const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 200) : '';
            await env.LICENSE_DB.prepare('INSERT OR REPLACE INTO banned_users(discord_id,reason,banned_at) VALUES (?,?,?)')
              .bind(id, reason, Math.floor(Date.now() / 1000)).run();
            // Log them out everywhere right away.
            await env.LICENSE_DB.prepare('DELETE FROM website_sessions WHERE discord_id=?').bind(id).run();
          } else await env.LICENSE_DB.prepare('DELETE FROM banned_users WHERE discord_id=?').bind(id).run();
          return Response.json({ ok: true }, { headers });
        }
      } catch { return new Response('Database error. Run discord-login/security-schema.sql first.', { status: 503, headers }); }
      return new Response('Not found', { status: 404, headers });
    }
    if (url.pathname.startsWith('/api/licenses')) {
      if (!env.LICENSE_DB) return new Response('Not configured', { status: 503, headers });
      if (request.method !== 'GET' && request.headers.get('Origin') !== url.origin)
        return new Response('Forbidden', { status: 403, headers });
      try {
        if (url.pathname === '/api/licenses' && request.method === 'GET') {
          const offset = Number(url.searchParams.get('offset') || '0');
          if (!Number.isSafeInteger(offset) || offset < 0 || offset > 1000000) return new Response('Invalid offset', { status: 400, headers });
          const rows = await env.LICENSE_DB.prepare(`SELECT l.id,l.username,l.created_at,l.activated_at,l.expires_at,l.duration_seconds,l.revoked,
            a.discord_id,a.discord_username,a.redeemed_at,l.hwid_hash IS NOT NULL AS device_bound,
            CASE WHEN b.hwid_hash IS NULL THEN 0 ELSE 1 END AS device_banned
            FROM licenses l LEFT JOIN banned_devices b ON l.hwid_hash=b.hwid_hash
            LEFT JOIN website_account_licenses a ON a.license_id=l.id
            ORDER BY l.created_at DESC,l.id DESC LIMIT 501 OFFSET ?`).bind(offset).all();
          return Response.json({ licenses: rows.results.slice(0, 500), nextOffset: rows.results.length > 500 ? offset + 500 : null }, { headers });
        }
        if (url.pathname === '/api/licenses' && request.method === 'POST') {
          const length = Number(request.headers.get('Content-Length'));
          if (!length || length > 1024) return new Response('Invalid request', { status: 400, headers });
          const { unit, quantity, count } = await request.json();
          const seconds = { hour: 3600, day: 86400, week: 604800, month: 2592000, year: 31536000, lifetime: 253402300799 };
          if (!Object.hasOwn(seconds, unit) || !Number.isInteger(quantity) || quantity < 1 || quantity > 100 ||
              !Number.isInteger(count) || count < 1 || count > 100) return new Response('Invalid duration or quantity', { status: 400, headers });
          const duration = unit === 'lifetime' ? seconds.lifetime : quantity * seconds[unit];
          const keys = Array.from({ length: count }, () => 'ZEST-' + randomHex(24).toUpperCase());
          const statements = await Promise.all(keys.map(async key => {
            const id = randomHex(12);
            return env.LICENSE_DB.prepare('INSERT INTO licenses (id,key_hash,created_at,duration_seconds,key_ciphertext) VALUES (?,?,?,?,?)')
              .bind(id, await hash(key), Math.floor(Date.now()/1000), duration, await sealKey(env.KEY_VAULT_SECRET, id, key));
          }));
          await env.LICENSE_DB.batch(statements);
          return Response.json({ keys }, { status: 201, headers });
        }
        const reveal = /^\/api\/licenses\/([a-f0-9]{24})\/key$/.exec(url.pathname);
        if (reveal && request.method === 'GET') {
          const row = await env.LICENSE_DB.prepare('SELECT key_ciphertext FROM licenses WHERE id=?').bind(reveal[1]).first();
          if (!row) return new Response('Not found', { status: 404, headers });
          if (!row.key_ciphertext) return Response.json({ key: null }, { headers });
          return Response.json({ key: await openKey(env.KEY_VAULT_SECRET, reveal[1], row.key_ciphertext) }, { headers });
        }
        const edit = /^\/api\/licenses\/([a-f0-9]{24})\/duration$/.exec(url.pathname);
        if (edit && request.method === 'POST') {
          const length = Number(request.headers.get('Content-Length'));
          if (!length || length > 1024) return new Response('Invalid request', { status: 400, headers });
          const { unit, quantity } = await request.json();
          const seconds = { hour: 3600, day: 86400, week: 604800, month: 2592000, year: 31536000, lifetime: 253402300799 };
          if (!Object.hasOwn(seconds, unit) || !Number.isInteger(quantity) || quantity < 1 || quantity > 100) return new Response('Invalid duration', { status: 400, headers });
          const duration = unit === 'lifetime' ? seconds.lifetime : quantity * seconds[unit];
          const result = await env.LICENSE_DB.prepare('UPDATE licenses SET duration_seconds=?, expires_at=CASE WHEN activated_at IS NULL THEN NULL WHEN ?=253402300799 THEN 253402300799 ELSE activated_at+? END WHERE id=? RETURNING id').bind(duration, duration, duration, edit[1]).first();
          if (!result) return new Response('Not found', { status: 404, headers });
          return Response.json({ ok: true }, { headers });
        }
        const match = /^\/api\/licenses\/([a-f0-9]{24})\/(reset|ban|unban|revoke)$/.exec(url.pathname);
        if (match && request.method === 'POST') {
          const [, id, action] = match;
          const license = await env.LICENSE_DB.prepare('SELECT l.hwid_hash, CASE WHEN b.hwid_hash IS NULL THEN 0 ELSE 1 END AS device_banned FROM licenses l LEFT JOIN banned_devices b ON l.hwid_hash=b.hwid_hash WHERE l.id=?').bind(id).first();
          if (!license) return new Response('Not found', { status: 404, headers });
          if (action === 'reset' && license.device_banned) return new Response('Unban the device before resetting it', { status: 409, headers });
          if (action === 'reset') await env.LICENSE_DB.prepare('UPDATE licenses SET hwid_hash=NULL WHERE id=?').bind(id).run();
          if (action === 'revoke') await env.LICENSE_DB.prepare('UPDATE licenses SET revoked=1 WHERE id=?').bind(id).run();
          if (action === 'ban' || action === 'unban') {
            if (!license.hwid_hash) return new Response('No device bound', { status: 409, headers });
            if (action === 'ban') await env.LICENSE_DB.prepare('INSERT OR IGNORE INTO banned_devices (hwid_hash,banned_at) VALUES (?,?)').bind(license.hwid_hash, Math.floor(Date.now()/1000)).run();
            else await env.LICENSE_DB.prepare('DELETE FROM banned_devices WHERE hwid_hash=?').bind(license.hwid_hash).run();
          }
          return Response.json({ ok: true }, { headers });
        }
      } catch { return new Response('Database error', { status: 503, headers }); }
      return new Response('Not found', { status: 404, headers });
    }
    if ((url.pathname === '/upload' || url.pathname === '/upload-loader') && request.method === 'PUT')
      return upload(request, env, headers);
    return new Response('Not found', { status: 404, headers });
  }
};
