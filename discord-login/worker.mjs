const SITE = 'https://zesthub.win';
import { handleSandboxPayment } from '../payments/routes.mjs';
import { PayPalSandbox } from '../payments/paypal-client.mjs';
import { receiveWebhook } from '../payments/webhook.mjs';
import { processCompletedEvent, processReversalEvent } from '../payments/webhook-processor.mjs';
import { chatFilterError } from './chat-filter.mjs';
import { handleAccountLicense } from './account-license.mjs';
import { syncRedeemedBuyerRole, retryRedeemedBuyerRoles } from './buyer-role.mjs';
const REDIRECT = 'https://login.zesthub.win/callback';
const SESSION = '__Host-zest_session';
const STATE = '__Host-zest_oauth_state';
const RETURN = '__Host-zest_return';
// Sessions last 30 days and get renewed (at most once a day) while you keep using the site.
const TIMEOUT = 30 * 86400;
const RENEW_AFTER = 86400;
const CHAT_COOLDOWN = 3;
// Last good Discord lookup per user, so a Discord rate limit or outage doesn't look like a logout.
const profileCache = new Map();
const random = () => Array.from(crypto.getRandomValues(new Uint8Array(32)), n => n.toString(16).padStart(2, '0')).join('');
const sha = async value => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))), n => n.toString(16).padStart(2, '0')).join('');
const cookie = (name, value, age) => `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${age}`;
function cookies(request) { return Object.fromEntries((request.headers.get('Cookie') || '').split(';').map(x => x.trim().split(/=(.*)/s).slice(0, 2)).filter(x => x.length === 2)); }
function redirect(url, values = []) {
  const headers = new Headers({ Location: url, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' });
  for (const value of values) headers.append('Set-Cookie', value);
  return new Response(null, { status: 302, headers });
}
function json(request, value, status = 200, values = []) {
  const headers = new Headers({ 'Cache-Control': 'no-store', 'Content-Type': 'application/json', 'Vary': 'Origin', 'X-Content-Type-Options': 'nosniff' });
  if (request.headers.get('Origin') === SITE) { headers.set('Access-Control-Allow-Origin', SITE); headers.set('Access-Control-Allow-Credentials', 'true'); }
  for (const value of values) headers.append('Set-Cookie', value);
  return new Response(JSON.stringify(value), { status, headers });
}

// Never let logging break the request it's logging.
async function logActivity(env, request, discordId, action, detail = '') {
  try {
    await env.DB.prepare('INSERT INTO activity_log(at,discord_id,action,detail,ip) VALUES (?,?,?,?,?)')
      .bind(Math.floor(Date.now() / 1000), discordId || null, action, String(detail).slice(0, 200),
        request.headers.get('CF-Connecting-IP') || '').run();
  } catch { /* table missing or DB busy */ }
}

// Admin "Website users" list. Never let it break logins or page loads.
async function recordLogin(env, request, user) {
  try {
    const now = Math.floor(Date.now() / 1000), ip = request.headers.get('CF-Connecting-IP') || '';
    await env.DB.prepare(`INSERT INTO website_users(discord_id,username,first_seen,last_seen,login_count,last_ip) VALUES (?,?,?,?,1,?)
      ON CONFLICT(discord_id) DO UPDATE SET username=excluded.username,last_seen=excluded.last_seen,
      login_count=login_count+1,last_ip=excluded.last_ip`).bind(user.id, user.global_name || user.username, now, now, ip).run();
  } catch { /* table missing */ }
}
async function recordVisit(env, request, row, profile) {
  // Insert as well as update, so people who were already logged in still end up on the list.
  try {
    const now = Math.floor(Date.now() / 1000), ip = request.headers.get('CF-Connecting-IP') || '';
    await env.DB.prepare(`INSERT INTO website_users(discord_id,username,first_seen,last_seen,last_ip) VALUES (?,?,?,?,?)
      ON CONFLICT(discord_id) DO UPDATE SET username=excluded.username,last_seen=excluded.last_seen,last_ip=excluded.last_ip`)
      .bind(row.discord_id, row.username, now, now, ip).run();
    if (profile.fresh) await env.DB.prepare(`UPDATE website_users SET avatar_url=?,role=?,buyer=?,market_owner=?,shoutbox_writer=?
      WHERE discord_id=?`).bind(profile.avatarUrl || '', profile.access.role || '', profile.access.buyer ? 1 : 0,
      profile.access.marketOwner ? 1 : 0, profile.access.shoutboxWriter ? 1 : 0, row.discord_id).run();
  } catch { /* table missing */ }
}

async function isBanned(env, discordId) {
  try { return Boolean(await env.DB.prepare('SELECT 1 FROM banned_users WHERE discord_id=?').bind(discordId).first()); }
  catch { return false; }
}

async function readCommunityBody(request) {
  if (!request.body) throw new Error('Missing body');
  const reader = request.body.getReader(), chunks = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 8192) { await reader.cancel(); throw new Error('Body too large'); }
      chunks.push(value);
    }
    const bytes = new Uint8Array(length); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } finally { reader.releaseLock(); }
}

async function hasMarketOwnerRole(discordId, env) {
  if (!env.DISCORD_BOT_TOKEN || !/^\d{15,22}$/.test(env.DISCORD_GUILD_ID || '') || !/^\d{15,22}$/.test(env.DISCORD_OWNER_ROLE_ID || ''))
    throw new Error('Market role not configured');
  const member = await fetch(`https://discord.com/api/v10/guilds/${env.DISCORD_GUILD_ID}/members/${discordId}`,
    { headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` }, redirect: 'manual' });
  if (member.status === 404) return false;
  if (!member.ok) throw new Error('Role lookup failed');
  const data = await member.json();
  return Array.isArray(data.roles) && data.roles.includes(env.DISCORD_OWNER_ROLE_ID);
}

export async function getDiscordAccess(discordId, env) {
  if (!env.DISCORD_BOT_TOKEN || !/^\d{15,22}$/.test(env.DISCORD_GUILD_ID || '') ||
      !/^\d{15,22}$/.test(env.DISCORD_BUYER_ROLE_ID || '')) throw new Error('Role check is not configured');
  const base = `https://discord.com/api/v10/guilds/${env.DISCORD_GUILD_ID}`;
  const options = { headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` }, redirect: 'manual' };
  const [member, roles, guild] = await Promise.all([
    fetch(`${base}/members/${discordId}`, options), fetch(`${base}/roles`, options), fetch(base, options)
  ]);
  if (member.status === 404) return { buyer: false, role: 'Not in server', marketOwner: false, shoutboxWriter: false };
  if (!member.ok || !roles.ok || !guild.ok) throw new Error('Discord role lookup failed');
  const [memberData, roleData, guildData] = await Promise.all([member.json(), roles.json(), guild.json()]);
  if (!Array.isArray(roleData) || !Array.isArray(memberData.roles)) throw new Error('Invalid Discord role data');
  const buyer = roleData.find(role => role.id === env.DISCORD_BUYER_ROLE_ID);
  if (!buyer || !Number.isInteger(buyer.position) || !/^\d+$/.test(buyer.id)) throw new Error('Buyer role not found');
  const assigned = roleData.filter(role => memberData.roles.includes(role.id) && Number.isInteger(role.position) && /^\d+$/.test(role.id));
  assigned.sort((a, b) => b.position - a.position || (BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0));
  const highest = assigned[0];
  const role = typeof highest?.name === 'string' && highest.name.trim() ? highest.name.trim().slice(0, 100) : 'Member';
  const marketOwner = /^\d{15,22}$/.test(env.DISCORD_OWNER_ROLE_ID || '') && memberData.roles.includes(env.DISCORD_OWNER_ROLE_ID);
  const dev = env.DISCORD_DEV_ROLE_ID
    ? /^\d{15,22}$/.test(env.DISCORD_DEV_ROLE_ID) && memberData.roles.includes(env.DISCORD_DEV_ROLE_ID)
    : assigned.some(role => role.name?.trim().toLowerCase() === 'dev');
  return { role, marketOwner, shoutboxWriter: marketOwner || dev,
    buyer: guildData.owner_id === discordId || assigned.some(role =>
    role.position > buyer.position || (role.position === buyer.position && BigInt(role.id) <= BigInt(buyer.id))) };
}

async function getProfile(discordId, env) {
  try {
    const [access, avatarUrl] = await Promise.all([getDiscordAccess(discordId, env), getDiscordAvatar(discordId, env)]);
    const profile = { access, avatarUrl };
    profileCache.set(discordId, profile);
    return { ...profile, fresh: true };
  } catch {
    // Still signed in, Discord just didn't answer. Use the last result or plain member defaults.
    return profileCache.get(discordId) || { access: { role: 'Member', buyer: false, marketOwner: false, shoutboxWriter: false },
      avatarUrl: 'https://cdn.discordapp.com/embed/avatars/0.png' };
  }
}

// The Buyer role alone isn't enough: Discord roles are never taken away when a licence runs out,
// so the loader also needs a licence on this account that is still active. Staff skip the licence check.
async function canDownload(discordId, env) {
  const access = await getDiscordAccess(discordId, env);
  if (!access.buyer) return false;
  if (access.marketOwner || access.shoutboxWriter) return true;
  const now = Math.floor(Date.now() / 1000);
  const active = await env.DB.prepare(`SELECT 1 FROM website_account_licenses a JOIN licenses l ON l.id=a.license_id
    WHERE a.discord_id=? AND l.revoked=0 AND l.activated_at IS NOT NULL AND (l.expires_at IS NULL OR l.expires_at>?)
    AND NOT EXISTS(SELECT 1 FROM banned_devices b WHERE b.hwid_hash=l.hwid_hash) LIMIT 1`).bind(discordId, now).first();
  return Boolean(active);
}

export async function hasBuyerAccess(discordId, env) { return (await getDiscordAccess(discordId, env)).buyer; }

async function getDiscordAvatar(discordId, env) {
  let profile;
  try {
    const response = await fetch(`https://discord.com/api/v10/users/${discordId}`, {
      headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` }, redirect: 'manual'
    });
    if (response.ok) profile = await response.json();
  } catch { /* Keep account access available if the profile lookup fails. */ }
  if (typeof profile?.avatar === 'string' && /^(?:a_)?[a-f0-9]+$/.test(profile.avatar)) {
    const extension = profile.avatar.startsWith('a_') ? 'gif' : 'png';
    return `https://cdn.discordapp.com/avatars/${discordId}/${profile.avatar}.${extension}?size=80`;
  }
  const index = /^[1-9]\d{0,3}$/.test(profile?.discriminator || '')
    ? Number(profile.discriminator) % 5 : Number((BigInt(discordId) >> 22n) % 6n);
  return `https://cdn.discordapp.com/embed/avatars/${index}.png`;
}

// Requests that look like someone poking at the site. Logged for the admin Log console.
const SUSPICIOUS = { 400: 'bad_request', 401: 'not_signed_in', 403: 'forbidden', 404: 'unknown_path', 405: 'wrong_method',
  429: 'rate_limited', 500: 'server_error', 503: 'server_error' };
// Per-IP cap so a scanner hammering the site can't flood the database (per Cloudflare isolate).
const securityBudget = new Map();
function withinBudget(ip) {
  const minute = Math.floor(Date.now() / 60000), entry = securityBudget.get(ip);
  if (!entry || entry.minute !== minute) { securityBudget.set(ip, { minute, count: 1 }); if (securityBudget.size > 5000) securityBudget.clear(); return true; }
  return ++entry.count <= 20;
}
async function logSuspicious(request, response, env) {
  const url = new URL(request.url), status = response.status;
  // Normal noise: browsers asking for a favicon or robots.txt, and the login page's own failed-login redirect.
  if (status === 404 && /^\/(favicon\.ico|robots\.txt|apple-touch-icon.*)$/.test(url.pathname)) return;
  let action = SUSPICIOUS[status];
  if (!action) return;
  const origin = request.headers.get('Origin');
  if (status === 403 && origin && origin !== SITE) action = 'wrong_origin';
  const ip = request.headers.get('CF-Connecting-IP') || '';
  if (!withinBudget(ip)) return;
  const country = request.cf?.country || '';
  const agent = (request.headers.get('User-Agent') || '').slice(0, 80);
  const detail = `${request.method} ${url.pathname}${url.search ? '?…' : ''} · ${status}` +
    (origin && origin !== SITE ? ` · origin ${origin.slice(0, 60)}` : '') + (country ? ` · ${country}` : '') + (agent ? ` · ${agent}` : '');
  let discordId = null;
  const token = cookies(request)[SESSION];
  if (token && /^[a-f0-9]{64}$/.test(token)) {
    try {
      discordId = (await env.DB.prepare('SELECT discord_id FROM website_sessions WHERE session_hash=?').bind(await sha(token)).first())?.discord_id || null;
    } catch { /* ignore */ }
  }
  await logActivity(env, request, discordId, 'sec_' + action, detail);
}

export default {
  async fetch(request, env, ctx) {
    const response = await handle(request, env);
    if (env.DB && SUSPICIOUS[response.status]) {
      const job = logSuspicious(request, response, env).catch(() => {});
      if (ctx?.waitUntil) ctx.waitUntil(job); else await job;
    }
    return response;
  },
  async scheduled(event, env) { return scheduled(event, env); }
};

async function handle(request, env) {
    const url = new URL(request.url);
    if (!env.DB || !env.DISCORD_CLIENT_ID || !env.DISCORD_CLIENT_SECRET) return json(request, { error: 'Login is not configured' }, 503);
    let stage = 'request';
    try {
      if (url.pathname === '/entry/invite') {
        if (request.headers.get('Origin') !== SITE) return json(request, { error: 'Forbidden' }, 403);
        if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: {
          'Access-Control-Allow-Origin': SITE, 'Access-Control-Allow-Credentials': 'true',
          'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Vary': 'Origin'
        } });
        if (request.method !== 'POST') return json(request, { error: 'Method not allowed' }, 405);
        const token = cookies(request)[SESSION];
        if (!token || !/^[a-f0-9]{64}$/.test(token)) return json(request, { error: 'Sign in with Discord first' }, 401);
        const session = await env.DB.prepare('SELECT discord_id FROM website_sessions WHERE session_hash=? AND expires_at>?')
          .bind(await sha(token), Math.floor(Date.now() / 1000)).first();
        if (!session) return json(request, { error: 'Sign in with Discord first' }, 401);
        if (!env.COMMUNITY_LIMIT || !(await env.COMMUNITY_LIMIT.limit({ key: `site-invite:${session.discord_id}` })).success)
          return json(request, { error: 'Too many attempts. Please wait a moment.' }, 429);
        let body;
        try { body = await readCommunityBody(request); }
        catch { return json(request, { error: 'Enter a valid invite code' }, 400); }
        const code = typeof body?.code === 'string' ? body.code.trim().toUpperCase() : '';
        if (!/^[A-Z0-9-]{6,64}$/.test(code)) return json(request, { error: 'Enter a valid invite code' }, 400);
        const hash = await sha(`site-invite:${code}`), now = Math.floor(Date.now() / 1000);
        const redemption = await env.DB.prepare(`INSERT OR IGNORE INTO site_invite_redemptions(discord_id,code_hash,redeemed_at)
          SELECT ?,code_hash,? FROM site_invites WHERE code_hash=? AND (expires_at IS NULL OR expires_at>?)
          AND (max_uses=0 OR (SELECT COUNT(*) FROM site_invite_redemptions WHERE code_hash=site_invites.code_hash)<max_uses)`)
          .bind(session.discord_id, now, hash, now).run();
        const access = redemption.meta?.changes > 0 || Boolean(await env.DB.prepare('SELECT 1 FROM site_invite_redemptions WHERE discord_id=?')
          .bind(session.discord_id).first());
        if (!access) return json(request, { error: 'That invite code is invalid, expired, or used up' }, 400);
        await logActivity(env, request, session.discord_id, 'site_invite_redeemed');
        return json(request, { ok: true });
      }
      if (url.pathname === '/account/license') {
        if (request.headers.get('Origin') !== SITE) return json(request, { error: 'Forbidden' }, 403);
        if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: {
          'Access-Control-Allow-Origin': SITE, 'Access-Control-Allow-Credentials': 'true',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Vary': 'Origin'
        } });
        const token = cookies(request)[SESSION];
        if (!token || !/^[a-f0-9]{64}$/.test(token)) return json(request, { error: 'Sign in with Discord first' }, 401);
        const session = await env.DB.prepare('SELECT discord_id,username FROM website_sessions WHERE session_hash=? AND expires_at>?')
          .bind(await sha(token), Math.floor(Date.now() / 1000)).first();
        if (!session) return json(request, { error: 'Sign in with Discord first' }, 401);
        const licenceResponse = await handleAccountLicense(request, session.discord_id, { db: env.DB, secret: env.ACCOUNT_VAULT_SECRET, discordUsername: session.username,
          syncBuyer: () => syncRedeemedBuyerRole(env, session.discord_id),
          limiter: env.COMMUNITY_LIMIT, readBody: readCommunityBody, reply: (value, status) => json(request, value, status) });
        if (request.method === 'POST')
          await logActivity(env, request, session.discord_id, licenceResponse.ok ? 'licence_redeemed' : 'licence_redeem_failed', `HTTP ${licenceResponse.status}`);
        return licenceResponse;
      }
      const chatRoute = /^\/(chat|shoutbox)(?:\/([a-f0-9]{24})(\/mute)?)?$/.exec(url.pathname);
      if (chatRoute) {
        const [, room, messageId, muteAction] = chatRoute;
        const shoutbox = room === 'shoutbox';
        const table = shoutbox ? 'chat_messages' : 'public_chat_messages';
        if (request.headers.get('Origin') !== SITE) return json(request, { error: 'Forbidden' }, 403);
        if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: {
          'Access-Control-Allow-Origin': SITE, 'Access-Control-Allow-Credentials': 'true',
          'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Vary': 'Origin'
        } });
        const token = cookies(request)[SESSION];
        const getSession = async () => !token || !/^[a-f0-9]{64}$/.test(token) ? null : env.DB
          .prepare('SELECT discord_id,username FROM website_sessions WHERE session_hash=? AND expires_at>?')
          .bind(await sha(token), Math.floor(Date.now() / 1000)).first();
        if (request.method === 'GET' && !messageId) {
          const result = await env.DB.prepare(`SELECT * FROM (
            SELECT id,body,author_id,author_name,author_avatar,created_at,
            COALESCE((SELECT muted_until FROM chat_mutes WHERE discord_id=author_id),0) AS author_muted_until FROM ${table}
            ORDER BY created_at DESC,id DESC LIMIT 100
          ) ORDER BY created_at ASC,id ASC`).all();
          const session = await getSession();
          const mute = session && await env.DB.prepare('SELECT muted_until FROM chat_mutes WHERE discord_id=?').bind(session.discord_id).first();
          return json(request, { messages: result.results, ...(session ? { mutedUntil: mute?.muted_until || 0 } : {}) });
        }
        if (!(request.method === 'POST' && (!messageId || muteAction)) && !(request.method === 'DELETE' && messageId))
          return json(request, { error: 'Method not allowed' }, 405);
        const session = await getSession();
        if (!session) return json(request, { error: 'Sign in with Discord first' }, 401);
        if ((messageId || shoutbox) && !(await getDiscordAccess(session.discord_id, env)).shoutboxWriter)
          return json(request, { error: messageId ? 'You cannot moderate chat' : 'Only Dev and Zest Owner can post here' }, 403);
        if (!env.COMMUNITY_LIMIT || !(await env.COMMUNITY_LIMIT.limit({ key: session.discord_id })).success)
          return json(request, { error: 'Too many messages Please wait a moment' }, 429);
        if (messageId) {
          const message = await env.DB.prepare(`SELECT author_id FROM ${table} WHERE id=?`).bind(messageId).first();
          if (!message) return json(request, { error: 'Message not found' }, 404);
          if (!muteAction) {
            await env.DB.prepare(`DELETE FROM ${table} WHERE id=?`).bind(messageId).run();
            await logActivity(env, request, session.discord_id, 'chat_message_removed', `${room} message by ${message.author_id}`);
            return json(request, { ok: true });
          }
          if (request.method === 'DELETE') {
            await env.DB.prepare('DELETE FROM chat_mutes WHERE discord_id=?').bind(message.author_id).run();
            await logActivity(env, request, session.discord_id, 'chat_unmute', message.author_id);
            return json(request, { mutedUntil: 0 });
          }
          if (message.author_id === session.discord_id) return json(request, { error: 'You cannot mute yourself' }, 400);
          let data;
          try { data = await readCommunityBody(request); } catch { return json(request, { error: 'Choose a mute duration' }, 400); }
          if (![600, 3600, 86400].includes(data?.duration)) return json(request, { error: 'Choose a mute duration' }, 400);
          const mutedUntil = Math.floor(Date.now() / 1000) + data.duration;
          await env.DB.prepare(`INSERT INTO chat_mutes(discord_id,muted_until,moderator_id) VALUES (?,?,?)
            ON CONFLICT(discord_id) DO UPDATE SET muted_until=excluded.muted_until,moderator_id=excluded.moderator_id`)
            .bind(message.author_id, mutedUntil, session.discord_id).run();
          await logActivity(env, request, session.discord_id, 'chat_mute', `${message.author_id} for ${data.duration}s`);
          return json(request, { mutedUntil });
        }
        const mute = await env.DB.prepare('SELECT muted_until FROM chat_mutes WHERE discord_id=?').bind(session.discord_id).first();
        if (mute?.muted_until > Math.floor(Date.now() / 1000)) return json(request, { error: 'You are muted', mutedUntil: mute.muted_until }, 403);
        // Hard per-user cooldown in the database. The Cloudflare limiter lets bursts sent at the same instant slip through.
        const last = await env.DB.prepare(`SELECT MAX(created_at) AS at FROM ${table} WHERE author_id=?`).bind(session.discord_id).first();
        if (last?.at && Math.floor(Date.now() / 1000) - last.at < Number(env.CHAT_COOLDOWN_SECONDS ?? CHAT_COOLDOWN))
          return json(request, { error: 'Slow down a bit' }, 429);
        let data;
        try { data = await readCommunityBody(request); } catch { return json(request, { error: 'Invalid message' }, 400); }
        const body = typeof data?.body === 'string' ? data.body.trim() : '';
        if (!body || body.length > 280) return json(request, { error: 'Enter a message between 1 and 280 characters' }, 400);
        const filterError = chatFilterError(body);
        if (filterError) return json(request, { error: filterError }, 400);
        const message = { id: random().slice(0, 24), body, author_id: session.discord_id,
          author_name: session.username, author_avatar: await getDiscordAvatar(session.discord_id, env), created_at: Math.floor(Date.now() / 1000) };
        await env.DB.prepare(`INSERT INTO ${table}(id,body,author_id,author_name,author_avatar,created_at) VALUES (?,?,?,?,?,?)`)
          .bind(message.id, message.body, message.author_id, message.author_name, message.author_avatar, message.created_at).run();
        return json(request, { message }, 201);
      }
      const community = /^\/community\/(forum|market)(?:\/([a-f0-9]{24}))?$/.exec(url.pathname);
      if (community) {
        if (request.headers.get('Origin') !== SITE) return json(request, { error: 'Forbidden' }, 403);
        if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: {
          'Access-Control-Allow-Origin': SITE, 'Access-Control-Allow-Credentials': 'true',
          'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Vary': 'Origin'
        } });
        const [, kind, postId] = community;
        if (request.method === 'GET' && !postId) {
          const result = await env.DB.prepare('SELECT id,title,body,author_id,author_name,created_at FROM community_posts WHERE kind=? ORDER BY created_at DESC,id DESC LIMIT 100').bind(kind).all();
          return json(request, { posts: result.results });
        }
        if (!((request.method === 'POST' && !postId) || (request.method === 'DELETE' && postId))) return json(request, { error: 'Method not allowed' }, 405);
        const token = cookies(request)[SESSION];
        if (!token || !/^[a-f0-9]{64}$/.test(token)) return json(request, { error: 'Sign in with Discord first' }, 401);
        const session = await env.DB.prepare('SELECT discord_id,username FROM website_sessions WHERE session_hash=? AND expires_at>?')
          .bind(await sha(token), Math.floor(Date.now()/1000)).first();
        if (!session) return json(request, { error: 'Sign in with Discord first' }, 401);
        if (!env.COMMUNITY_LIMIT || !(await env.COMMUNITY_LIMIT.limit({ key: session.discord_id })).success)
          return json(request, { error: 'Please try again later' }, 429);
        if (request.method === 'DELETE') {
          const post = await env.DB.prepare('SELECT author_id FROM community_posts WHERE id=? AND kind=?').bind(postId, kind).first();
          if (!post) return json(request, { error: 'Post not found' }, 404);
          if (post.author_id !== session.discord_id && !await hasMarketOwnerRole(session.discord_id, env))
            return json(request, { error: 'Not allowed' }, 403);
          await env.DB.prepare('DELETE FROM community_posts WHERE id=? AND kind=?').bind(postId, kind).run();
          await logActivity(env, request, session.discord_id, 'post_removed', `${kind} post by ${post.author_id}`);
          return json(request, { ok: true });
        }
        if (kind === 'market') {
          if (!await hasMarketOwnerRole(session.discord_id, env))
            return json(request, { error: 'Zest Owner role required' }, 403);
        }
        let data;
        try { data = await readCommunityBody(request); } catch { return json(request, { error: 'Invalid post' }, 400); }
        const title = typeof data?.title === 'string' ? data.title.trim() : '';
        const body = typeof data?.body === 'string' ? data.body.trim() : '';
        if (!title || title.length > 100 || !body || body.length > 4000) return json(request, { error: 'Enter a title and message within the limits' }, 400);
        const id = random().slice(0, 24), created = Math.floor(Date.now()/1000);
        await env.DB.prepare('INSERT INTO community_posts(id,kind,title,body,author_id,author_name,created_at) VALUES (?,?,?,?,?,?,?)')
          .bind(id, kind, title, body, session.discord_id, session.username, created).run();
        return json(request, { id }, 201);
      }
      if (url.pathname.startsWith('/payments/')) {
        // Live checkout stays disconnected until the requirements in payments/README.md are met.
        // When ready, mirror the /sandbox/payments/ branch below with PayPalLive and the live bindings.
        if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: {
          'Access-Control-Allow-Origin': SITE, 'Access-Control-Allow-Credentials': 'true',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Vary': 'Origin'
        } });
        return json(request, { error: 'Checkout is not open yet' }, 503);
      }
      if (url.pathname === '/sandbox/payments/webhook') {
        if (env.PAYMENTS_SANDBOX_ENABLED !== 'true' || !env.SANDBOX_DB || !env.PAYPAL_SANDBOX_WEBHOOK_ID ||
            !env.PAYPAL_SANDBOX_CLIENT_ID || !env.PAYPAL_SANDBOX_CLIENT_SECRET || !env.PAYPAL_SANDBOX_MERCHANT_ID)
          return json(request, { error: 'Sandbox webhook is not configured' }, 503);
        const paypal = new PayPalSandbox({ clientId: env.PAYPAL_SANDBOX_CLIENT_ID,
          clientSecret: env.PAYPAL_SANDBOX_CLIENT_SECRET, merchantId: env.PAYPAL_SANDBOX_MERCHANT_ID });
        return receiveWebhook(request, { db: env.SANDBOX_DB, paypal, webhookId: env.PAYPAL_SANDBOX_WEBHOOK_ID });
      }
      if (url.pathname.startsWith('/sandbox/payments/')) {
        if (env.PAYMENTS_SANDBOX_ENABLED !== 'true' || !env.SANDBOX_DB || !env.PAYPAL_SANDBOX_CLIENT_ID ||
            !env.PAYPAL_SANDBOX_CLIENT_SECRET || !env.PAYPAL_SANDBOX_MERCHANT_ID || !env.SANDBOX_VAULT_SECRET || !env.SANDBOX_LIMIT)
          return json(request, { error: 'Sandbox checkout is not configured' }, 503);
        if (request.headers.get('Origin') !== SITE) return json(request, { error: 'Forbidden' }, 403);
        const token = cookies(request)[SESSION];
        if (!token || !/^[a-f0-9]{64}$/.test(token)) return json(request, { error: 'Sign in with Discord first' }, 401);
        const session = await env.DB.prepare('SELECT discord_id FROM website_sessions WHERE session_hash=? AND expires_at>?')
          .bind(await sha(token), Math.floor(Date.now() / 1000)).first();
        if (!session) return json(request, { error: 'Sign in with Discord first' }, 401);
        const paypal = new PayPalSandbox({ clientId: env.PAYPAL_SANDBOX_CLIENT_ID,
          clientSecret: env.PAYPAL_SANDBOX_CLIENT_SECRET, merchantId: env.PAYPAL_SANDBOX_MERCHANT_ID });
        return handleSandboxPayment(request, session.discord_id, { db: env.SANDBOX_DB, paypal,
          vaultSecret: env.SANDBOX_VAULT_SECRET, merchantId: env.PAYPAL_SANDBOX_MERCHANT_ID, limiter: env.SANDBOX_LIMIT });
      }
      if (url.pathname === '/start' && request.method === 'GET') {
        const state = random();
        const next = url.searchParams.get('next');
        const returnPage = next === '/Forum' ? 'forum' : next === '/Market' ? 'market' : next === '/Chat' ? 'chat' : '';
        const authorization = new URL('https://discord.com/oauth2/authorize');
        authorization.search = new URLSearchParams({ client_id: env.DISCORD_CLIENT_ID, redirect_uri: REDIRECT, response_type: 'code', scope: 'identify', state });
        return redirect(authorization.toString(), [cookie(STATE, state, 600), cookie(RETURN, returnPage, returnPage ? 600 : 0)]);
      }
      if (url.pathname === '/callback' && request.method === 'GET') {
        const requestCookies = cookies(request);
        const state = url.searchParams.get('state'), expected = requestCookies[STATE];
        const clear = cookie(STATE, '', 0);
        if (!state || !expected || !/^[a-f0-9]{64}$/.test(state) || state !== expected || !url.searchParams.get('code')) {
          console.log('Discord login rejected: invalid state or code');
          return redirect(`${SITE}/?login=failed`, [clear]);
        }
        stage = 'discord-token';
        const tokenResponse = await fetch('https://discord.com/api/oauth2/token', { method: 'POST', redirect: 'manual',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ client_id: env.DISCORD_CLIENT_ID, client_secret: env.DISCORD_CLIENT_SECRET,
            grant_type: 'authorization_code', code: url.searchParams.get('code'), redirect_uri: REDIRECT }) });
        if (!tokenResponse.ok) {
          console.log('Discord login rejected at token exchange; HTTP status', tokenResponse.status);
          return redirect(`${SITE}/?login=failed`, [clear]);
        }
        const token = await tokenResponse.json();
        if (typeof token.access_token !== 'string' || token.token_type?.toLowerCase() !== 'bearer') {
          console.log('Discord login rejected: invalid token response');
          return redirect(`${SITE}/?login=failed`, [clear]);
        }
        stage = 'discord-identity';
        const identity = await fetch('https://discord.com/api/v10/users/@me', { headers: { Authorization: `Bearer ${token.access_token}` }, redirect: 'manual' });
        if (!identity.ok) {
          console.log('Discord login rejected at identity lookup; HTTP status', identity.status);
          return redirect(`${SITE}/?login=failed`, [clear]);
        }
        const user = await identity.json();
        if (!/^\d{15,22}$/.test(user.id) || typeof user.username !== 'string' || user.username.length > 100) {
          console.log('Discord login rejected: invalid identity response');
          return redirect(`${SITE}/?login=failed`, [clear]);
        }
        if (await isBanned(env, user.id)) {
          await logActivity(env, request, user.id, 'login_banned', user.username);
          return redirect(`${SITE}/?login=banned`, [clear]);
        }
        const session = random(), now = Math.floor(Date.now() / 1000);
        stage = 'session-store';
        await env.DB.prepare('INSERT INTO website_sessions (session_hash,discord_id,username,expires_at) VALUES (?,?,?,?)')
          .bind(await sha(session), user.id, user.global_name || user.username, now + TIMEOUT).run();
        await logActivity(env, request, user.id, 'login', user.username);
        await recordLogin(env, request, user);
        const destination = requestCookies[RETURN] === 'forum' ? '/Forum' : requestCookies[RETURN] === 'market' ? '/Market' : requestCookies[RETURN] === 'chat' ? '/Chat' : '/';
        return redirect(SITE + destination, [clear, cookie(RETURN, '', 0), cookie(SESSION, session, TIMEOUT)]);
      }
      if (url.pathname === '/download-loader' && request.method === 'GET') {
        if (!env.LOADER_BUCKET) return json(request, { error: 'Download is not configured' }, 503);
        const token = cookies(request)[SESSION];
        if (!token || !/^[a-f0-9]{64}$/.test(token)) return json(request, { error: 'Sign in with Discord first' }, 401);
        const row = await env.DB.prepare('SELECT discord_id FROM website_sessions WHERE session_hash=? AND expires_at>?')
          .bind(await sha(token), Math.floor(Date.now() / 1000)).first();
        if (!row) return json(request, { error: 'Sign in with Discord first' }, 401);
        if (!await canDownload(row.discord_id, env)) {
          await logActivity(env, request, row.discord_id, 'download_denied');
          return json(request, { error: 'You need an active licence to download' }, 403);
        }
        const object = await env.LOADER_BUCKET.get('ZestHub-Loader.exe');
        if (!object) return json(request, { error: 'The loader has not been uploaded yet' }, 404);
        await logActivity(env, request, row.discord_id, 'download');
        const downloadName = /^[A-Za-z]{6,7}\.exe$/.test(object.customMetadata?.downloadName || '')
          ? object.customMetadata.downloadName : 'ZestHub-Loader.exe';
        return new Response(object.body, { headers: { 'Content-Type': 'application/octet-stream',
          'Content-Disposition': `attachment; filename="${downloadName}"`, 'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff' } });
      }
      if (url.pathname === '/me' && request.method === 'GET') {
        if (request.headers.get('Origin') !== SITE) return json(request, { error: 'Forbidden' }, 403);
        const token = cookies(request)[SESSION];
        if (!token || !/^[a-f0-9]{64}$/.test(token)) return json(request, { user: null, buyer: false });
        const hash = await sha(token), now = Math.floor(Date.now() / 1000);
        const row = await env.DB.prepare('SELECT discord_id,username,expires_at FROM website_sessions WHERE session_hash=? AND expires_at>?')
          .bind(hash, now).first();
        if (!row) return json(request, { user: null, buyer: false });
        const profile = await getProfile(row.discord_id, env), { access, avatarUrl } = profile;
        const inviteAccess = Boolean(await env.DB.prepare('SELECT 1 FROM site_invite_redemptions WHERE discord_id=?')
          .bind(row.discord_id).first());
        await recordVisit(env, request, row, profile);
        const renew = [];
        if (Number.isInteger(row.expires_at) && row.expires_at < now + TIMEOUT - RENEW_AFTER) {
          await env.DB.prepare('UPDATE website_sessions SET expires_at=? WHERE session_hash=?').bind(now + TIMEOUT, hash).run();
          renew.push(cookie(SESSION, token, TIMEOUT));
        }
        return json(request, { user: { id: row.discord_id, name: row.username, role: access.role, avatarUrl, inviteAccess }, buyer: access.buyer, marketOwner: access.marketOwner, shoutboxWriter: access.shoutboxWriter }, 200, renew);
      }
      if (url.pathname === '/logout' && request.method === 'POST') {
        if (request.headers.get('Origin') !== SITE) return json(request, { error: 'Forbidden' }, 403);
        const token = cookies(request)[SESSION];
        if (token && /^[a-f0-9]{64}$/.test(token)) await env.DB.prepare('DELETE FROM website_sessions WHERE session_hash=?').bind(await sha(token)).run();
        return json(request, { ok: true }, 200, [cookie(SESSION, '', 0)]);
      }
      return json(request, { error: 'Not found' }, 404);
    } catch (error) {
      console.error('Discord login failed at', stage, 'error type:', error?.name || 'Error');
      if (url.pathname === '/callback') return redirect(`${SITE}/?login=failed`, [cookie(STATE, '', 0)]);
      return json(request, { error: 'Login temporarily unavailable' }, 503);
    }
}

async function scheduled(_event, env) {
    try { await env.DB.prepare('DELETE FROM website_sessions WHERE expires_at<=?').bind(Math.floor(Date.now() / 1000)).run(); }
    catch { console.error('Could not clean up expired sessions'); }
    try { await env.DB.prepare('DELETE FROM activity_log WHERE at<?').bind(Math.floor(Date.now() / 1000) - 90 * 86400).run(); }
    catch { /* activity log not set up yet */ }
    try { await retryRedeemedBuyerRoles(env); }
    catch { console.error('Website buyer roles require reconciliation'); }
    if (env.PAYMENTS_SANDBOX_ENABLED !== 'true' || !env.SANDBOX_DB || !env.PAYPAL_SANDBOX_WEBHOOK_ID ||
        !env.PAYPAL_SANDBOX_CLIENT_ID || !env.PAYPAL_SANDBOX_CLIENT_SECRET || !env.PAYPAL_SANDBOX_MERCHANT_ID || !env.SANDBOX_VAULT_SECRET) return;
    const paypal = new PayPalSandbox({ clientId: env.PAYPAL_SANDBOX_CLIENT_ID,
      clientSecret: env.PAYPAL_SANDBOX_CLIENT_SECRET, merchantId: env.PAYPAL_SANDBOX_MERCHANT_ID });
    const now = Math.floor(Date.now() / 1000);
    const result = await env.SANDBOX_DB.prepare(`SELECT event_id,event_type,attempts FROM paypal_webhook_events
      WHERE processed_at IS NULL AND next_attempt_at<=?
      ORDER BY next_attempt_at,received_at LIMIT 20`).bind(now).all();
    for (const event of result.results) {
      try {
        if (event.event_type === 'PAYMENT.CAPTURE.COMPLETED')
          await processCompletedEvent(env.SANDBOX_DB, paypal, env.SANDBOX_VAULT_SECRET, env.PAYPAL_SANDBOX_MERCHANT_ID, event.event_id);
        else await processReversalEvent(env.SANDBOX_DB, paypal, event.event_id);
      }
      catch {
        const delay = Math.min(86400, 300 * 2 ** Math.min(event.attempts, 9));
        await env.SANDBOX_DB.prepare(`UPDATE paypal_webhook_events SET attempts=attempts+1,next_attempt_at=?
          WHERE event_id=? AND processed_at IS NULL`).bind(now + delay, event.event_id).run();
        console.error('Sandbox webhook requires reconciliation');
      }
    }
  }
