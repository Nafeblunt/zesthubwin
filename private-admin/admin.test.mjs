import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import vm from 'node:vm';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import worker, { createInviteCodes, randomLoaderName } from './admin.mjs';
import dashboard from './dashboard.mjs';

test('loader download names contain six or seven mixed-case letters', () => {
  for (let i = 0; i < 100; i++) {
    const name = randomLoaderName();
    assert.match(name, /^[A-Za-z]{6,7}\.exe$/);
    assert.match(name.slice(0, -4), /[a-z]/);
    assert.match(name.slice(0, -4), /[A-Z]/);
  }
});

test('unconfigured worker and missing identity fail closed', async () => {
  let writes = 0;
  const env = { DLL_BUCKET: { put: async () => writes++ } };
  assert.equal((await worker.fetch(new Request('https://admin.example/'), env)).status, 403);
  assert.equal((await worker.fetch(new Request('https://admin.example/upload', { method: 'PUT', body: 'x' }), env)).status, 403);
  assert.equal(writes, 0);
});

test('forged identity does not authorize upload', async () => {
  let writes = 0;
  const env = { ACCESS_TEAM_DOMAIN: 'https://invalid.example', ACCESS_AUD: 'aud', OWNER_EMAIL: 'owner@example.com',
    DLL_BUCKET: { put: async () => writes++ } };
  const request = new Request('https://admin.example/upload', { method: 'PUT', body: 'x',
    headers: { 'Cf-Access-Jwt-Assertion': 'forged', Origin: 'https://admin.example' } });
  assert.equal((await worker.fetch(request, env)).status, 403);
  assert.equal(writes, 0);
});

test('invite codes are random, hashed, and limited by the chosen number of uses', async () => {
  const sqlite = new DatabaseSync(':memory:');
  try {
    sqlite.exec(readFileSync(new URL('../discord-login/invite-schema.sql', import.meta.url), 'utf8'));
    const db = { prepare(sql) { const statement = sqlite.prepare(sql); return { bind(...args) { return () => statement.run(...args); } }; },
      async batch(statements) { for (const statement of statements) statement(); } };
    const keys = await createInviteCodes(db, 3, 2);
    assert.equal(new Set(keys).size, 3);
    for (const key of keys) {
      assert.match(key, /^ZEST-[A-F0-9]{32}$/);
      const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('site-invite:' + key))),
        n => n.toString(16).padStart(2, '0')).join('');
      const row = sqlite.prepare('SELECT max_uses,expires_at FROM site_invites WHERE code_hash=?').get(digest);
      assert.equal(row.max_uses, 2);
      assert.equal(row.expires_at, null);
    }
    assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM site_invites').get().count, 3);
    await assert.rejects(createInviteCodes(db, 0, 1), RangeError);
    await assert.rejects(createInviteCodes(db, 1, -1), RangeError);
  } finally { sqlite.close(); }
});

test('admin dashboard includes a working invite generation view', () => {
  assert.match(dashboard, /data-view="invites"/);
  assert.match(dashboard, /id="invite-create"/);
  assert.match(dashboard, /fetch\('\/api\/invites'/);
  new vm.Script(dashboard.match(/<script>([\s\S]*?)<\/script>/)[1]);
});

test('admin snowflakes replace stars only during Christmas week', () => {
  const script = dashboard.match(/<script>([\s\S]*?)<\/script>/)[1];
  const setup = script.slice(0, script.indexOf('let licenses='));
  const particles = [];
  let christmasWeek = false;
  let today = new Date(2026, 11, 25);
  let refresh;
  const container = { replaceChildren() { particles.length = 0; }, append(particle) { particles.push(particle); } };
  vm.runInNewContext(setup, { document: { body: { classList: { toggle(name, enabled) {
    assert.equal(name, 'christmas-week'); christmasWeek = enabled; } } }, querySelector() { return container; },
    createElement() { return { style: { setProperty(name, value) { this[name] = value; } },
      addEventListener(type, callback) { if (type === 'animationiteration') this.onIteration = callback; } }; } }, Math,
    Date: class extends Date { constructor() { super(today); } }, setInterval(callback) { refresh = callback; } });
  assert.equal(particles.length, 40);
  assert.equal(christmasWeek, true);
  assert.ok(particles.every(particle => particle.className === 'snowflake'));
  assert.ok(particles.every(particle => particle.style.top === '-30px'));
  assert.match(particles[0].style.animationDuration, /s, .*s$/);
  particles[0].style.left = 'reset';
  particles[0].onIteration({ animationName: 'snow-fall' });
  assert.match(particles[0].style.left, /%$/);
  today = new Date(2027, 0, 1);
  refresh();
  assert.equal(particles.length, 40);
  today = new Date(2027, 0, 2);
  refresh();
  assert.equal(particles.length, 48);
  assert.equal(christmasWeek, false);
  assert.ok(particles.every(particle => particle.className === ''));
});

test('authenticated invite endpoint creates codes and rejects other origins', async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...await exportJWK(publicKey), kid: 'invite-test', alg: 'RS256', use: 'sig' };
  const issuer = 'https://test.cloudflareaccess.com';
  const token = await new SignJWT({ email: 'owner@example.com' })
    .setProtectedHeader({ alg: 'RS256', kid: 'invite-test' }).setIssuer(issuer).setAudience('test-audience')
    .setIssuedAt().setExpirationTime('5m').sign(privateKey);
  const originalFetch = globalThis.fetch;
  const writes = [];
  const env = { DLL_BUCKET: {}, ACCESS_TEAM_DOMAIN: issuer, ACCESS_AUD: 'test-audience', OWNER_EMAIL: 'owner@example.com',
    LICENSE_DB: { prepare(sql) { return { bind(...args) { return () => writes.push({ sql, args }); } }; },
      async batch(statements) { for (const statement of statements) statement(); } } };
  const request = origin => new Request('https://admin.example/api/invites', { method: 'POST', headers: {
    Origin: origin, 'Cf-Access-Jwt-Assertion': token, 'Content-Type': 'application/json'
  }, body: JSON.stringify({ count: 2, maxUses: 3 }) });
  try {
    globalThis.fetch = async () => Response.json({ keys: [jwk] });
    const denied = await worker.fetch(request('https://other.example'), env);
    assert.equal(denied.status, 403);
    assert.equal(writes.length, 0);
    const response = await worker.fetch(request('https://admin.example'), env);
    assert.equal(response.status, 201);
    const { keys } = await response.json();
    assert.equal(keys.length, 2);
    assert.equal(writes.length, 2);
    assert.equal(writes[0].args[1], 3);
  } finally { globalThis.fetch = originalFetch; }
});
