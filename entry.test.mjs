import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";

const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
const script = readFileSync(new URL("./entry.js", import.meta.url), "utf8");
const shell = readFileSync(new URL("./shell.js", import.meta.url), "utf8");

function loadEntry(query = "") {
  const listeners = new Map();
  const loginButton = { addEventListener(type, callback) { listeners.set(type, callback); } };
  const entry = { hidden: false };
  const siteContent = { hidden: true };
  const status = { textContent: "" };
  const redirects = [];
  const window = {
    location: { search: query, assign(url) { redirects.push(url); } },
    addEventListener(type, callback) { listeners.set(type, callback); },
  };
  const document = {
    getElementById(id) { return ({ "entry-login": loginButton, "entry-status": status, entry, "site-content": siteContent })[id]; },
  };
  runInNewContext(script, { document, window, URLSearchParams });
  return { listeners, entry, siteContent, status, redirects };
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

test("entry screen is the only visible initial page content", () => {
  assert.equal((html.match(/<body>/g) || []).length, 1);
  assert.match(html, /<div class="entry-form">/);
  assert.match(html, /<div class="entry-panel">\s*<h1>Zest Hub<\/h1>/);
  assert.match(html, /<div class="entry-button-panel">\s*<button id="entry-login" type="button">Log in with Discord<\/button>/);
  assert.match(html, /<div id="site-content" hidden>/);
  assert.doesNotMatch(html, /id="(?:Username|Password|Invite)"/);
});

test("Discord button starts the existing login flow", () => {
  const page = loadEntry();
  page.listeners.get("click")();
  assert.deepEqual(page.redirects, ["https://login.zesthub.win/start"]);
  assert.equal(page.entry.hidden, false);
  assert.equal(page.siteContent.hidden, true);
});

test("verified Discord session reveals the site and logout restores entry", () => {
  const page = loadEntry();
  page.listeners.get("zest:session")({ detail: { user: { id: "123" } } });
  assert.equal(page.entry.hidden, true);
  assert.equal(page.siteContent.hidden, false);
  page.listeners.get("zest:session")({ detail: { user: null } });
  assert.equal(page.entry.hidden, false);
  assert.equal(page.siteContent.hidden, true);
});

test("failed Discord login stays on the entry screen with a message", () => {
  const page = loadEntry("?login=failed");
  assert.match(page.status.textContent, /cancelled or failed/);
  assert.equal(page.entry.hidden, false);
});
