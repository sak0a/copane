// Page automation tools (src/extension/browser/page/) against a running dev host:
//
//   node scripts/dev-host.mjs --name browser-page
//   node test/e2e/browser-page.e2e.mjs --name browser-page [--only <text>]
//
// Serves the fixture pages in test/fixtures/pages/ from two local servers on free ports (127.0.0.1 and
// localhost, i.e. two origins, for cross-origin iframes). Every case opens its own background tab.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startFixtureServer } from '../fixtures/pages/server.mjs';
import { agent, assert, hostDir, run, sleep, test } from './harness.mjs';

const site = await startFixtureServer();
const other = await startFixtureServer({ host: 'localhost' });
const url = path => `${site.url}${path}`;

const a = await agent({ session: 'browser-page-a' });
const opened = [];

/** Opens a background tab on a fixture path; returns its id. */
async function open(path) {
  const text = await a.ok('browser_open', { url: path.startsWith('http') || path.startsWith('about:') ? path : url(path), background: true });
  const id = /Opened (tab-\d+)/.exec(text)?.[1];
  assert.ok(id, `no tab id in: ${text}`);
  opened.push(id);
  return id;
}

/** The ref of the first snapshot line matching `pattern` (a regex source matched before "[ref="). */
function refOf(snapshot, pattern) {
  const m = new RegExp(`${pattern}[^\\n]*?\\[ref=(e\\d+)\\]`).exec(snapshot);
  assert.ok(m, `no line matching /${pattern}/ in snapshot:\n${snapshot}`);
  return m[1];
}

async function fails(tool, args, pattern) {
  const r = await a.call(tool, args);
  assert.ok(r.isError, `${tool} should have failed but returned: ${r.text}`);
  if (pattern) assert.match(r.text, pattern);
  return r.text;
}

const evaluate = async (fn, tab) => a.ok('browser_evaluate', { function: fn, ...(tab ? { tab } : {}) });

// ---------------------------------------------------------------- navigation

test('navigate: loads the page and reports URL, title and status', async () => {
  const tab = await open('about:blank');
  const text = await a.ok('browser_navigate', { url: url('/form.html') });
  assert.match(text, new RegExp(`Navigated ${tab} to http://127\\.0\\.0\\.1:\\d+/form\\.html — "Form fixture" \\(HTTP 200, loaded in`));
  // Scheme-less URLs, redirects, error statuses.
  assert.match(await a.ok('browser_navigate', { url: url('/redirect?to=/spa.html').replace('http://', '') }), /to http:\/\/127\.0\.0\.1:\d+\/spa\.html — "SPA fixture" \(HTTP 200/);
  assert.match(await a.ok('browser_navigate', { url: url('/status/404') }), /HTTP 404 \(error page\)/);
});

test('open: returns once the page has loaded, so the first snapshot is never empty', async () => {
  const text = await a.ok('browser_open', { url: url('/slow.html?ms=1500'), background: true });
  opened.push(/Opened (tab-\d+)/.exec(text)[1]);
  assert.match(text, /^Opened tab-\d+: http:\/\/127\.0\.0\.1:\d+\/slow\.html\?ms=1500 — "Slow page fixture" \(HTTP 200, loaded in [\d.]+ s\)\.\nIt is now your current tab\.$/);
  assert.match(await a.ok('browser_snapshot'), /heading "Slow page" \[level=1\]/);
  // A page that never finishes loading: back within the bound, usable.
  const hanging = await a.ok('browser_open', { url: url('/slow.html?ms=hang'), background: true });
  opened.push(/Opened (tab-\d+)/.exec(hanging)[1]);
  assert.match(hanging, /"Slow page fixture" \(HTTP 200, the document is ready but still loading resources; it is usable\)/);
  assert.match(await a.ok('browser_snapshot'), /heading "Slow page"/);
});

test('open: a site that is slow to answer leaves the tab usable, and its page is read once it arrives', async () => {
  const tab = await open('/slow?ms=14000');
  // Called before the site has answered: used to fail with "no main frame yet", then and ever after.
  assert.match(await a.ok('browser_evaluate', { function: '() => location.href', tab }), /about:blank|\/slow/);
  await sleep(8000);
  assert.match(await a.ok('browser_snapshot', { tab }), /\/slow\?ms=14000/);
  assert.match(await a.ok('browser_evaluate', { function: '() => document.body.innerText', tab }), /14000/);
});

test('a page in a driven tab can install a service worker', async () => {
  await open('/form.html');
  const state = await evaluate(`async () => {
    const r = await navigator.serviceWorker.register('/sw.js');
    for (let i = 0; i < 50 && r.active?.state !== 'activated'; i++) await new Promise(f => setTimeout(f, 100));
    const state = r.active?.state ?? 'never started';
    await r.unregister();
    return state;
  }`);
  assert.match(state, /activated/);
});

test('navigate: what the page being left logs and requests is not reported for the new page', async () => {
  await open('/leave.html');
  const nav = await a.ok('browser_navigate', { url: url('/slow?ms=800') });
  assert.match(nav, /Navigated tab-\d+ to http:\/\/127\.0\.0\.1:\d+\/slow\?ms=800/);
  assert.doesNotMatch(nav, /page being left|503/);
  // It is still in the console log, for debugging, logged before the new page loaded.
  assert.match(await a.ok('browser_console_messages', { level: 'error' }), /error from the page being left[^]*--- page loaded: http:\/\/127\.0\.0\.1:\d+\/slow\?ms=800 ---$/);
  await a.ok('browser_navigate', { url: url('/leave.html') });
  const click = await a.ok('browser_click', { selector: '#next' });
  assert.match(click, /Navigated to http:\/\/127\.0\.0\.1:\d+\/slow\?ms=800/);
  assert.doesNotMatch(click, /page being left|503/);
});

test('navigate: unreachable server fails with a hint', async () => {
  await open('about:blank');
  const port = (await startFixtureServer().then(async s => (await s.close(), s.port)));
  await fails('browser_navigate', { url: `http://127.0.0.1:${port}/` }, /Could not load .*ERR_CONNECTION_REFUSED.*is the server running/i);
});

test('navigate: waitUntil, slow loads and resources that never finish', async () => {
  await open('about:blank');
  let started = Date.now();
  assert.match(await a.ok('browser_navigate', { url: url('/slow.html?ms=2500'), waitUntil: 'domcontentloaded' }), /"Slow page fixture"/);
  assert.ok(Date.now() - started < 2000, 'domcontentloaded should not wait for the slow image');
  assert.match(await a.ok('browser_wait_for', { loadState: 'load' }), /page reached load/);
  started = Date.now();
  assert.match(await a.ok('browser_navigate', { url: url('/slow.html?ms=hang'), timeout: 2 }), /still loading resources after .*usable/);
  assert.ok(Date.now() - started < 6000);
});

test('history: back, forward, reload, and same-document SPA routes', async () => {
  await open('/spa.html');
  await a.ok('browser_navigate', { url: url('/form.html') });
  assert.match(await a.ok('browser_navigate', { action: 'back' }), /Went back in tab-\d+: .*spa\.html — "SPA fixture"/);
  assert.match(await a.ok('browser_navigate', { action: 'forward' }), /form\.html — "Form fixture"/);
  assert.match(await a.ok('browser_navigate', { action: 'reload' }), /Reloaded tab-\d+: .*form\.html/);
  await a.ok('browser_navigate', { action: 'back' });
  assert.match(await a.ok('browser_click', { selector: 'a[data-route=items]' }), /URL changed to .*\/spa\/items \(same page, no reload\)/);
  assert.match(await a.ok('browser_navigate', { action: 'back' }), /the URL is now .*\/spa\.html \(same page, no reload\)/);
  await a.ok('browser_navigate', { action: 'forward' });
  await a.ok('browser_navigate', { action: 'forward' }).catch(() => {});
  await fails('browser_navigate', { action: 'forward' }, /no next page/);
});

// ---------------------------------------------------------------- snapshot and refs

test('snapshot: same-origin and cross-origin iframes, shadow DOM, bridge UI left out', async () => {
  await open(`/frames.html?other=${encodeURIComponent(other.url)}`);
  await a.ok('browser_wait_for', { loadState: 'load' });
  await sleep(300);
  const snap = await a.ok('browser_snapshot');
  assert.match(snap, /- Page Title: Frames fixture/);
  assert.match(snap, /- iframe "Same origin frame" \[ref=e\d+\]:\n {2}- paragraph: Inside frame\n {2}- button "Frame button"/);
  // Cross-origin frames are read in place too (browser-frames.e2e.mjs covers them in depth).
  assert.match(snap, /- iframe "Other origin frame" \[ref=e\d+\]:\n {2}- paragraph: Inside frame/);
  assert.match(snap, /button "Nested shadow button"/);
  assert.match(snap, /button "Closed shadow button"/);
  // Acting inside a same-origin frame and a closed shadow root by ref.
  assert.match(await a.ok('browser_click', { ref: refOf(snap, 'button "Frame button"') }), /It is now button "Frame clicked"/);
  assert.match(await a.ok('browser_click', { ref: refOf(snap, 'button "Closed shadow button"') }), /It is now button "Closed clicked"/);
  // Selectors pierce open shadow roots.
  assert.match(await a.ok('browser_click', { selector: '#shadow-btn' }), /Clicked button "Shadow button"/);

  await a.ok('browser_navigate', { url: url('/actionability.html?overlay=0') });
  const plain = await a.ok('browser_snapshot');
  assert.doesNotMatch(plain, /AGENT INDICATOR|Indicator button/);
});

test('snapshot: large pages are cut with a summary, and ref/selector narrow it', async () => {
  await open('/long.html');
  const snap = await a.ok('browser_snapshot', { maxChars: 5000 });
  assert.ok(snap.length < 5600, `snapshot too long: ${snap.length}`);
  assert.match(snap, /\[Snapshot cut: showing characters 0-\d+ of \d+/);
  assert.match(snap, /contentinfo \[ref=e\d+\]/);
  const section = refOf(snap, 'region "Section 10"');
  const part = await a.ok('browser_snapshot', { ref: section });
  assert.match(part, /- Part of the page: region "Section 10" \[ref=e\d+\]/);
  assert.match(part, /heading "Section 10"/);
  assert.doesNotMatch(part, /Section 11/);
  assert.match(await a.ok('browser_snapshot', { selector: 'footer' }), /button "Bottom button"/);
  const full = await a.ok('browser_snapshot', { maxChars: 60000 });
  assert.ok(full.length <= 61000, `max snapshot too long: ${full.length}`);
  // Reading on from where the cut was.
  const offset = Number(/with offset (\d+)/.exec(snap)?.[1]);
  const next = await a.ok('browser_snapshot', { maxChars: 5000, offset });
  assert.match(next, /\[Snapshot cut: showing characters \d+-\d+ of \d+/);
  const lastShown = snap.slice(0, snap.indexOf('[Snapshot cut')).trim().split('\n').pop();
  assert.ok(!next.includes(lastShown), 'the continuation repeats the end of the first part');
});

test('snapshot: text mode, find, link targets', async () => {
  await open('/table.html');
  const text = await a.ok('browser_snapshot', { mode: 'text' });
  assert.match(text, /- Text of the main content in tab-\d+ \(menus, sidebars and controls left out/);
  assert.match(text, /^# Inventory$/m);
  assert.match(text, /^\| Widget 37 \| W-0037 \| 120\.25 € \| 56 \| Lisbon \|$/m);
  assert.doesNotMatch(text, /\[ref=|Sign up|Order/);
  const found = await a.ok('browser_snapshot', { find: 'widget 37' });
  assert.match(found, /- 1 match for "widget 37" in tab-\d+:/);
  assert.match(found, /# in main, under heading "Inventory":\n- row: link "Widget 37" \[ref=e\d+\] \| W-0037 \| 120\.25 € \| 56 \| Lisbon \| button "Order" \[ref=e\d+\]/);
  assert.match(await a.ok('browser_snapshot', { find: 'no such thing' }), /Nothing in tab-\d+ matches "no such thing"/);
  const snap = await a.ok('browser_snapshot');
  assert.match(snap, /- link "Home" \[ref=e\d+\]\n/);
  assert.match(snap, /\[Link targets are left out; pass urls: true to see them\.\]/);
  assert.match(await a.ok('browser_snapshot', { urls: true }), /link "Widget 2" \[ref=e\d+\] \[url=\/product\/2\]/);
  await fails('browser_snapshot', { mode: 'text', find: 'x' }, /either find or mode "text"/);
});

test('snapshot: reading a page again returns only what changed since this session last read it', async () => {
  const tab = await open('/form.html');
  const first = await a.ok('browser_snapshot');
  assert.match(first, /- Snapshot of tab-\d+:\n```yaml\n/);
  const unchanged = /- Snapshot of tab-\d+: unchanged since your last snapshot of it; its refs are still valid\. Pass offset: 0 to get it in full again\.$/;
  // Nothing changed (a screenshot in between does not count): one line instead of the page.
  await a.ok('browser_screenshot');
  const again = await a.ok('browser_snapshot');
  assert.match(again, unchanged);
  assert.ok(again.length < 400, `short form too long: ${again.length}`);
  // offset 0 asks for all of it, with the same refs.
  assert.equal(await a.ok('browser_snapshot', { offset: 0 }), first);
  // An action changed the page: the changed lines, although the action's result showed them already.
  const typed = await a.ok('browser_type', { ref: refOf(first, 'textbox "Name"'), text: 'Ada' });
  assert.match(typed, /Changed on the page:/);
  const changed = await a.ok('browser_snapshot');
  assert.match(changed, /- Snapshot of tab-\d+: \d+ lines? changed since your last snapshot of it \(each with the line it sits under\); everything else and its refs are as they were\. Pass offset: 0 to get it in full again\.\n```yaml\n- form \[ref=e\d+\]:\n  - textbox "Name" \[required\] \[ref=e\d+\]: Ada\n/);
  assert.match(changed, new RegExp(`button "Create account" \\[ref=${refOf(first, 'button "Create account"')}\\]`));
  assert.doesNotMatch(changed, /textbox "Email"|heading "Sign up"/);
  assert.ok(changed.length < first.length / 2, `changed form too long: ${changed.length} of ${first.length}`);
  assert.match(await a.ok('browser_snapshot'), unchanged);
  // Another session has not read the tab yet: it gets all of it.
  const b = await agent({ session: 'browser-page-snapshot-b' });
  try {
    assert.match(await b.ok('browser_snapshot', { tab }), /- Snapshot of tab-\d+:\n```yaml\n[\s\S]*textbox "Email"/);
  } finally {
    await b.close();
  }
  // Another page: all of it.
  await a.ok('browser_navigate', { url: url('/spa.html') });
  assert.match(await a.ok('browser_snapshot'), /- Snapshot of tab-\d+:\n```yaml\n[\s\S]*button "Shuffle"/);
  // A cut snapshot read again: says where it was cut, so reading on stays possible.
  await a.ok('browser_navigate', { url: url('/long.html') });
  const cut = await a.ok('browser_snapshot', { maxChars: 5000 });
  const end = /with offset (\d+)/.exec(cut)[1];
  assert.match(await a.ok('browser_snapshot', { maxChars: 5000 }), new RegExp(`unchanged since your last snapshot of it \\(it was cut at character ${end} of \\d+: pass offset ${end} to read on\\)`));
  // Another maxChars: all of it.
  assert.match(await a.ok('browser_snapshot', { maxChars: 6000 }), /\[Snapshot cut: showing characters 0-/);
});

test('refs fail clearly when the page changed underneath', async () => {
  const tab = await open('/spa.html');
  let snap = await a.ok('browser_snapshot');
  const apple = refOf(snap, 'button "Apple"');
  const rename = refOf(snap, 'button "Rename me"');
  const shuffle = refOf(snap, 'button "Shuffle"');
  await a.ok('browser_click', { ref: shuffle });
  await fails('browser_click', { ref: apple }, /Ref e\d+ \(button "Apple"\) was removed from the page.*new snapshot/);
  // Changed in place by someone else (here: through a selector, standing in for the user).
  await a.ok('browser_click', { selector: '#rename' });
  await fails('browser_click', { ref: rename }, /has changed: it was button "Rename me" in your snapshot and is now button "Renamed"/);
  // Our own action changing a ref's label keeps it usable.
  snap = await a.ok('browser_snapshot', { offset: 0 });
  const later = refOf(snap, 'button "Load later"');
  await a.ok('browser_click', { ref: later });
  await a.ok('browser_click', { ref: later });
  await fails('browser_click', { ref: 'e99999' }, /no ref "e99999" for tab-\d+/);
  await a.ok('browser_navigate', { url: url('/form.html') });
  await fails('browser_click', { ref: later }, new RegExp(`belongs to a page that is gone: ${tab} has navigated`));
});

// ---------------------------------------------------------------- acting

test('click: reports navigation, console errors, failed requests and new tabs', async () => {
  await open('/spa.html');
  assert.match(await a.ok('browser_click', { selector: '#fetch-500' }), /Request failed: GET http:\/\/127\.0\.0\.1:\d+\/status\/500 → HTTP 500 \(r\d+\)/);
  assert.match(await a.ok('browser_click', { selector: '#log-error' }), /Console: \[error\] Something broke \{code: 42, items: Array\(2\)\}/);
  assert.match(await a.ok('browser_click', { selector: '#throw' }), /Console: \[exception\] Uncaught TypeError: kaboom from click/);
  assert.match(await a.ok('browser_click', { selector: '#fetch-down' }), /Request failed: GET http:\/\/127\.0\.0\.1:9\/nothing/);
  assert.match(await a.ok('browser_click', { selector: '#popup' }), /A new tab opened: (tab-\d+)/);
  const nav = await a.ok('browser_click', { selector: "nav a[href='/form.html']" });
  assert.match(nav, /Navigated to http:\/\/127\.0\.0\.1:\d+\/form\.html — "Form fixture"\./);
  assert.doesNotMatch(nav, /still loading/);
});

test('click: double, right, modifiers and coordinates', async () => {
  await open('/spa.html');
  const status = async () => JSON.parse(await evaluate("JSON.stringify(document.getElementById('status').textContent)"));
  await a.ok('browser_click', { selector: '#dbl', doubleClick: true });
  assert.equal(await status(), 'double clicked');
  await a.ok('browser_click', { selector: '#ctx', button: 'right' });
  assert.equal(await status(), 'context menu at button 2');
  assert.match(await a.ok('browser_click', { selector: '#mods', modifiers: ['Shift', 'Alt'] }), /with Shift\+Alt/);
  assert.equal(await status(), 'mods:shiftalt');
  const box = JSON.parse(await evaluate("JSON.stringify(document.getElementById('rename').getBoundingClientRect())"));
  assert.match(await a.ok('browser_click', { x: box.x + box.width / 2, y: box.y + box.height / 2 }), /Clicked the point/);
  assert.equal(JSON.parse(await evaluate("JSON.stringify(document.getElementById('rename').textContent)")), 'Renamed');
  await fails('browser_click', { x: 10 }, /both x and y/);
  await fails('browser_click', { ref: 'e1', selector: 'a' }, /only one of/);
});

test('click: waits until the element is actionable, and says why not', async () => {
  await open('/actionability.html?overlay=2500');
  const started = Date.now();
  assert.match(await a.ok('browser_click', { selector: '#covered' }), /Clicked button "Covered button"/);
  assert.ok(Date.now() - started > 1000, 'should have waited for the overlay to go');
  assert.match(await a.ok('browser_click', { selector: '#enabled-later' }), /Clicked button "Enabled later"/);
  assert.match(await a.ok('browser_click', { selector: '#mover' }), /Clicked button "Moving button"/);
  assert.equal(JSON.parse(await evaluate("JSON.stringify(document.getElementById('out').textContent)")), 'mover clicked');
  await fails('browser_click', { selector: '#never' }, /it is disabled \(waited 5 s\)/);
  await fails('browser_click', { selector: '#hidden' }, /it is not visible/);
  await fails('browser_click', { selector: '#missing' }, /No element matches the selector "#missing"/);
  await fails('browser_click', { selector: '[[' }, /not a valid CSS selector/);
  await a.ok('browser_navigate', { url: url('/actionability.html?overlay=600000') });
  await fails('browser_click', { selector: '#covered' }, /is covered by <div id="overlay">/);
});

test('click: an element scrolled into view while VS Code\'s panel shrinks the browser view', async () => {
  // CDP's hit test disagreed with the page in this layout and reported the button as covered.
  await a.ok('debug_vscode_command', { command: 'workbench.action.focusPanel' });
  try {
    const text = await a.ok('browser_open', { url: url('/form.html') });
    opened.push(/Opened (tab-\d+)/.exec(text)[1]);
    await evaluate("document.getElementById('submit').disabled = false; document.body.style.paddingTop = '600px'");
    assert.match(await a.ok('browser_click', { selector: '#submit' }), /Clicked button "Create account"/);
  } finally {
    await a.ok('debug_vscode_command', { command: 'workbench.action.closePanel' });
  }
});

test('type, fill_form (also for selects) and press_key', async () => {
  await open('/form.html');
  const value = async sel => JSON.parse(await evaluate(`JSON.stringify(document.querySelector(${JSON.stringify(sel)}).value)`));
  const snap = await a.ok('browser_snapshot');
  await a.ok('browser_type', { ref: refOf(snap, 'textbox "Name"'), text: 'Ada' });
  assert.equal(await value('#name'), 'Ada');
  await a.ok('browser_type', { selector: '#name', text: ' Lovelace', clear: false, slowly: true });
  assert.equal(await value('#name'), 'Ada Lovelace');
  assert.match(await a.ok('browser_type', { selector: '#zip', text: '1234567' }), /now holds "12345", not exactly what was typed/);
  await fails('browser_type', { selector: '#ro', text: 'x' }, /read-only/);
  await fails('browser_type', { selector: '#terms', text: 'x' }, /not a text field.*browser_click/);
  const filled = await a.ok('browser_fill_form', {
    fields: [
      { selector: '#email', value: 'ada@example.com' },
      { selector: '#terms', value: true },
      { selector: 'input[value=pro]', value: true },
      { selector: '#country', value: 'France' },
      { selector: '#tops', value: ['Cheese', 'Olives'] },
      { selector: '#bday', value: '1990-12-10' },
      { selector: '#vol', value: '7' },
      { selector: '#notes', value: 'multi\nline' },
    ],
  });
  assert.match(filled, /Filled 8 fields/);
  assert.equal(await value('#country'), 'fr');
  assert.equal(await value('#bday'), '1990-12-10');
  assert.equal(await evaluate("document.getElementById('terms').checked"), 'true');
  await fails('browser_fill_form', { fields: [{ selector: '#email', value: 'x@y.z' }, { selector: '#terms', value: 'yes' }] }, /Field 2 failed: .*pass true or false\.\nFilled before it: textbox "Email"/);
  await fails('browser_fill_form', { fields: [{ selector: '#country', value: 'Spain' }] }, /no option "Spain". Options: Choose…/);
  await fails('browser_fill_form', { fields: [{ selector: '#country', value: 'us' }] }, /is disabled/);
  await fails('browser_type', { selector: '#country', text: 'x' }, /not a text field.*browser_fill_form/);
  assert.match(await a.ok('browser_fill_form', { fields: [{ selector: '#country', value: 'de' }] }), /combobox "Country" .*→ "Germany"/);
  // Keys: chords reach the page with the right modifiers; Tab moves focus.
  await a.ok('browser_press_key', { key: 'Control+Shift+K', selector: '#bio' });
  await a.ok('browser_press_key', { key: 'ArrowDown', count: 2 });
  assert.match(await evaluate("document.getElementById('keys').textContent"), /Ctrl\+K ArrowDown ArrowDown$/);
  assert.match(await a.ok('browser_press_key', { key: 'Tab' }), /Focus is on textbox "Readonly"/);
  await a.ok('browser_type', { selector: '#bio', text: 'select me' });
  await a.ok('browser_press_key', { key: 'ControlOrMeta+a' });
  await a.ok('browser_press_key', { key: 'Backspace' });
  assert.equal(await value('#bio'), '');
  await fails('browser_press_key', { key: 'Hyper+x' }, /not a modifier/);
  // Submitting: the form posts with fetch and shows the echoed body.
  const submitted = await a.ok('browser_type', { selector: '#name', text: 'Grace', submit: true });
  assert.match(submitted, /and pressed Enter/);
  assert.match(await a.ok('browser_wait_for', { text: 'Saved:' }), /is visible/);
  assert.match(await a.ok('browser_snapshot', { selector: '#result' }), /\\"name\\":\\"Grace\\".*\\"plan\\":\\"pro\\".*\\"notes\\":\\"multi\\\\nline\\"/);
});

test('typing into a password field is never repeated in a result', async () => {
  await open('/form.html');
  const typed = await a.ok('browser_type', { selector: '#pw', text: 'hunter2-SECRET' });
  assert.match(typed, /Typed 14 characters \(not shown: a password or code field\) into textbox "Password"/);
  const filled = await a.ok('browser_fill_form', { fields: [{ selector: '#pw', value: 'another-SECRET-9' }] });
  assert.match(filled, /→ 16 characters \(not shown/);
  await a.ok('browser_click', { selector: '#pw' });
  const focused = await a.ok('browser_type', { text: 'focused-SECRET', clear: false });
  assert.match(focused, /Typed 14 characters \(not shown/);
  for (const text of [typed, filled, focused, await a.ok('browser_snapshot')]) assert.ok(!text.includes('SECRET'), text);
  // Ordinary fields are still echoed, which is what lets an agent confirm what it typed.
  assert.match(await a.ok('browser_type', { selector: '#name', text: 'visible text' }), /Typed "visible text"/);
});

test('hover shows hover content', async () => {
  await open('/spa.html');
  assert.doesNotMatch(await a.ok('browser_snapshot'), /Helpful tooltip/);
  const hovered = await a.ok('browser_hover', { selector: '#hoverme' });
  assert.match(hovered, /Hovering over/);
  assert.match(hovered, /Changed on the page:\n(.*\n)*.*tooltip "Helpful tooltip"/);
  assert.match(await a.ok('browser_snapshot'), /tooltip "Helpful tooltip"/);
});

test('scroll: wheel, edges, inner scrollers and into view', async () => {
  await open('/long.html');
  assert.match(await a.ok('browser_scroll', { direction: 'down' }), /Scrolled down\. The page is at y=[1-9]\d* of \d+ \(\d+ px more below\)/);
  assert.match(await a.ok('browser_scroll', { to: 'bottom' }), /at the bottom/);
  assert.match(await a.ok('browser_scroll', { to: 'top' }), /The page is at y=0 of/);
  assert.match(await a.ok('browser_scroll', { selector: '#scroller', direction: 'down', amount: 300 }), /The scrollable <div id="scroller"> is at y=300 of \d+/);
  assert.match(await a.ok('browser_scroll', { selector: '#bottom' }), /Scrolled button "Bottom button" .* into view/);
  assert.ok(Number(await evaluate('scrollY')) > 1000);
  await fails('browser_scroll', {}, /Say how to scroll/);
});

test('drag: HTML5 drag and drop, and pointer dragging', async () => {
  await open('/dnd.html');
  assert.match(await a.ok('browser_drag', { fromSelector: '#card-a', toSelector: '#zone' }), /Dragged .* to region "Drop zone"/);
  assert.equal(await evaluate("document.getElementById('out').textContent"), 'Dropped card-a');
  const track = JSON.parse(await evaluate("JSON.stringify(document.getElementById('track').getBoundingClientRect())"));
  await a.ok('browser_drag', { fromSelector: '#knob', toX: track.x + 200, toY: track.y + 10 });
  assert.match(await evaluate("document.getElementById('out').textContent"), /^Slider at (6\d|7\d)$/);
});

test('upload: file input, hidden input behind a button, label, and missing files', async () => {
  await open('/upload.html');
  const dir = tmpdir();
  const f1 = join(dir, 'copane-e2e-a.txt');
  const f2 = join(dir, 'copane-e2e-b.txt');
  writeFileSync(f1, 'hello upload\n');
  writeFileSync(f2, 'second');
  assert.match(await a.ok('browser_upload_file', { selector: '#docs', paths: [f1, f2] }), /Set 2 files on .*copane-e2e-a\.txt, copane-e2e-b\.txt/);
  assert.match(await a.ok('browser_upload_file', { selector: '#pick', paths: [f1] }), /chose copane-e2e-a\.txt in the file chooser/);
  assert.match(await evaluate("document.getElementById('chosen').textContent"), /copane-e2e-a\.txt \(13 B\), copane-e2e-b\.txt \(6 B\), copane-e2e-a\.txt \(13 B\)/);
  await fails('browser_upload_file', { selector: '#pick', paths: [f1, f2] }, /accepts one file/);
  await fails('browser_upload_file', { selector: '#docs', paths: [join(dir, 'does-not-exist.txt')] }, /There is no file at/);
  assert.match(await a.ok('browser_click', { selector: 'button[type=submit]' }), /Navigated to .*\/upload — "Uploaded"/);
  assert.match(await a.ok('browser_snapshot'), /copane-e2e-a\.txt, copane-e2e-b\.txt, copane-e2e-a\.txt/);
});

// ---------------------------------------------------------------- waiting

test('wait_for: text, textGone, selector states, url, network idle, time, and timeouts', async () => {
  await open('/spa.html');
  await a.ok('browser_click', { selector: '#later' });
  assert.match(await a.ok('browser_wait_for', { text: 'loaded LATER!' }), /Done after .*"loaded LATER!" is visible/);
  await a.ok('browser_click', { selector: '#hide-banner' });
  assert.match(await a.ok('browser_wait_for', { textGone: 'Welcome banner', selector: '#banner', state: 'detached' }), /"Welcome banner" is gone, "#banner" is detached/);
  assert.match(await a.ok('browser_wait_for', { selector: '#status' }), /"#status" is visible/);
  await a.ok('browser_click', { selector: 'a[data-route=items]' });
  assert.match(await a.ok('browser_wait_for', { url: '*/spa/items' }), /URL is .*\/spa\/items/);
  await a.ok('browser_click', { selector: '#fetch-slow' });
  const started = Date.now();
  assert.match(await a.ok('browser_wait_for', { loadState: 'networkidle' }), /network ?idle|reached networkidle/);
  assert.ok(Date.now() - started < 5000);
  assert.match(await a.ok('browser_wait_for', { time: 0.3 }), /Waited 300 ms/);
  const t = await fails('browser_wait_for', { text: 'never there', timeout: 1 }, /Gave up after 1\.0 s: text "never there" did not appear\./);
  assert.match(t, /The page \(.*\) shows: Home \| Items/);
  await fails('browser_wait_for', { selector: '#status', state: 'hidden', timeout: 0.5 }, /is not hidden \(1 in the DOM, 1 visible\)/);
  await fails('browser_wait_for', {}, /at least one condition/);
});

// ---------------------------------------------------------------- screenshots

test('screenshot: viewport, element, full page, png, and the bridge UI hidden', async () => {
  await open('/actionability.html?overlay=0');
  const shot = await a.call('browser_screenshot');
  assert.ok(!shot.isError, shot.text);
  assert.equal(shot.images.length, 1);
  assert.equal(shot.images[0].mimeType, 'image/jpeg');
  assert.match(shot.text, /^Screenshot of the viewport in tab-\d+, \d+×\d+ px\. (Its pixels are CSS px: usable as x\/y for browser_click|For browser_click x\/y, divide its coordinates by [\d.]+)\.$/);
  // The page records the indicator's visibility changes: hidden for the capture, then restored.
  assert.deepEqual(JSON.parse(await evaluate('JSON.stringify(indicatorLog)')), ['hidden', 'visible']);
  const el = await a.call('browser_screenshot', { selector: '#covered', format: 'png' });
  assert.equal(el.images[0].mimeType, 'image/png');
  const [, w, h] = /(\d+)×(\d+) px/.exec(el.text).map(Number);
  const box = JSON.parse(await evaluate("JSON.stringify(document.getElementById('covered').getBoundingClientRect())"));
  assert.ok(Math.abs(w - box.width) <= 2 && Math.abs(h - box.height) <= 2, `element shot ${w}×${h}, element ${box.width}×${box.height}`);
  await a.ok('browser_navigate', { url: url('/long.html') });
  const full = await a.call('browser_screenshot', { fullPage: true });
  assert.match(full.text, /The page is \d+ px tall; only the top \d+ px were captured/);
  const [, fw, fh] = /(\d+)×(\d+) px/.exec(full.text).map(Number);
  assert.ok(Math.max(fw, fh) <= 1280 && fw * fh <= 800_000 + 2000, `full page ${fw}×${fh}`);
  assert.match(full.text, /For browser_click x\/y: x = imageX \/ 0\.\d+, y = imageY \/ 0\.\d+\. Downscaled; detail: "high" gives a sharper image/);
  assert.ok(Buffer.from(full.images[0].data, 'base64').length < 1_500_000);
  const high = await a.call('browser_screenshot', { fullPage: true, detail: 'high' });
  const [, hw, hh] = /(\d+)×(\d+) px/.exec(high.text).map(Number);
  assert.ok(Math.max(hw, hh) <= 1568 && hw * hh <= 1_150_000 + 2000 && hh > fh, `full page with detail high ${hw}×${hh}, default ${fw}×${fh}`);
  assert.doesNotMatch(high.text, /Downscaled/);
});

test('screenshot: about 0.8 MP by default, 1.15 MP with detail high, and how image pixels map to clicks', async () => {
  await open('/form.html');
  // A page area of 1440×900 CSS px, as a normal window shows: the default budget binds, then high's.
  await evaluate("() => { document.body.innerHTML = '<div id=area style=\"width:1440px;height:900px;background:linear-gradient(#fff,#ccc)\"><button id=b style=\"margin:300px 0 0 700px\">Hit</button></div>'; document.body.style.margin = '0'; scrollTo(0, 0); }");
  const shot = await a.call('browser_screenshot', { selector: '#area' });
  assert.match(shot.text, /^Screenshot of .*#area.* in tab-\d+, 1131×707 px\. For browser_click x\/y: x = imageX \/ 0\.786, y = imageY \/ 0\.786\. Downscaled; detail: "high" gives a sharper image \(~1\.4× the tokens\)\.$/);
  const high = await a.call('browser_screenshot', { selector: '#area', detail: 'high' });
  assert.match(high.text, /, 1356×848 px\. For browser_click x\/y: x = imageX \/ 0\.942, y = imageY \/ 0\.942\.$/);
  assert.equal(high.images.length, 1);
  // A viewport shot is never larger than the viewport, and says how to map its pixels.
  const vp = await a.call('browser_screenshot');
  assert.match(vp.text, /^Screenshot of the viewport in tab-\d+, \d+×\d+ px\. (Its pixels are CSS px|For browser_click x\/y, divide its coordinates by)/);
});

test('screenshot: path also saves the image in the workspace, by the file rules of the other tools', async () => {
  const dir = join(hostDir, 'ws', 'shot-e2e');
  rmSync(dir, { recursive: true, force: true });
  try {
    await open('/form.html');
    const plain = await a.call('browser_screenshot');
    assert.doesNotMatch(plain.text, /Saved to/);
    // The format follows the extension; the file holds the bytes returned, in a folder created for it.
    const shot = await a.call('browser_screenshot', { path: 'shot-e2e/sub/form.png' });
    assert.ok(!shot.isError, shot.text);
    assert.equal(shot.images[0].mimeType, 'image/png');
    const [, w, h] = /, (\d+)×(\d+) px\./.exec(shot.text).map(Number);
    const saved = /\nSaved to (\/.+[\\/]shot-e2e[\\/]sub[\\/]form\.png) \((\d+)×(\d+) px PNG, [\d.]+ k?B\)\.$/.exec(shot.text);
    assert.ok(saved, shot.text);
    assert.deepEqual([Number(saved[2]), Number(saved[3])], [w, h]);
    const bytes = readFileSync(saved[1]);
    assert.ok(bytes.equals(readFileSync(join(dir, 'sub', 'form.png'))), 'the reported path is the file in the workspace');
    assert.ok(bytes.equals(Buffer.from(shot.images[0].data, 'base64')), 'the file holds the returned image');
    assert.equal(bytes.readUInt32BE(0), 0x89504e47);
    assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [w, h]);
    // Its own file may be overwritten; a JPEG by extension; a contradicting format, another extension,
    // a file it did not write and a path outside the project are refused before anything is taken.
    assert.match(await a.ok('browser_screenshot', { path: 'shot-e2e/sub/form.png', detail: 'high' }), /Saved to .*form\.png \(\d+×\d+ px PNG/);
    const jpg = await a.call('browser_screenshot', { path: 'shot-e2e/form.jpg' });
    assert.equal(jpg.images[0].mimeType, 'image/jpeg');
    assert.deepEqual([...readFileSync(join(dir, 'form.jpg')).subarray(0, 2)], [0xff, 0xd8]);
    await fails('browser_screenshot', { path: 'shot-e2e/x.png', format: 'jpeg' }, /ends in \.png but format is jpeg; end it in \.jpg or leave format out/);
    await fails('browser_screenshot', { path: 'shot-e2e/x.gif' }, /must end in \.png, \.jpg or \.jpeg/);
    writeFileSync(join(dir, 'mine.png'), 'not ours');
    await fails('browser_screenshot', { path: 'shot-e2e/mine.png' }, /exists and was not written by browser_screenshot; pick another path \(it is never overwritten\)/);
    assert.equal(readFileSync(join(dir, 'mine.png'), 'utf8'), 'not ours');
    const outside = join(tmpdir(), `copane-shot-outside-${process.pid}.png`);
    await fails('browser_screenshot', { path: outside }, /outside your working directory and the workspace folders/);
    assert.ok(!existsSync(outside));
    // A failed screenshot writes nothing.
    await fails('browser_screenshot', { selector: '#no-such-element', path: 'shot-e2e/missing.png' });
    assert.ok(!existsSync(join(dir, 'missing.png')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- console and network

test('console: levels, filter, onlyNew, page loads, bounded output', async () => {
  await open('/spa.html');
  await a.ok('browser_click', { selector: '#log-error' });
  await a.ok('browser_click', { selector: '#warn' });
  await evaluate("console.log('plain log'); console.debug('debug detail')");
  const all = await a.ok('browser_console_messages');
  assert.match(all, /\[error\] Something broke/);
  assert.match(all, /\[warning\] careful now/);
  assert.match(all, /\[log\] plain log/);
  assert.doesNotMatch(all, /debug detail/);
  assert.match(await a.ok('browser_console_messages', { level: 'debug' }), /\[debug\] debug detail/);
  const errors = await a.ok('browser_console_messages', { level: 'error' });
  assert.match(errors, /Something broke/);
  assert.doesNotMatch(errors, /careful/);
  assert.match(await a.ok('browser_console_messages', { filter: '/care+ful/' }), /1 console message/);
  await a.ok('browser_console_messages', { onlyNew: true });
  assert.match(await a.ok('browser_console_messages', { onlyNew: true }), /No console messages .* new since your last read/);
  await a.ok('browser_navigate', { action: 'reload' });
  await evaluate("console.info('after reload')");
  assert.match(await a.ok('browser_console_messages', { onlyNew: true }), /--- page loaded: .*spa\.html ---\n.*\[info\] after reload/);
  // A flood stays within the output budget and says what was left out.
  await evaluate("for (let i = 0; i < 3000; i++) console.log('flood line ' + i + ' ' + 'x'.repeat(120))");
  const flood = await a.ok('browser_console_messages', { limit: 500 });
  assert.ok(flood.length < 25_000, `console output ${flood.length} chars`);
  assert.match(flood, /older messages not shown/);
  assert.match(flood, /flood line 2999/);
});

test('network: listing, filters, onlyNew and request details with headers and bodies', async () => {
  await open('/spa.html');
  // Recording starts when the bridge attaches to the tab (its first tool call), so load the page again.
  await a.ok('browser_navigate', { action: 'reload' });
  await a.ok('browser_click', { selector: '#fetch-ok' });
  await a.ok('browser_click', { selector: '#fetch-500' });
  await evaluate("fetch('/echo', { method: 'POST', headers: { 'content-type': 'application/json', 'x-agent': 'yes' }, body: JSON.stringify({ hello: 'world' }) }).then(r => r.text())");
  await a.ok('browser_wait_for', { loadState: 'networkidle' });
  const list = await a.ok('browser_network_requests');
  assert.match(list, /paths are relative to http:\/\/127\.0\.0\.1:\d+:\nr\d+ {2}GET 200 document {2}\/spa\.html/);
  assert.match(list, /r\d+ {2}GET 200 fetch {2}\/json/);
  assert.match(list, /r\d+ {2}GET 500 fetch/);
  const failed = await a.ok('browser_network_requests', { status: 'failed' });
  assert.match(failed, /500/);
  assert.doesNotMatch(failed, /\/json/);
  const post = await a.ok('browser_network_requests', { method: 'POST', filter: '/echo' });
  const id = /(r\d+) {2}POST 200 fetch/.exec(post)?.[1];
  assert.ok(id, post);
  const details = await a.ok('browser_network_requests', { id });
  assert.match(details, /Request headers:\n(.*\n)*? {2}x-agent: yes/i);
  assert.match(details, /Request body:\n {2}\{\n {4}"hello": "world"\n {2}\}/);
  assert.match(details, /Response body \(\d+ B\):\n {2}\{\n {4}"method": "POST"/);
  await a.ok('browser_network_requests', { onlyNew: true });
  assert.match(await a.ok('browser_network_requests', { onlyNew: true }), /No matching requests/);
  await fails('browser_network_requests', { id: 'r99999' }, /No request "r99999"/);
});

test('console and network: the current page and its redirects by default, earlier pages with allPages', async () => {
  await open('/spa.html');
  await a.ok('browser_history', { action: 'reload' });
  await a.ok('browser_click', { selector: '#fetch-ok' });
  await evaluate("console.log('first page says hi')");
  await a.ok('browser_wait_for', { loadState: 'networkidle' });
  await a.ok('browser_console_messages', { onlyNew: true });
  // A second page, reached through an HTTP redirect.
  await a.ok('browser_navigate', { url: url('/redirect?to=/form.html') });
  await evaluate("console.log('second page says hi')");
  const left = /\(loaded \d\d:\d\d:\d\d\)[^:\n]*; \d+ requests? from earlier pages left out \(allPages: true lists them\)/;
  const net = await a.ok('browser_network_requests');
  assert.match(net, /^\d+ requests? in tab-\d+ on the current page /);
  assert.match(net, left);
  assert.match(net, /GET 302 → document {2}\/redirect\?to=\/form\.html/, 'the redirect that led to the page stays visible');
  assert.match(net, /GET 200 document {2}\/form\.html/);
  assert.doesNotMatch(net, /\/json|spa\.html/);
  const allNet = await a.ok('browser_network_requests', { allPages: true });
  assert.match(allNet, /\/json/);
  assert.match(allNet, /spa\.html/);
  assert.doesNotMatch(allNet, /left out/);
  // Filters apply to the count of what was left out too.
  assert.match(await a.ok('browser_network_requests', { filter: '/json' }), /^No matching requests in tab-\d+, on the current page \(loaded [\d:]+\); 1 request from earlier pages left out \(allPages: true lists them\)\./);
  const con = await a.ok('browser_console_messages');
  assert.match(con, /second page says hi/);
  assert.doesNotMatch(con, /first page says hi/);
  assert.match(con, /on the current page \(loaded [\d:]+\) \(0 errors, 0 warnings\); \d+ messages? from earlier pages left out \(allPages: true lists them\):/);
  const allCon = await a.ok('browser_console_messages', { allPages: true });
  assert.match(allCon, /first page says hi[\s\S]*--- page loaded: .*form\.html ---[\s\S]*second page says hi/);
  // A same-document navigation (pushState) keeps the page.
  await evaluate("history.pushState({}, '', '/form.html#step2'); console.log('after pushState')");
  const pushed = await a.ok('browser_console_messages');
  assert.match(pushed, /second page says hi[\s\S]*after pushState/);
  // onlyNew is not limited to the page: what was not read yet is shown once, wherever it came from.
  await evaluate("console.log('unread when leaving')");
  await a.ok('browser_navigate', { url: url('/spa.html') });
  const unread = await a.ok('browser_console_messages', { onlyNew: true });
  assert.match(unread, /new since your last read[\s\S]*unread when leaving[\s\S]*--- page loaded: .*spa\.html ---/);
  assert.doesNotMatch(unread, /left out/);
});

test('actions report what changed on the page, within a small budget', async () => {
  await open('/form.html');
  const snap = await a.ok('browser_snapshot');
  const typed = await a.ok('browser_type', { ref: refOf(snap, 'textbox "Name"'), text: 'Ada' });
  // The submit button got enabled; the field typed into is already reported in the first line.
  assert.match(typed, /Changed on the page:\n- form \[ref=e\d+\]:\n {2}- button "Create account" \[ref=e\d+\]$/);
  const clicked = await a.ok('browser_click', { ref: refOf(snap, 'button "Create account"') });
  assert.match(clicked, /Changed on the page:\n- status "Result": "?Saved: \{/);
  assert.doesNotMatch(clicked, /Gone from the page/);
  // Nothing changed: nothing reported.
  assert.doesNotMatch(await a.ok('browser_hover', { selector: 'h1' }), /Changed on the page/);
  // A large change is cut at the budget.
  await evaluate("document.querySelector('h1').onclick = () => { for (let i = 0; i < 200; i++) { const p = document.createElement('p'); p.textContent = 'Added line ' + i; document.body.append(p); } }");
  const big = await a.ok('browser_click', { selector: 'h1' });
  assert.match(big, /- paragraph: Added line 0\n/);
  assert.match(big, /… and \d+ more changed lines \(browser_snapshot shows the whole page\)\./);
  assert.ok(big.length < 1400, `change report too long: ${big.length}`);
});

// ---------------------------------------------------------------- dialogs

test('dialogs: reported by the action, other tools fail fast, then answered', async () => {
  await open('/dialogs.html');
  assert.match(await a.ok('browser_click', { selector: '#alert' }), /It opened an alert dialog: "Hello from alert"\. The page is blocked until you answer it with browser_handle_dialog/);
  for (const [tool, args] of [['browser_snapshot', {}], ['browser_screenshot', {}], ['browser_evaluate', { function: '1' }], ['browser_click', { selector: '#confirm' }], ['browser_wait_for', { time: 1 }]]) {
    const started = Date.now();
    await fails(tool, args, /shows an alert dialog: "Hello from alert"\. The page is blocked until it is answered/);
    assert.ok(Date.now() - started < 3000, `${tool} should fail fast while a dialog is open`);
  }
  // Reading recorded logs still works.
  assert.match(await a.ok('browser_console_messages'), /a dialog is open|console message/);
  assert.match(await a.ok('browser_handle_dialog', { accept: true }), /Accepted the alert dialog "Hello from alert"/);
  assert.equal(await evaluate("document.getElementById('out').textContent"), 'alert closed');
  await a.ok('browser_click', { selector: '#confirm' });
  assert.match(await a.ok('browser_handle_dialog', { accept: false }), /Dismissed the confirm dialog "Delete everything\?"/);
  assert.equal(await evaluate("document.getElementById('out').textContent"), 'confirm: false');
  await a.ok('browser_click', { selector: '#confirm' });
  await a.ok('browser_handle_dialog', { accept: true });
  assert.equal(await evaluate("document.getElementById('out').textContent"), 'confirm: true');
  // A dialog opened by a timer, not by an action, is found by the next tool.
  await a.ok('browser_click', { selector: '#later' });
  await sleep(1500); // timers of a background tab may be throttled to once a second
  await fails('browser_snapshot', {}, /Delayed alert/);
  await a.ok('browser_handle_dialog', { accept: true });
  await fails('browser_handle_dialog', { accept: true }, /No dialog is open/);
  // Electron does not implement prompt(); it throws in the page instead of opening a dialog.
  assert.match(await a.ok('browser_click', { selector: '#prompt' }), /Uncaught Error: prompt\(\) is not supported|It opened a prompt dialog/);
  if (/prompt dialog/.test(await a.call('browser_snapshot').then(r => r.text))) await a.ok('browser_handle_dialog', { accept: true, promptText: 'Bob' });
});

test('dialogs: "leave this page?" does not block navigation', async () => {
  await open('/dialogs.html');
  await a.ok('browser_click', { selector: '#guard' });
  // Until VS Code 1.147 the browser asks "leave this page?" and the bridge confirms; since 1.148 it
  // leaves without asking. Either way the navigation happens, and a question is never refused.
  const left = await a.ok('browser_navigate', { url: url('/form.html') });
  assert.match(left, /"Form fixture"/);
  if (/leav/.test(left)) assert.match(left, /confirm(ed)? leaving/);
  await a.ok('browser_navigate', { action: 'back' });
  await a.ok('browser_click', { selector: '#guard' });
  assert.match(await a.ok('browser_navigate', { action: 'reload' }), /Reloaded/);
});

// ---------------------------------------------------------------- evaluate

test('evaluate: expressions, statements, functions, element argument, errors, big results', async () => {
  await open('/spa.html');
  assert.equal(await evaluate('1 + 1'), '2');
  assert.equal(await evaluate('document.title'), 'SPA fixture');
  assert.equal(await evaluate('const x = 5; x * 2'), '10');
  assert.equal(await evaluate("function f() { return 'declared'; }"), 'declared');
  assert.equal(await evaluate('async () => { await new Promise(r => setTimeout(r, 50)); return 7; }'), '7');
  assert.equal(await evaluate('new Promise(r => setTimeout(() => r(8), 50))'), '8', 'a promise the expression evaluates to is awaited');
  assert.match((await a.call('browser_evaluate', { function: 'Promise.reject(new Error("nope"))' })).text, /rejected.*nope/s);
  const obj = JSON.parse(await evaluate('({ a: 1, list: [1, 2], el: document.querySelector("h1"), u: undefined })'));
  assert.deepEqual(obj, { a: 1, list: [1, 2], el: '<h1 id="title"> Home', u: '(undefined)' });
  const nodes = JSON.parse(await evaluate("document.querySelectorAll('#list button')"));
  assert.deepEqual(nodes, ['<button> Apple', '<button> Banana', '<button> Cherry']);
  assert.equal(await a.ok('browser_evaluate', { function: '(el) => el.textContent.toUpperCase()', selector: '#title' }), 'HOME');
  const cyclic = await evaluate('(() => { const o = { name: "loop" }; o.self = o; return o; })()');
  assert.match(cyclic, /"self": "\(circular\)"/);
  await fails('browser_evaluate', { function: "throw new Error('nope')" }, /The script threw: Error: nope/);
  await fails('browser_evaluate', { function: 'this is not js' }, /SyntaxError/);
  const big = await evaluate("'x'.repeat(100000)");
  assert.ok(big.length < 21_000);
  assert.match(big, /cut: 100000 characters in total/);
  // Effects of the script are reported like an action's.
  assert.match(await evaluate("location.href = '/form.html'"), /Navigated to .*form\.html/);
});

// ---------------------------------------------------------------- sessions, cancellation, closing

test('sessions: a second session reads a tab the first controls, with its own refs', async () => {
  const tab = await open('/spa.html');
  const snapA = await a.ok('browser_snapshot');
  const b = await agent({ session: 'browser-page-b' });
  try {
    const snapB = await b.call('browser_snapshot', { tab });
    assert.ok(!snapB.isError, snapB.text);
    assert.match(snapB.text, /button "Shuffle"/);
    const refB = refOf(snapB.text, 'button "Shuffle"');
    const shotB = await b.call('browser_screenshot', { tab });
    assert.ok(!shotB.isError && shotB.images.length === 1, shotB.text);
    const clickB = await b.call('browser_click', { tab, ref: refB });
    assert.ok(clickB.isError, 'the second session should not control a tab the first one holds');
    assert.match(clickB.text, /controlled by|busy|another/i);
    // Refs are per session: B's ref numbers mean nothing to A unless A handed them out.
    const consoleB = await b.call('browser_console_messages', { tab });
    assert.ok(!consoleB.isError, consoleB.text);
  } finally {
    await b.close();
  }
});

test('cancellation: a cancelled wait ends and the tab stays usable', async () => {
  await open('/spa.html');
  const controller = new AbortController();
  const pending = a.mcp.callTool({ name: 'browser_wait_for', arguments: { text: 'never appears', timeout: 60 } }, undefined, { signal: controller.signal, timeout: 120_000 });
  await sleep(500);
  const started = Date.now();
  controller.abort();
  await assert.rejects(pending);
  assert.equal(await evaluate('1 + 2'), '3');
  assert.ok(Date.now() - started < 3000);
});

test('a page that navigates while a call waits on it: a clear error, and the connection stays', async () => {
  await open('/spa.html');
  // The evaluation never settles; the navigation takes its document away.
  const r = await a.call('browser_evaluate', { function: `() => new Promise(() => setTimeout(() => { location.href = ${JSON.stringify(url('/form.html'))}; }, 200))` });
  assert.ok(r.isError, r.text);
  assert.doesNotMatch(r.text, /Lost the connection/, r.text);
  assert.match(r.text, /navigated/, r.text);
  await a.ok('browser_wait_for', { url: '*/form.html', loadState: 'load' });
  assert.equal(await evaluate('() => location.pathname'), '/form.html');
});

test('the user takes the tab over while browser_wait_for waits: it stops instead of reading on', async () => {
  const tab = await open('/spa.html');
  const waiting = a.call('browser_wait_for', { text: 'never appears', timeout: 20 });
  await sleep(1000);
  const user = await agent({ session: `browser-page-user-${Date.now()}` });
  try {
    await user.ok('debug_vscode_command', { command: 'copane.browser.pauseTab', args: [tab] });
    const started = Date.now();
    const result = await waiting;
    assert.ok(result.isError, result.text);
    assert.match(result.text, new RegExp(`The user has paused agent access to ${tab}`));
    assert.doesNotMatch(result.text, /The page \(/, 'no page text after the takeover');
    assert.ok(Date.now() - started < 5000, 'stops soon after the takeover');
  } finally {
    await user.call('debug_vscode_command', { command: 'copane.browser.resumeTab', args: [tab] });
    await user.close();
  }
});

test('the page indicator is shown again after a screenshot is cancelled', async () => {
  await open('/long.html');
  const indicator = () => evaluate("() => [...document.querySelectorAll('[data-copane-ui]')].map(e => e.style.getPropertyValue('visibility') || 'shown').join(',')");
  if (!(await indicator())) return console.log('      (no page indicator on this tab; nothing to check)');
  for (const delay of [20, 80, 200, 500]) {
    const controller = new AbortController();
    const pending = a.mcp.callTool({ name: 'browser_screenshot', arguments: { fullPage: true } }, undefined, { signal: controller.signal }).catch(() => undefined);
    await sleep(delay);
    controller.abort();
    await pending;
    const deadline = Date.now() + 5000;
    let now = await indicator();
    while (now.includes('hidden') && Date.now() < deadline) {
      await sleep(150);
      now = await indicator();
    }
    assert.ok(!now.includes('hidden'), `the indicator is still hidden after a screenshot cancelled at ${delay} ms: ${now}`);
  }
});

test('tab closed in the middle of a call fails clearly instead of hanging', async () => {
  const text = await a.ok('browser_open', { url: url('/spa.html') });
  const tab = /Opened (tab-\d+)/.exec(text)[1];
  const started = Date.now();
  const pending = a.call('browser_wait_for', { text: 'never appears', timeout: 60, tab });
  await sleep(800);
  await a.ok('debug_vscode_command', { command: 'workbench.action.closeActiveEditor' });
  const r = await pending;
  assert.ok(r.isError, r.text);
  assert.match(r.text, new RegExp(`${tab} was closed|There is no tab "${tab}"`));
  assert.ok(Date.now() - started < 15_000, 'should not wait for the full timeout');
  await fails('browser_snapshot', { tab }, new RegExp(`no tab "${tab}"|${tab} was closed`, 'i'));
});

test('tools are listed with descriptions and input schemas', async () => {
  const tools = await a.tools();
  const names = tools.map(t => t.name);
  for (const name of [
    'browser_navigate', 'browser_tab', 'browser_snapshot', 'browser_screenshot', 'browser_click', 'browser_type', 'browser_fill_form',
    'browser_press_key', 'browser_hover', 'browser_scroll', 'browser_drag', 'browser_upload_file', 'browser_wait_for',
    'browser_console_messages', 'browser_network_requests', 'browser_handle_dialog', 'browser_evaluate',
  ]) {
    assert.ok(names.includes(name), `missing tool ${name}`);
    const t = tools.find(x => x.name === name);
    assert.ok(t.description.length > 60, `${name} needs a description`);
  }
  // Merged into browser_fill_form and browser_network_requests.
  assert.ok(!names.includes('browser_select_option') && !names.includes('browser_network_request'));
});

test('cleanup: close the tabs this test opened', async () => {
  await a.ok('debug_vscode_command', { command: 'workbench.action.closeAllEditors' });
  await a.close();
  await site.close();
  await other.close();
});

await run();
