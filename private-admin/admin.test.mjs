import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import vm from 'node:vm';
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
