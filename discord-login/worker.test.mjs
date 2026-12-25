import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker, { getDiscordAccess, hasBuyerAccess } from './worker.mjs';

const db = { prepare: () => ({ bind: () => ({ first: async () => null, run: async () => ({ success: true }) }) }) };
const env = { DB: db, DISCORD_CLIENT_ID: '123', DISCORD_CLIENT_SECRET: 'test' };

test('missing configuration fails closed', async () => {
  assert.equal((await worker.fetch(new Request('https://login.zesthub.win/start'), {})).status, 503);
});
test('login begins with random state in an HttpOnly cookie', async () => {
  const r = await worker.fetch(new Request('https://login.zesthub.win/start'), env);
  assert.equal(r.status, 302);
  const target = new URL(r.headers.get('location'));
  assert.equal(target.origin, 'https://discord.com');
  assert.equal(target.searchParams.get('scope'), 'identify');
  assert.match(target.searchParams.get('state'), /^[a-f0-9]{64}$/);
  assert.match(r.headers.get('set-cookie'), /HttpOnly/);
  assert.match(r.headers.get('set-cookie'), /SameSite=Lax/);
});
test('login only remembers allowed community return paths', async () => {
  const forum = await worker.fetch(new Request('https://login.zesthub.win/start?next=%2FForum'), env);
  assert.match(forum.headers.get('set-cookie'), /__Host-zest_return=forum/);
  const chat = await worker.fetch(new Request('https://login.zesthub.win/start?next=%2FChat'), env);
  assert.match(chat.headers.get('set-cookie'), /__Host-zest_return=chat/);
  const external = await worker.fetch(new Request('https://login.zesthub.win/start?next=https%3A%2F%2Fevil.example'), env);
  assert.doesNotMatch(external.headers.get('set-cookie'), /__Host-zest_return=forum|__Host-zest_return=market/);
});
test('callback rejects missing or mismatched state', async () => {
  const r = await worker.fetch(new Request('https://login.zesthub.win/callback?state=bad&code=fake'), env);
  assert.equal(r.status, 302);
  assert.equal(r.headers.get('location'), 'https://zesthub.win/?login=failed');
});
test('session endpoints reject other origins', async () => {
  const get = new Request('https://login.zesthub.win/me', { headers: { Origin: 'https://evil.example' } });
  const post = new Request('https://login.zesthub.win/logout', { method: 'POST', headers: { Origin: 'https://evil.example' } });
  assert.equal((await worker.fetch(get, env)).status, 403);
  assert.equal((await worker.fetch(post, env)).status, 403);
});
test('an anonymous session is returned as signed out', async () => {
  const request = new Request('https://login.zesthub.win/me', { headers: { Origin: 'https://zesthub.win' } });
  const r = await worker.fetch(request, env);
  assert.deepEqual(await r.json(), { user: null, buyer: false });
  assert.equal(r.headers.get('access-control-allow-origin'), 'https://zesthub.win');
});

test('invite redemption requires the website origin and a Discord session', async () => {
  const url = 'https://login.zesthub.win/entry/invite';
  const body = JSON.stringify({ code: 'HELLO-123' });
  assert.equal((await worker.fetch(new Request(url, { method: 'POST', body, headers: { Origin: 'https://evil.example' } }), env)).status, 403);
  assert.equal((await worker.fetch(new Request(url, { method: 'POST', body, headers: { Origin: 'https://zesthub.win' } }), env)).status, 401);
  const preflight = await worker.fetch(new Request(url, { method: 'OPTIONS', headers: { Origin: 'https://zesthub.win' } }), env);
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://zesthub.win');
});

test('valid invite is redeemed for the authenticated Discord account', async () => {
  const id = '123456789012345678';
  const expectedHash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('site-invite:HELLO-123'))),
    n => n.toString(16).padStart(2, '0')).join('');
  const redeemed = new Set();
  const db = { prepare(sql) { return { bind(...args) { return {
    first: async () => sql.includes('website_sessions') ? { discord_id: id } : sql.includes('site_invite_redemptions') && redeemed.has(args[0]) ? { 1: 1 } : null,
    run: async () => {
      if (sql.includes('INSERT OR IGNORE INTO site_invite_redemptions')) {
        assert.equal(args[0], id);
        assert.equal(args[2], expectedHash);
        if (redeemed.has(id)) return { meta: { changes: 0 } };
        redeemed.add(id);
        return { meta: { changes: 1 } };
      }
      return { meta: { changes: 1 } };
    }
  }; } }; } };
  const config = { ...env, DB: db, COMMUNITY_LIMIT: { limit: async () => ({ success: true }) } };
  const request = code => new Request('https://login.zesthub.win/entry/invite', { method: 'POST', headers: {
    Origin: 'https://zesthub.win', Cookie: '__Host-zest_session=' + 'a'.repeat(64), 'Content-Type': 'application/json'
  }, body: JSON.stringify({ code }) });
  assert.equal((await worker.fetch(request('bad'), config)).status, 400);
  const response = await worker.fetch(request('hello-123'), config);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(redeemed.has(id), true);
  assert.equal((await worker.fetch(request('HELLO-123'), config)).status, 200);
});

test('invite redemption enforces use limits and expiry in SQLite', async () => {
  const database = new DatabaseSync(':memory:');
  try {
    database.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
    database.exec(readFileSync(new URL('./invite-schema.sql', import.meta.url), 'utf8'));
    const digest = async value => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))),
      n => n.toString(16).padStart(2, '0')).join('');
    const codeHash = await digest('site-invite:HELLO-123');
    database.prepare('INSERT INTO site_invites(code_hash,max_uses,expires_at) VALUES (?,?,?)')
      .run(codeHash, 1, Math.floor(Date.now() / 1000) + 3600);
    const tokens = ['a'.repeat(64), 'b'.repeat(64)];
    for (const [i, token] of tokens.entries()) {
      database.prepare('INSERT INTO website_sessions(session_hash,discord_id,username,expires_at) VALUES (?,?,?,?)')
        .run(await digest(token), String(i + 1).repeat(18), `User ${i + 1}`, Math.floor(Date.now() / 1000) + 3600);
    }
    const config = { ...env, DB: { prepare(sql) { const statement = database.prepare(sql); return { bind(...args) { return {
      first: async () => statement.get(...args) || null,
      run: async () => ({ meta: { changes: statement.run(...args).changes } })
    }; } }; } }, COMMUNITY_LIMIT: { limit: async () => ({ success: true }) } };
    const request = (token, code) => new Request('https://login.zesthub.win/entry/invite', { method: 'POST', headers: {
      Origin: 'https://zesthub.win', Cookie: `__Host-zest_session=${token}`
    }, body: JSON.stringify({ code }) });
    assert.equal((await worker.fetch(request(tokens[0], 'HELLO-123'), config)).status, 200);
    assert.equal((await worker.fetch(request(tokens[1], 'HELLO-123'), config)).status, 400);
    assert.equal((await worker.fetch(request(tokens[0], 'HELLO-123'), config)).status, 200);
    database.prepare('UPDATE site_invites SET expires_at=?').run(Math.floor(Date.now() / 1000) - 1);
    assert.equal((await worker.fetch(request(tokens[1], 'HELLO-123'), config)).status, 400);
  } finally { database.close(); }
});

test('signed-in sessions include the Discord profile avatar with default fallback', async () => {
  const original = globalThis.fetch;
  const id = '123456789012345678';
  const config = { ...env, DISCORD_BOT_TOKEN: 'test', DISCORD_GUILD_ID: id,
    DISCORD_BUYER_ROLE_ID: '123456789012345680',
    DB: { prepare: () => ({ bind: () => ({ first: async () => ({ discord_id: id, username: 'Test' }) }) }) } };
  try {
    for (const [profile, expected] of [
      [{ avatar: 'abc123', discriminator: '0' }, `https://cdn.discordapp.com/avatars/${id}/abc123.png?size=80`],
      [{ avatar: 'a_abc123', discriminator: '0' }, `https://cdn.discordapp.com/avatars/${id}/a_abc123.gif?size=80`],
      [{ avatar: null, discriminator: '0' }, 'https://cdn.discordapp.com/embed/avatars/0.png'],
      [{ avatar: null, discriminator: '1234' }, 'https://cdn.discordapp.com/embed/avatars/4.png'],
      [null, 'https://cdn.discordapp.com/embed/avatars/0.png']
    ]) {
      globalThis.fetch = async url => {
        if (String(url) === `https://discord.com/api/v10/users/${id}`)
          return profile ? Response.json({ id, username: 'Test', ...profile }) : new Response(null, { status: 503 });
        if (String(url).endsWith('/roles')) return Response.json([{ id: config.DISCORD_BUYER_ROLE_ID, position: 2 }]);
        if (String(url).includes('/members/')) return Response.json({ roles: [] });
        return Response.json({ owner_id: '999999999999999999' });
      };
      const response = await worker.fetch(new Request('https://login.zesthub.win/me', { headers: {
        Origin: 'https://zesthub.win', Cookie: '__Host-zest_session=' + 'a'.repeat(64)
      } }), config);
      assert.equal(response.status, 200);
      const session = await response.json();
      assert.equal(session.user.avatarUrl, expected);
      assert.equal(session.user.name, 'Test');
      assert.equal(session.user.inviteAccess, true);
      assert.equal(session.buyer, false);
    }
  } finally { globalThis.fetch = original; }
});
test('loader download checks the session and Discord role before reading the private object', async () => {
  const original = globalThis.fetch;
  let reads = 0, authorized = false;
  const config = { ...env, DISCORD_BOT_TOKEN: 'test', DISCORD_GUILD_ID: '123456789012345678',
    DISCORD_BUYER_ROLE_ID: '123456789012345680',
    DB: { prepare: () => ({ bind: () => ({ first: async () => ({ discord_id: '111111111111111111' }) }) }) },
    LOADER_BUCKET: { get: async key => { reads++; assert.equal(key, 'ZestHub-Loader.exe'); return { body: 'test loader', customMetadata: { downloadName: 'aBcDeF.exe' } }; } } };
  try {
    globalThis.fetch = async url => String(url).endsWith('/roles')
      ? Response.json([{ id: config.DISCORD_BUYER_ROLE_ID, position: 2 }])
      : String(url).includes('/members/') ? Response.json({ roles: authorized ? [config.DISCORD_BUYER_ROLE_ID] : [] })
      : Response.json({ owner_id: '999999999999999999' });
    const request = cookie => new Request('https://login.zesthub.win/download-loader', { headers: cookie ? { Cookie: cookie } : {} });
    assert.equal((await worker.fetch(request(), config)).status, 401);
    const cookie = '__Host-zest_session=' + 'a'.repeat(64);
    assert.equal((await worker.fetch(request(cookie), config)).status, 403);
    assert.equal(reads, 0);
    authorized = true;
    const response = await worker.fetch(request(cookie), config);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-disposition'), /aBcDeF\.exe/);
    assert.equal(await response.text(), 'test loader');
    assert.equal(reads, 1);
  } finally { globalThis.fetch = original; }
});
test('expired sessions and Discord failures cannot download the loader', async () => {
  const original = globalThis.fetch;
  let reads = 0, session = null;
  const config = { ...env, DISCORD_BOT_TOKEN: 'test', DISCORD_GUILD_ID: '123456789012345678',
    DISCORD_BUYER_ROLE_ID: '123456789012345680',
    DB: { prepare: () => ({ bind: () => ({ first: async () => session }) }) },
    LOADER_BUCKET: { get: async () => { reads++; return { body: 'private' }; } } };
  const request = () => new Request('https://login.zesthub.win/download-loader', { headers: {
    Cookie: '__Host-zest_session=' + 'a'.repeat(64), 'X-Buyer': 'true'
  } });
  try {
    assert.equal((await worker.fetch(request(), config)).status, 401);
    session = { discord_id: '111111111111111111' };
    globalThis.fetch = async () => new Response(null, { status: 503 });
    assert.equal((await worker.fetch(request(), config)).status, 503);
    assert.equal(reads, 0);
  } finally { globalThis.fetch = original; }
});
test('sandbox checkout stays disabled unless explicitly configured', async () => {
  const request = new Request('https://login.zesthub.win/sandbox/payments/config', { headers: { Origin: 'https://zesthub.win' } });
  const r = await worker.fetch(request, env);
  assert.equal(r.status, 503);
});
test('sandbox webhooks and scheduler fail closed when missing configuration', async () => {
  const request = new Request('https://login.zesthub.win/sandbox/payments/webhook', { method: 'POST', body: '{}' });
  const r = await worker.fetch(request, env);
  assert.equal(r.status, 503);
  await worker.scheduled({}, env);
});
test('role check allows Buyer and higher roles, denies lower and non-members', async () => {
  const original = globalThis.fetch;
  const config = { DISCORD_BOT_TOKEN: 'test', DISCORD_GUILD_ID: '123456789012345678', DISCORD_BUYER_ROLE_ID: '123456789012345680' };
  let memberRoles = ['123456789012345679'];
  try {
    globalThis.fetch = async url => {
      if (String(url).endsWith('/roles')) return Response.json([
        { id: '123456789012345679', position: 1 }, { id: config.DISCORD_BUYER_ROLE_ID, position: 2 },
        { id: '123456789012345681', position: 3 }
      ]);
      if (String(url).includes('/members/')) return memberRoles ? Response.json({ roles: memberRoles }) : new Response('', { status: 404 });
      return Response.json({ owner_id: '999999999999999999' });
    };
    assert.equal(await hasBuyerAccess('111111111111111111', config), false);
    memberRoles = [config.DISCORD_BUYER_ROLE_ID];
    assert.equal(await hasBuyerAccess('111111111111111111', config), true);
    memberRoles = ['123456789012345681'];
    assert.equal(await hasBuyerAccess('111111111111111111', config), true);
    assert.equal(await hasBuyerAccess('999999999999999999', config), true);
    memberRoles = null;
    assert.equal(await hasBuyerAccess('111111111111111111', config), false);
  } finally { globalThis.fetch = original; }
});
test('Discord access displays the highest assigned role while keeping buyer checks', async () => {
  const original = globalThis.fetch;
  const config = { DISCORD_BOT_TOKEN: 'test', DISCORD_GUILD_ID: '123456789012345678', DISCORD_BUYER_ROLE_ID: '123456789012345680' };
  let memberRoles = ['123456789012345679', '123456789012345681'];
  try {
    globalThis.fetch = async url => String(url).endsWith('/roles') ? Response.json([
      { id: '123456789012345679', name: 'Member', position: 1 },
      { id: config.DISCORD_BUYER_ROLE_ID, name: 'Buyer', position: 2 },
      { id: '123456789012345681', name: 'Mod', position: 3 }
    ]) : String(url).includes('/members/') ? Response.json({ roles: memberRoles })
      : Response.json({ owner_id: '999999999999999999' });
    assert.deepEqual(await getDiscordAccess('111111111111111111', config), { role: 'Mod', buyer: true, marketOwner: false, shoutboxWriter: false });
    memberRoles = ['123456789012345679'];
    assert.deepEqual(await getDiscordAccess('111111111111111111', config), { role: 'Member', buyer: false, marketOwner: false, shoutboxWriter: false });
    memberRoles = [];
    assert.deepEqual(await getDiscordAccess('111111111111111111', config), { role: 'Member', buyer: false, marketOwner: false, shoutboxWriter: false });
  } finally { globalThis.fetch = original; }
});
test('successful Discord callback creates a session without storing Discord tokens', async () => {
  const original = globalThis.fetch, writes = [];
  const fakeDB = { prepare: sql => ({ bind: (...params) => ({ run: async () => { writes.push({ sql, params }); } }) }) };
  try {
    globalThis.fetch = async url => String(url).includes('/oauth2/token')
      ? Response.json({ access_token: 'private-test-token', token_type: 'Bearer' })
      : Response.json({ id: '123456789012345678', username: 'test-user' });
    const state = 'a'.repeat(64);
    const request = new Request(`https://login.zesthub.win/callback?state=${state}&code=test`, {
      headers: { Cookie: `__Host-zest_oauth_state=${state}` }
    });
    const r = await worker.fetch(request, { ...env, DB: fakeDB });
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), 'https://zesthub.win/');
    assert.match(r.headers.get('set-cookie'), /__Host-zest_session=[a-f0-9]{64}/);
    assert.equal(writes.filter(w => w.sql.includes('website_sessions')).length, 1);
    assert.equal(JSON.stringify(writes).includes('private-test-token'), false);
  } finally { globalThis.fetch = original; }
});
test('successful login returns community visitors to the requested page', async () => {
  const original = globalThis.fetch;
  const fakeDB = { prepare: () => ({ bind: () => ({ run: async () => ({ success: true }) }) }) };
  try {
    globalThis.fetch = async url => String(url).includes('/oauth2/token')
      ? Response.json({ access_token: 'test-token', token_type: 'bearer' })
      : Response.json({ id: '123456789012345678', username: 'test-user' });
    const state = 'a'.repeat(64);
    for (const [returnPage, destination] of [['market', '/Market'], ['chat', '/Chat']]) {
      const r = await worker.fetch(new Request(`https://login.zesthub.win/callback?state=${state}&code=test`, {
        headers: { Cookie: `__Host-zest_oauth_state=${state}; __Host-zest_return=${returnPage}` }
      }), { ...env, DB: fakeDB });
      assert.equal(r.headers.get('location'), 'https://zesthub.win' + destination);
      assert.match(r.headers.get('set-cookie'), /__Host-zest_return=;.*Max-Age=0/);
    }
  } finally { globalThis.fetch = original; }
});
test('the Buyer role alone cannot download once the licence is expired or missing', async () => {
  const original = globalThis.fetch;
  let reads = 0, activeLicence = false;
  const config = { ...env, DISCORD_BOT_TOKEN: 'test', DISCORD_GUILD_ID: '123456789012345678',
    DISCORD_BUYER_ROLE_ID: '123456789012345680',
    DB: { prepare: query => ({ bind: () => ({ first: async () =>
      query.includes('website_account_licenses') ? (activeLicence ? { 1: 1 } : null) : { discord_id: '111111111111111111' } }) }) },
    LOADER_BUCKET: { get: async () => { reads++; return { body: 'loader' }; } } };
  const request = () => new Request('https://login.zesthub.win/download-loader', { headers: { Cookie: '__Host-zest_session=' + 'a'.repeat(64) } });
  try {
    globalThis.fetch = async url => String(url).endsWith('/roles')
      ? Response.json([{ id: config.DISCORD_BUYER_ROLE_ID, position: 2 }])
      : String(url).includes('/members/') ? Response.json({ roles: [config.DISCORD_BUYER_ROLE_ID] })
      : Response.json({ owner_id: '999999999999999999' });
    assert.equal((await worker.fetch(request(), config)).status, 403);
    assert.equal(reads, 0);
    activeLicence = true;
    assert.equal((await worker.fetch(request(), config)).status, 200);
    assert.equal(reads, 1);
  } finally { globalThis.fetch = original; }
});
test('banned Discord accounts cannot log in and get no session', async () => {
  const original = globalThis.fetch, writes = [];
  const fakeDB = { prepare: sql => ({ bind: (...params) => ({
    first: async () => sql.includes('banned_users') ? { 1: 1 } : null,
    run: async () => { writes.push(sql); } }) }) };
  try {
    globalThis.fetch = async url => String(url).includes('/oauth2/token')
      ? Response.json({ access_token: 'test-token', token_type: 'Bearer' })
      : Response.json({ id: '123456789012345678', username: 'banned-user' });
    const state = 'a'.repeat(64);
    const r = await worker.fetch(new Request(`https://login.zesthub.win/callback?state=${state}&code=test`, {
      headers: { Cookie: `__Host-zest_oauth_state=${state}` } }), { ...env, DB: fakeDB });
    assert.equal(r.headers.get('location'), 'https://zesthub.win/?login=banned');
    assert.doesNotMatch(r.headers.get('set-cookie') || '', /__Host-zest_session=[a-f0-9]/);
    assert.equal(writes.some(sql => sql.includes('website_sessions')), false);
    assert.equal(writes.some(sql => sql.includes('activity_log')), true);
  } finally { globalThis.fetch = original; }
});
test('suspicious requests are written to the activity log for the admin console', async () => {
  const logged = [];
  const DB = { prepare: sql => ({ bind: (...args) => ({ first: async () => null,
    run: async () => { if (sql.includes('activity_log')) logged.push(args); } }) }) };
  const config = { ...env, DB };
  const ip = { 'CF-Connecting-IP': '203.0.113.9' };
  await worker.fetch(new Request('https://login.zesthub.win/me', { headers: { Origin: 'https://evil.example', ...ip } }), config);
  await worker.fetch(new Request('https://login.zesthub.win/wp-admin/setup.php', { headers: ip }), config);
  await worker.fetch(new Request('https://login.zesthub.win/favicon.ico', { headers: ip }), config);
  const actions = logged.map(row => row[2]);
  assert.deepEqual(actions, ['sec_wrong_origin', 'sec_unknown_path']);
  assert.match(logged[0][3], /GET \/me · 403 · origin https:\/\/evil\.example/);
  assert.equal(logged[1][4], '203.0.113.9');
});
