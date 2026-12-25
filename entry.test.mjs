import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";

const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
const script = readFileSync(new URL("./entry.js", import.meta.url), "utf8");
const shell = readFileSync(new URL("./shell.js", import.meta.url), "utf8");

function loadEntry(query = "", fetchImpl = async () => Response.json({ ok: true })) {
  const listeners = new Map();
  const loginButton = { addEventListener(type, callback) { listeners.set(type, callback); } };
  const entry = { hidden: false };
  const siteContent = { hidden: true };
  const status = { textContent: "" };
  const profile = { hidden: true };
  const avatar = { hidden: true, addEventListener(type, callback) { listeners.set(`avatar:${type}`, callback); }, removeAttribute() {} };
  const avatarFallback = { hidden: false };
  const name = { textContent: "" };
  const inviteForm = { resetCalled: false, reset() { this.resetCalled = true; }, addEventListener(type, callback) { listeners.set(type, callback); } };
  const inviteInput = { disabled: true, value: "" };
  const inviteSubmit = { disabled: true };
  const redirects = [];
  const window = {
    location: { search: query, assign(url) { redirects.push(url); } },
    addEventListener(type, callback) { listeners.set(type, callback); },
  };
  const document = {
    getElementById(id) { return ({ "entry-login": loginButton, "entry-status": status, "entry-profile": profile,
      "entry-avatar": avatar, "entry-avatar-fallback": avatarFallback, "entry-name": name,
      "entry-invite-form": inviteForm, "entry-invite": inviteInput, "entry-submit": inviteSubmit,
      entry, "site-content": siteContent })[id]; },
  };
  runInNewContext(script, { document, window, URLSearchParams, fetch: fetchImpl });
  return { listeners, entry, siteContent, status, redirects, loginButton, profile, avatar, avatarFallback, name, inviteForm, inviteInput, inviteSubmit };
}

test("creates moving stars for the entry screen and main site", () => {
  const entryStars = [];
  const siteStars = [];
  const siteContent = { prepend(container) { assert.equal(container.className, "Stars site-stars"); } };
  const document = {
    querySelector(selector) { return selector === ".entry .Stars" ? { appendChild(star) { entryStars.push(star); } } : null; },
    getElementById(id) { return id === "site-content" ? siteContent : null; },
    createElement() { return { style: { setProperty(name, value) { this[name] = value; } }, appendChild(star) { siteStars.push(star); } }; },
  };
  const setup = shell.slice(0, shell.indexOf("  // Only the first page")) + "})();";
  runInNewContext(setup, { document, Math });
  assert.equal(entryStars.length, 100);
  assert.equal(siteStars.length, 100);
  for (const star of [...entryStars, ...siteStars]) {
    assert.equal(star.className, "star");
    assert.match(star.style.animationDuration, /s$/);
    assert.match(star.style["--drift"], /px$/);
  }
});

test("community pages return to Home until the Discord account has an invite", () => {
  function page() {
    const classes = new Set();
    const redirects = [];
    let onSession;
    const body = { classList: { add(value) { classes.add(value); }, remove(value) { classes.delete(value); } }, prepend() {} };
    const document = {
      body,
      querySelector() { return null; },
      getElementById() { return null; },
      createElement() { return { style: { setProperty() {} }, appendChild() {} }; },
    };
    const window = { addEventListener(type, callback) { if (type === "zest:session") onSession = callback; },
      location: { replace(path) { redirects.push(path); } } };
    const setup = shell.slice(0, shell.indexOf("  const host =")) + "})();";
    runInNewContext(setup, { document, window, sessionStorage: { getItem() { return "1"; } }, Math });
    return { classes, redirects, onSession };
  }
  const blocked = page();
  assert.equal(blocked.classes.has("site-checking"), true);
  blocked.onSession({ detail: { user: { inviteAccess: false } } });
  assert.deepEqual(blocked.redirects, ["/"]);
  const allowed = page();
  allowed.onSession({ detail: { user: { inviteAccess: true } } });
  assert.equal(allowed.classes.has("site-checking"), false);
  assert.deepEqual(allowed.redirects, []);
});

test("entry screen is the only visible initial page content", () => {
  assert.equal((html.match(/<body>/g) || []).length, 1);
  assert.match(html, /<div class="entry-form">/);
  assert.match(html, /<div class="entry-panel">\s*<h1>Zest Hub<\/h1>/);
  assert.match(html, /<button id="entry-login" type="button">Log in with Discord<\/button>/);
  assert.match(html, /<div id="entry-profile"[^>]*hidden>/);
  assert.match(html, /<form id="entry-invite-form">/);
  assert.match(html, /<div id="site-content" hidden>/);
  assert.doesNotMatch(html, /id="(?:Username|Password)"/);
});

test("Discord button starts the existing login flow", () => {
  const page = loadEntry();
  page.listeners.get("click")();
  assert.deepEqual(page.redirects, ["https://login.zesthub.win/start"]);
  assert.equal(page.entry.hidden, false);
  assert.equal(page.siteContent.hidden, true);
});

test("Discord profile appears above the invite field while entry remains locked", () => {
  const page = loadEntry();
  page.listeners.get("zest:session")({ detail: { user: { id: "123", name: "Tester", avatarUrl: "https://example.com/avatar.png", inviteAccess: false } } });
  assert.equal(page.entry.hidden, false);
  assert.equal(page.siteContent.hidden, true);
  assert.equal(page.profile.hidden, false);
  assert.equal(page.loginButton.hidden, true);
  assert.equal(page.name.textContent, "Tester");
  assert.equal(page.avatar.src, "https://example.com/avatar.png");
  assert.equal(page.inviteInput.disabled, false);
  assert.equal(page.inviteSubmit.disabled, false);
});

test("accepted invite opens the site and access persists through the session response", async () => {
  const calls = [];
  const page = loadEntry("", async (url, options) => { calls.push({ url, options }); return Response.json({ ok: true }); });
  page.listeners.get("zest:session")({ detail: { user: { id: "123", name: "Tester", inviteAccess: false } } });
  page.inviteInput.value = "  HELLO-123  ";
  await page.listeners.get("submit")({ preventDefault() {} });
  assert.equal(calls[0].url, "https://login.zesthub.win/entry/invite");
  assert.equal(calls[0].options.credentials, "include");
  assert.deepEqual(JSON.parse(calls[0].options.body), { code: "HELLO-123" });
  assert.equal(page.entry.hidden, true);
  assert.equal(page.siteContent.hidden, false);
  page.listeners.get("zest:session")({ detail: { user: { id: "123", inviteAccess: true } } });
  assert.equal(page.entry.hidden, true);
  page.listeners.get("zest:session")({ detail: { user: null } });
  assert.equal(page.entry.hidden, false);
  assert.equal(page.siteContent.hidden, true);
  assert.equal(page.inviteInput.disabled, true);
});

test("rejected invite leaves the site locked", async () => {
  const page = loadEntry("", async () => Response.json({ error: "Invalid invite" }, { status: 400 }));
  page.listeners.get("zest:session")({ detail: { user: { id: "123", inviteAccess: false } } });
  page.inviteInput.value = "WRONG-123";
  await page.listeners.get("submit")({ preventDefault() {} });
  assert.equal(page.entry.hidden, false);
  assert.equal(page.siteContent.hidden, true);
  assert.equal(page.status.textContent, "Invalid invite");
});

test("failed Discord login stays on the entry screen with a message", () => {
  const page = loadEntry("?login=failed");
  assert.match(page.status.textContent, /cancelled or failed/);
  assert.equal(page.entry.hidden, false);
});
