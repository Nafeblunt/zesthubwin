import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";

const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
const script = readFileSync(new URL("./entry.js", import.meta.url), "utf8");
const shell = readFileSync(new URL("./shell.js", import.meta.url), "utf8");

function loadEntry(saved = false) {
  const listeners = new Map();
  const form = {
    resetCalled: false,
    reset() { this.resetCalled = true; },
    addEventListener(type, callback) { listeners.set(type, callback); },
  };
  const entry = { hidden: false };
  const siteContent = { hidden: true };
  const stars = [];
  const starsContainer = { appendChild(star) { stars.push(star); } };
  const values = new Map(saved ? [["zest:entry-complete", "1"]] : []);
  const document = {
    getElementById(id) { return ({ "entry-form": form, entry, "site-content": siteContent })[id]; },
    querySelector(selector) { return selector === ".Stars" ? starsContainer : null; },
    createElement() { return { style: { setProperty(name, value) { this[name] = value; } } }; },
  };
  const sessionStorage = {
    getItem(key) { return values.get(key); },
    setItem(key, value) { values.set(key, value); },
  };
  runInNewContext(script, { document, sessionStorage });
  return { listeners, form, entry, siteContent, values, stars };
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
  assert.match(html, /<form id="entry-form"/);
  assert.match(html, /<div class="entry-panel">\s*<h1>Zest Hub<\/h1>/);
  assert.match(html, /<div class="entry-button-panel">\s*<button type="submit">Log in<\/button>/);
  assert.match(html, /<div id="site-content" hidden>/);
  assert.match(html, /<input type="password" id="Password"/);
  for (const id of ["Username", "Password", "Invite"]) {
    assert.match(html, new RegExp(`id="${id}"[^>]*required`));
  }
});

test("submitting the entry form reveals the site for this tab", () => {
  const page = loadEntry();
  let prevented = false;
  page.listeners.get("submit")({ preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(page.entry.hidden, true);
  assert.equal(page.siteContent.hidden, false);
  assert.equal(page.form.resetCalled, true);
  assert.equal(page.values.get("zest:entry-complete"), "1");
});

test("returning in the same tab skips the entry screen", () => {
  const page = loadEntry(true);
  assert.equal(page.entry.hidden, true);
  assert.equal(page.siteContent.hidden, false);
});
