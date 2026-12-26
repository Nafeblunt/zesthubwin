import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";

const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
const script = readFileSync(new URL("./entry.js", import.meta.url), "utf8");
const shell = readFileSync(new URL("./shell.js", import.meta.url), "utf8");
const css = readFileSync(new URL("./style.css", import.meta.url), "utf8");

function loadEntry(query = "", fetchImpl = async () => Response.json({ ok: true }), accessHint = false) {
  const listeners = new Map();
  const loginButton = { addEventListener(type, callback) { listeners.set(type, callback); } };
  const entry = { hidden: true };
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
  const storage = new Map(accessHint ? [["zest:invite-access", "1"]] : []);
  const sessionStorage = {
    getItem(key) { return storage.get(key) || null; },
    setItem(key, value) { storage.set(key, value); },
    removeItem(key) { storage.delete(key); },
  };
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
  runInNewContext(script, { document, window, URLSearchParams, fetch: fetchImpl, sessionStorage });
  return { listeners, entry, siteContent, status, redirects, storage, loginButton, profile, avatar, avatarFallback, name, inviteForm, inviteInput, inviteSubmit };
}

test("creates moving stars for the entry screen and main site", () => {
  const entryStars = [];
  const siteStars = [];
  const siteContent = { prepend(container) { assert.equal(container.className, "Stars site-stars"); } };
  const document = {
    body: { classList: { toggle() {} } },
    querySelector(selector) { return selector === ".entry .Stars" ? { replaceChildren() { entryStars.length = 0; }, appendChild(star) { entryStars.push(star); } } : null; },
    getElementById(id) { return id === "site-content" ? siteContent : null; },
    createElement() { return { style: { setProperty(name, value) { this[name] = value; } }, replaceChildren() { siteStars.length = 0; }, appendChild(star) { siteStars.push(star); } }; },
  };
  const setup = shell.slice(0, shell.indexOf("  // Only the first page")) + "})();";
  runInNewContext(setup, { document, Math, Date: class extends Date { constructor() { super(2026, 11, 24); } }, setInterval() {} });
  assert.equal(entryStars.length, 100);
  assert.equal(siteStars.length, 100);
  for (const star of [...entryStars, ...siteStars]) {
    assert.equal(star.className, "star");
    assert.match(star.style.animationDuration, /s$/);
    assert.match(star.style["--drift"], /px$/);
  }
});

test("uses snow.jpg from Christmas through New Year, then restores stars", () => {
  const particles = [];
  let christmasWeek = false;
  let today = new Date(2026, 11, 25);
  let refresh;
  const container = { replaceChildren() { particles.length = 0; }, appendChild(particle) { particles.push(particle); } };
  const document = {
    body: { prepend() {}, classList: { toggle(name, enabled) { assert.equal(name, "christmas-week"); christmasWeek = enabled; } } },
    querySelector() { return { replaceChildren() {}, appendChild() {} }; },
    getElementById() { return null; },
    createElement() { return { style: { setProperty(name, value) { this[name] = value; } },
      addEventListener(type, callback) { if (type === "animationiteration") this.onIteration = callback; },
      replaceChildren: container.replaceChildren, appendChild: container.appendChild }; },
  };
  const setup = shell.slice(0, shell.indexOf("  // Only the first page")) + "})();";
  runInNewContext(setup, { document, Math, Date: class extends Date { constructor() { super(today); } },
    setInterval(callback) { refresh = callback; } });
  assert.equal(particles.length, 45);
  assert.equal(christmasWeek, true);
  assert.ok(particles.every(particle => particle.className === "snowflake"));
  assert.ok(particles.every(particle => particle.style.top === "-30px"));
  assert.match(particles[0].style.animationDuration, /s, .*s$/);
  assert.match(particles[0].style["--sway-left"], /^-\d+(\.\d+)?px$/);
  particles[0].style.left = "reset";
  particles[0].onIteration({ animationName: "snow-fall" });
  assert.match(particles[0].style.left, /%$/);
  assert.match(css, /\.snowflake[\s\S]*snowflake\.png/);
  assert.match(css, /@keyframes snow-sway/);
  assert.match(css, /body\.christmas-week \{\s*background: linear-gradient\(/);
  assert.match(css, /\.christmas-week \.entry-panel \{\s*box-shadow: 0 4px 20px rgba\(255, 255, 255, 0\.404\), 0 0 12px rgba\(255, 255, 255, 0\.363\)/);
  today = new Date(2027, 0, 1);
  refresh();
  assert.equal(particles.length, 45);
  today = new Date(2027, 0, 2);
  refresh();
  assert.equal(particles.length, 100);
  assert.equal(christmasWeek, false);
  assert.ok(particles.every(particle => particle.className === "star"));
});

test("community pages return to Home until the Discord account has an invite", () => {
  function page(accessHint = false) {
    const classes = new Set();
    const redirects = [];
    let onSession;
    const body = { classList: { add(value) { classes.add(value); }, remove(value) { classes.delete(value); },
      toggle(value, enabled) { if (enabled) classes.add(value); else classes.delete(value); } }, prepend() {} };
    const document = {
      body,
      querySelector() { return null; },
      getElementById() { return null; },
      createElement() { return { style: { setProperty() {} }, replaceChildren() {}, appendChild() {}, addEventListener() {} }; },
    };
    const window = { addEventListener(type, callback) { if (type === "zest:session") onSession = callback; },
      location: { replace(path) { redirects.push(path); } } };
    const storage = new Map(accessHint ? [["zest:invite-access", "1"]] : []);
    const sessionStorage = {
      getItem(key) { return key === "zest:entered" ? "1" : storage.get(key) || null; },
      setItem(key, value) { storage.set(key, value); },
      removeItem(key) { storage.delete(key); },
    };
    const setup = shell.slice(0, shell.indexOf("  const host =")) + "})();";
    runInNewContext(setup, { document, window, sessionStorage, Math, setInterval() {} });
    return { classes, redirects, onSession, storage };
  }
  const blocked = page();
  assert.equal(blocked.classes.has("site-checking"), true);
  blocked.onSession({ detail: { user: { inviteAccess: false } } });
  assert.deepEqual(blocked.redirects, ["/"]);
  const allowed = page();
  allowed.onSession({ detail: { user: { inviteAccess: true } } });
  assert.equal(allowed.classes.has("site-checking"), false);
  assert.deepEqual(allowed.redirects, []);
  assert.equal(allowed.storage.get("zest:invite-access"), "1");
  const hinted = page(true);
  assert.equal(hinted.classes.has("site-checking"), false);
  hinted.onSession({ detail: { user: { inviteAccess: false } } });
  assert.deepEqual(hinted.redirects, ["/"]);
  assert.equal(hinted.storage.has("zest:invite-access"), false);
});

test("Home restores the site immediately from a verified access hint, then rechecks it", () => {
  const page = loadEntry("", async () => Response.json({ ok: true }), true);
  assert.equal(page.entry.hidden, true);
  assert.equal(page.siteContent.hidden, false);
  page.listeners.get("zest:session")({ detail: { user: null } });
  assert.equal(page.entry.hidden, false);
  assert.equal(page.siteContent.hidden, true);
  assert.equal(page.storage.has("zest:invite-access"), false);
});

test("same-site page navigation opts into a cross-document transition", () => {
  assert.match(css, /@view-transition\s*\{\s*navigation:\s*auto;/);
});

test("Home chooses its first visible view after checking the access hint", () => {
  assert.equal((html.match(/<body>/g) || []).length, 1);
  assert.match(html, /<main class="entry" id="entry" hidden>/);
  assert.match(html, /<div class="entry-form">/);
  assert.match(html, /<div class="entry-panel">\s*<h1>Zest Hub<\/h1>/);
  assert.match(html, /<button id="entry-login" type="button">Log in with Discord<\/button>/);
  assert.match(html, /<div id="entry-profile"[^>]*hidden>/);
  assert.match(html, /<form id="entry-invite-form">/);
  assert.match(html, /<div id="site-content" hidden>/);
  assert.doesNotMatch(html, /id="(?:Username|Password)"/);
  const firstVisit = loadEntry();
  assert.equal(firstVisit.entry.hidden, false);
  assert.equal(firstVisit.siteContent.hidden, true);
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
  assert.equal(page.storage.get("zest:invite-access"), "1");
  page.listeners.get("zest:session")({ detail: { user: { id: "123", inviteAccess: true } } });
  assert.equal(page.entry.hidden, true);
  page.listeners.get("zest:session")({ detail: { user: null } });
  assert.equal(page.entry.hidden, false);
  assert.equal(page.siteContent.hidden, true);
  assert.equal(page.inviteInput.disabled, true);
  assert.equal(page.storage.has("zest:invite-access"), false);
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
