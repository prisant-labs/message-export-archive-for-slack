// Checks the viewer in a real browser: it works on normal data, and nothing in an archive can run script in it.
//
//   node tests/test_viewer.mjs      (from the tool folder; needs Node 18+, Python 3 and Google Chrome; under a minute)
//
// The first part merges the Fernwood Labs captures and reads the viewer from a file:// address. The second part
// puts a script payload into one field at a time, first in captures that go through merge.py, then in the data
// write_viewer is handed, and opens each page with its content security policy removed, so that the escaping is
// tested by itself. The last part checks the policy and the merge page. All data is made up.
// What the Share window sends out is checked in the same way: on normal data in the first part, and with every
// hostile value in the other two. Nothing here reaches the clipboard or the downloads folder of this computer.
// TOOL_DIR=<folder> checks another copy of merge.py, merge_ui.py and viewer-template.html.
// The checks run in three parts side by side, each with its own browser. PART=pages, captures or data runs one.
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PYTHON, closeBrowser, runParts, startBrowser } from './browser_tools.mjs';

const PARTS = ['pages', 'captures', 'data'];
if (!process.env.PART) process.exit(await runParts(fileURLToPath(import.meta.url), PARTS, 0));
if (!PARTS.includes(process.env.PART)) throw new Error(`PART is one of ${PARTS.join(', ')}`);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const TOOL = path.resolve(process.env.TOOL_DIR || path.join(HERE, '..'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`); };
const quiet = (name, ok, what) => check(name, ok, ok ? '' : typeof what === 'string' ? what : JSON.stringify(what)); // for a check that has a lot to say, and only when it fails

const work = mkdtempSync(path.join(tmpdir(), 'viewer-'));
const profile = path.join(work, 'profile');
mkdirSync(profile);
const put = (file, data) => { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data)); };

// ---------------------------------------------------------------- building pages
// One Python process builds every page. A "merge" job runs merge.py on inboxes; a "data" job hands write_viewer
// the given data directly, for values that no capture can carry through merge.py.
const BUILD = `
import contextlib, io, json, sys
from pathlib import Path
sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
import merge
real, said = merge.viewer_data, {}
for i, job in enumerate(json.loads(Path(sys.argv[2]).read_text(encoding="utf-8"))):
    archive = Path(job["archive"])
    out = io.StringIO()
    try:
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            if "data" in job:
                archive.mkdir(parents=True, exist_ok=True)
                merge.viewer_data = lambda *a: job["data"]
                merge.write_viewer(archive, {}, [])
                if "texts" in job:  # each as merge.py writes it in a transcript
                    said[i] = [merge.md_body(x, {"users": {u: {"current": {"display_name": n}} for u, n in job["data"]["names"].items()}}) for x in job["texts"]]
            else:
                merge.viewer_data = real
                for inbox in job["inboxes"]:
                    merge.main(["--inbox", inbox, "--archive", str(archive), *job.get("more", [])])
    except BaseException as e:  # a hostile capture may stop merge.py after the viewer is written
        said[i] = repr(e)
print(json.dumps(said))
`;
const build = (jobs) => {
  put(path.join(work, 'build.py'), BUILD);
  put(path.join(work, 'jobs.json'), jobs);
  return JSON.parse(execFileSync(PYTHON, [path.join(work, 'build.py'), TOOL, path.join(work, 'jobs.json')], { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } }));
};

// ---------------------------------------------------------------- the browser
const events = new Map(); // session -> what went wrong there
const loads = new Map();
const { chrome, send } = await startBrowser(profile, ['--window-size=1500,900', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'], (msg) => {
  const log = events.get(msg.sessionId);
  if (msg.method === 'Page.loadEventFired') loads.get(msg.sessionId)?.();
  if (!log) return;
  if (msg.method === 'Runtime.exceptionThrown') { const d = msg.params.exceptionDetails; log.exceptions.push(String(d.exception?.description || d.text).split('\n')[0]); }
  if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') log.errors.push(msg.params.args.map((a) => a.value ?? a.description).join(' '));
  if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error' && !(msg.params.entry.url || '').endsWith('/favicon.ico')) log.errors.push(msg.params.entry.text); // a browser asks for an icon by itself
  if (msg.method === 'Page.javascriptDialogOpening') log.errors.push('a dialog opened');
  if (msg.method === 'Network.requestWillBeSent') log.requests.push(msg.params.request.url);
});

// What the page is watched for, added before its own script runs
const WATCH = `window.__csp = []; document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(e.violatedDirective + ' ' + e.blockedURI), true);
if (navigator.clipboard) navigator.clipboard.write = async ([item]) => { window.__copied = { html: await (await item.getType('text/html')).text(), md: await (await item.getType('text/plain')).text() }; };
window.__printed = 0; window.print = () => { window.__printed++; window.__atPrint?.(); }; /* no test reaches the real one */
`;
// Opens the Share window, sets the ticks named, presses Copy, and says what the window said and what was copied
const SHARE = `window.__share = async (ticks = {}, stay = false, from = null) => {
  const $ = (id) => document.getElementById(id);
  window.__copied = null;
  if (!$('share').open) (from ? document.querySelector('[data-share="' + CSS.escape(from) + '"]') : $('shareBtn')).click();
  for (const [id, on] of Object.entries(ticks)) if ($(id).checked !== on) $(id).click();
  if (!$('sh-copy').disabled) $('sh-copy').click();
  for (let k = 0; k < 400 && !$('sh-copy').disabled && !window.__copied; k++) await new Promise((r) => setTimeout(r, 5));
  const out = { html: '', md: '', ...window.__copied, words: $('sh-about').innerText, caution: $('sh-caution').textContent, preview: $('sh-preview').innerText,
    count: Number(($('sh-about').textContent.match(/([\\d,.]+) messages?,/) || [, '0'])[1].replace(/\\D/g, '')) };
  if (!stay) $('sh-close').click();
  return out;
};
window.__save = async (button) => { // presses a Save button and reads the file it would save; nothing reaches this computer
  const make = URL.createObjectURL, click = HTMLAnchorElement.prototype.click;
  let blob = null, name = '';
  URL.createObjectURL = (b) => { blob = b; return make.call(URL, b); };
  HTMLAnchorElement.prototype.click = function () { name = this.download; };
  try {
    document.getElementById(button)?.click();
    for (let k = 0; k < 200 && !name; k++) await new Promise((r) => setTimeout(r, 5));
  } finally { URL.createObjectURL = make; HTMLAnchorElement.prototype.click = click; }
  return { name, type: blob ? blob.type : '', text: blob ? new TextDecoder('utf-8', { ignoreBOM: true }).decode(await blob.arrayBuffer()) : '' };
};
window.__print = async () => { // presses Print, and says whether the page was handed to the printer
  const had = window.__printed;
  document.getElementById('sh-print').click();
  for (let k = 0; k < 600 && window.__printed === had; k++) await new Promise((r) => setTimeout(r, 5));
  return window.__printed > had;
};
window.__judgeFile = ({ name, text }, bad) => { // what a saved file must never hold, whatever the data is
  if (!name || !text) bad.add('nothing was saved');
  if (/\\.csv$/.test(name)) {
    const cell = /("(?:[^"]|"")*"|[^",\\r\\n]*)(,|\\r\\n)/y, body = text.slice(1);
    let k = 0, end = 0, m;
    while ((m = cell.exec(body))) { // the second column is the page's own offset from UTC
      end = cell.lastIndex;
      if (k++ !== 1 && /^"?[=+\\-@\\t\\r]/.test(m[1])) bad.add('a formula in the CSV');
      if (m[2] !== ',') k = 0;
    }
    if (end !== body.length || /[\\r\\n;]"*[=+\\-@\\t]/.test(body)) bad.add('a CSV that cannot be read, or a formula after a line break or a semicolon');
  }
  if (/\\.json$/.test(name)) {
    let data; try { data = JSON.parse(text); } catch (e) {}
    if (!data || !text.startsWith('{\\n  "format": "chat-export-selection",') || data.messages.length !== data.message_count) bad.add('the JSON is not a selection, or does not hold what it counts');
  }
  if (/\\.html$/.test(name)) { // read as a browser reads it, without running or loading anything
    const doc = new DOMParser().parseFromString(text, 'text/html');
    if (doc.querySelector('script, img, iframe, object, embed, form, base, link, [data-pwn], [src], [style]')) bad.add('the web page holds more than text and links');
    for (const el of doc.querySelectorAll('*')) for (const a of el.attributes) if (/^on/i.test(a.name) || (a.name === 'href' && !/^(https?|mailto):/i.test(a.value))) bad.add('the web page holds ' + a.name + '=' + a.value.slice(0, 40));
  }
};
window.__judgeShare = ({ html, md }, bad) => { // nothing but plain tags, and nothing in either text that opens or loads by itself
  const t = document.createElement('template'); t.innerHTML = html;
  for (const el of t.content.querySelectorAll('*')) {
    if (!/^(h2|h3|p|div|b|i|s|a|code|pre|blockquote|br)$/.test(el.localName)) bad.add('the copy holds a ' + el.localName);
    for (const a of el.attributes) if (el.localName !== 'a' || a.name !== 'href' || !/^(https?|mailto):/i.test(a.value)) bad.add('the copy holds ' + a.name + '=' + a.value.slice(0, 40));
  }
  const m = md.match(/<[a-z\\/!?].{0,30}|!\\[.{0,30}|(?<!\\\\)\\]:.{0,30}|(?<!\\\\)\\]\\((?!\\s*(https?|mailto):).{0,30}/i);
  if (m) bad.add('the Markdown holds ' + m[0]);
};`;
// Everything that would mean data got out of its place
const SCAN = `window.__scan = (bad) => {
  if (document.querySelector('[data-pwn]')) bad.add('an element came from the data');
  for (const el of document.querySelectorAll('*')) for (const a of el.attributes) if (/^on/i.test(a.name)) bad.add('an inline handler ' + a.name);
  if (document.querySelectorAll('script:not([type])').length > 1) bad.add('an extra script element');
  if (document.querySelector('iframe, object, embed, form, base')) bad.add('a frame, form or base element');
  for (const el of document.querySelectorAll('a[href], img[src]')) {
    const attr = el.getAttribute(el.tagName === 'IMG' ? 'src' : 'href'), url = new URL(attr, location.href);
    if (el.tagName === 'A' && attr.startsWith('#')) continue;
    if (/^(https?|mailto):$/.test(url.protocol) && el.tagName === 'A') { if (/^\\s*(https?|mailto):/i.test(attr)) continue; bad.add('a relative link left the archive: ' + attr.slice(0, 40)); continue; }
    if (url.protocol !== 'file:') { bad.add('a ' + url.protocol + ' link or picture'); continue; }
    let plain = attr; try { plain = decodeURIComponent(attr); } catch {}
    if (/^([a-z][a-z0-9+.-]*:|[\\\\/])/i.test(attr) || attr.split(/[\\\\/]/).includes('..') || url.host) bad.add('a path outside the archive: ' + plain.slice(0, 40));
  }
  if (window.__pwned) bad.add('script ran');
};`;

// Looks at every part of the viewer that puts data on the page
const EXERCISE = `(async () => {
  const bad = new Set(), tick = (ms = 0) => new Promise((r) => setTimeout(r, ms)), all = (q) => [...document.querySelectorAll(q)];
  const scan = () => window.__scan(bad);
  const hover = () => { // only the tooltip changes, so only it is checked each time
    for (const n of all('[data-tip]')) { n.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 50, clientY: 50 })); if (document.querySelector('#tip [data-pwn]')) bad.add('an element came from a tooltip'); }
    scan();
  };
  scan();
  const listed = all('#convList .crow').length;
  const options = all('#person option').length;
  all('.navitem[data-page=insights]').forEach((a) => a.click()); await tick();
  all('details').forEach((d) => { d.open = true; }); hover();
  all('.navitem[data-page=messages]').forEach((a) => a.click()); await tick();
  for (let i = 0; i < all('#convList .crow').length; i++) {
    all('#convList .crow')[i].click();
    document.getElementById('openAll')?.click(); scan(); hover();
    const thumb = document.querySelector('.thumb');
    if (thumb) { thumb.click(); scan(); document.getElementById('lb-close').click(); }
    const sent = await window.__share({ 'sh-files': true, 'sh-reacts': true, 'sh-notices': true, 'sh-gone': true }, true); scan();
    if (!await window.__print()) bad.add('nothing was printed'); scan(); window.dispatchEvent(new Event('afterprint'));
    for (const id of ['sh-csv', 'sh-web', 'sh-json']) window.__judgeFile(await window.__save(id), bad);
    document.getElementById('sh-close').click();
    window.__judgeShare(sent, bad); if (!sent.count || !sent.md || !sent.html) bad.add('nothing was shared');
    for (const key of all('#transcript [data-share]').map((b) => b.dataset.share).slice(0, 4)) { const one = await window.__share({ 'sh-files': true, 'sh-gone': true }, true, key); scan(); window.__judgeShare(one, bad); document.getElementById('sh-close').click(); }
    for (let k = 0; k < all('#rail [data-open]').length; k++) { all('#rail [data-open]')[k].click(); scan(); }
  }
  for (let k = 0; k < all('#threads [data-open]').length; k++) { all('#threads [data-open]')[k].click(); scan(); }
  if (window.__word) { const q = document.getElementById('q'); q.value = window.__word; q.dispatchEvent(new Event('input')); await tick(260); scan(); hover(); document.getElementById('reset').click(); }
  await tick(30); scan();
  return { bad: [...bad], listed, options, csp: window.__csp, text: document.body.textContent };
})()`;

// Now and then the browser opens a blank tab that never answers. Nothing of the viewer is in it yet, so take another.
const blankTab = async () => {
  for (let attempt = 1; ; attempt++) {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    try {
      const sid = (await send('Target.attachToTarget', { targetId, flatten: true }, undefined, 5000)).sessionId;
      await send('Runtime.enable', {}, sid, 5000);
      return { targetId, sid };
    } catch (e) {
      send('Target.closeTarget', { targetId }).catch(() => {});
      if (attempt === 3) throw e;
      console.log(`note: a blank tab did not answer, opening another (${attempt})`);
    }
  }
};
const open = async (url, zone, more = []) => {
  const { targetId, sid } = await blankTab();
  const log = { errors: [], exceptions: [], requests: [] };
  events.set(sid, log);
  for (const d of ['Log', 'Page', ...more]) await send(`${d}.enable`, {}, sid);
  if (zone) await send('Emulation.setTimezoneOverride', { timezoneId: zone }, sid);
  await send('Page.addScriptToEvaluateOnNewDocument', { source: WATCH + SHARE + SCAN }, sid);
  const loaded = new Promise((r) => loads.set(sid, r));
  await send('Page.navigate', { url }, sid);
  await Promise.race([loaded, sleep(8000)]);
  const evaluate = async (expression, ms = 8000) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sid, ms);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description?.split('\n')[0] || r.exceptionDetails.text);
    return r.result.value;
  };
  return { evaluate, log, sid, close: async () => { events.delete(sid); loads.delete(sid); await send('Target.closeTarget', { targetId }).catch(() => {}); } };
};

// ---------------------------------------------------------------- normal data
const normal = async () => {
  const inboxes = ['round1', 'round2', 'round3'].map((r) => { const to = path.join(work, r); cpSync(path.join(HERE, 'fixtures', 'captures', r), to, { recursive: true }); return to; });
  const archive = path.join(work, 'archive');
  const failed = build([{ archive, inboxes, more: ['--markdown'] }]);
  check('1. merge.py builds the viewer from the three rounds', !failed[0], failed[0]);
  const page = await open(pathToFileURL(path.join(archive, 'viewer.html')).href);
  try {
    const first = await page.evaluate(EXERCISE, 40000);
    check('2. the viewer loads and every part works with no error and nothing blocked', !page.log.errors.length && !page.log.exceptions.length && !first.csp.length && !first.bad.length,
      [...page.log.errors, ...page.log.exceptions, ...first.csp, ...first.bad].slice(0, 3).join('; '));
    check('3. the conversation list has all 17 conversations', first.listed === 17, `${first.listed}`);
    const seen = await page.evaluate(`(async () => {
      const tick = (ms) => new Promise((r) => setTimeout(r, ms));
      const pick = (name) => [...document.querySelectorAll('#convList .crow')].find((b) => b.querySelector('b').textContent === name).click();
      pick('eng-backend');
      const messages = document.querySelectorAll('#transcript .msg').length;
      const bar = document.querySelector('[data-thread]'), box = document.querySelector('[data-for="' + bar.dataset.thread + '"]');
      if (box.hidden) bar.click();
      const thread = !box.hidden && box.querySelectorAll('.msg').length;
      const img = document.querySelector('.thumb img'); img.scrollIntoView();
      for (let k = 0; k < 40 && !img.naturalWidth; k++) await tick(50);
      document.querySelector('.thumb').click();
      const big = document.getElementById('lb-img');
      for (let k = 0; k < 40 && !big.naturalWidth; k++) await tick(50);
      const picture = [img.naturalWidth, big.naturalWidth];
      document.getElementById('lb-close').click();
      const q = document.getElementById('q'); q.value = 'load test results with 50-member'; q.dispatchEvent(new Event('input')); await tick(300);
      const found = { count: document.getElementById('count').textContent, marked: document.querySelector('#transcript mark')?.textContent || '' };
      document.getElementById('reset').click();
      pick('support');
      const long = [...document.querySelectorAll('[data-thread]')].find((b) => /230 repl/.test(b.textContent));
      long.click();
      const replies = document.querySelector('[data-for="' + long.dataset.thread + '"]');
      return { messages, thread, picture, found, long: !replies.hidden && replies.querySelectorAll('.msg').length };
    })()`, 30000);
    check('4. opening a conversation shows its messages and a thread', seen.messages > 0 && seen.thread > 0, `${seen.messages} messages, ${seen.thread} in the thread`);
    check('5. a picture from the archive loads, small and large', seen.picture.every((w) => w > 0), seen.picture.join(' and '));
    check('6. search finds a known message', /^1 of /.test(seen.found.count) && /load test results/i.test(seen.found.marked), seen.found.count);
    check('7. the 230-reply thread can be read in full', seen.long === 230, `${seen.long}`);
    check('8. still no error and nothing blocked', !page.log.errors.length && !page.log.exceptions.length && !(await page.evaluate('window.__csp.length')), page.log.errors.concat(page.log.exceptions)[0]);
    const also = await page.evaluate(`(() => {
      const open = [...document.querySelectorAll('#convList .crow')], short = [], twice = [];
      let inChannel = 0, inThread = 0;
      for (let i = 0; i < open.length; i++) {
        document.querySelectorAll('#convList .crow')[i].click(); document.getElementById('openAll')?.click();
        short.push(...[...document.querySelectorAll('.tbar b')].map((b) => b.textContent).filter((t) => t.includes(' of ')));
        for (const tag of document.querySelectorAll('#transcript .msg .tag')) if (tag.textContent === 'Also sent to the channel') tag.closest('.thread') ? inThread++ : inChannel++;
        const ids = [...document.querySelectorAll('#transcript [id]')].map((e) => e.id);
        twice.push(...ids.filter((id, k) => ids.indexOf(id) !== k));
      }
      const all = JSON.parse(document.getElementById('data').textContent).messages;
      const [, messages, replies] = [...document.querySelectorAll('#tiles b')].map((b) => Number(b.textContent.replace(/\\D/g, '')));
      return { short, inChannel, inThread, twice, messages, replies, total: all.length, broadcasts: all.filter((m) => m.s === 'thread_broadcast').length,
        answers: all.filter((m) => m.p || m.s === 'thread_broadcast').length };
    })()`, 30000);
    check('23. a reply also sent to the channel is in both places, and counted once, as a reply', also.broadcasts === 3 && also.inChannel === 3 && also.inThread === 3 && !also.short.length && !also.twice.length
      && also.replies === also.answers && also.messages + also.replies === also.total, JSON.stringify(also));
    // Every capture of the test workspace is a complete save of a conversation, from before captures said what they saved
    // One of them is an update: its bar starts where it went on from, not at the start of the chart
    const drawn = await page.evaluate(`(() => {
      const bars = [...document.querySelectorAll('#coverage svg rect[data-tip]')], later = bars.filter((b) => !b.dataset.tip.includes('Saved from the start'));
      return { bars: bars.length, runs: JSON.parse(document.getElementById('data').textContent).runs.length, later: later.map((b) => Number(b.getAttribute('x'))) };
    })()`);
    check('73. a complete save has its bar, also one made before captures said what they saved', drawn.runs === 19 && drawn.bars === 19 && drawn.later.length === 1 && drawn.later[0] > 200, JSON.stringify(drawn));
    const gaps = await page.evaluate(`(() => {
      const pick = (name) => {
        [...document.querySelectorAll('#convList .crow')].find((b) => b.querySelector('b').textContent === name)?.click();
        while (document.getElementById('more')) document.getElementById('more').click();
        document.getElementById('openAll')?.click();
      };
      const cards = [], listed = [...document.querySelectorAll('#convList .crow b')].map((b) => b.textContent);
      for (const name of ['support', 'design-crit']) { pick(name); cards.push(...[...document.querySelectorAll('#transcript .fcard')].map((c) => [c.querySelector('b').textContent, c.getAttribute('href')])); }
      pick('ext-tidewater-maps');
      const tagged = new Set(), plain = new Set();
      for (const head of document.querySelectorAll('#transcript .msg:not(.cont) .head')) ([...head.querySelectorAll('.tag')].some((t) => t.textContent === 'From another company') ? tagged : plain).add(head.querySelector('.who').textContent);
      return { cards, listed, tagged: [...tagged], plain: [...plain], runs: document.getElementById('runsTable').textContent };
    })()`, 30000);
    const nameless = gaps.cards.filter(([title]) => /^File (deleted|hidden)/.test(title));
    quiet('78. a file Slack hands over no name for says what it is, is no link, and never shows an ID', !gaps.cards.some(([title]) => /^F[0-9A-Z]{8}$/.test(title))
      && nameless.length === 2 && nameless.every(([, link]) => link === null), gaps.cards);
    quiet('79. people from another company are marked, and nobody else', gaps.tagged.length >= 2 && gaps.plain.includes('Sam') && !gaps.tagged.some((w) => gaps.plain.includes(w)), [gaps.tagged, gaps.plain]);
    quiet('80. the direct message with yourself reads as notes to yourself', gaps.listed.includes('Notes to yourself (Sam)') && !gaps.listed.includes('DM with Sam') && !gaps.runs.includes('DM with Sam'), gaps.listed);
  } finally { await page.close(); }
};

// ---------------------------------------------------------------- what the chart says is saved
// A bar stands only for a period that a save proved: \`saved\`, as merge.py works it out. Not for what was asked for.
const coverageBars = async () => {
  const day = (n) => ts(n * 86400), run = (id, channel, more) => ({ id, status: 'complete', label: `run-${id}`, finished_at: '2026-09-20T00:00:00Z', started_at: '2026-09-19T00:00:00Z',
    target: { kind: 'conversation', channel }, range: { mode: 'all' }, counts: {}, ...more });
  const data = { ...base(), runs: [
    run('update-cut-short', 'C1', { status: 'partial', partial_reason: 'stopped', range: { mode: 'since_last', since: day(0), oldest: day(0) }, saved: null }),
    run('cancelled', 'C1', { status: 'cancelled', range: { mode: 'dates', oldest: day(0), latest: day(30) }, saved: null }),
    run('one-thread', 'C1', { target: { kind: 'thread', channel: 'C1' }, msg_min_ts: T, msg_max_ts: T + 5, saved: null }),
    run('nothing-said', 'C1', { range: { mode: 'dates', oldest: day(0), latest: day(30) } }),
    run('everything', 'G1', { saved: ['0', day(30)] }),
    run('limit', 'D1', { status: 'partial', partial_reason: 'Messages per run limit (5) reached', range: { mode: 'dates', oldest: day(0), latest: day(30) }, saved: { from: day(20), to: day(30) } }),
  ] };
  build([{ archive: path.join(work, 'bars'), data }]);
  const page = await open(pathToFileURL(path.join(work, 'bars', 'viewer.html')).href, 'UTC');
  try {
    const r = await page.evaluate(`(() => {
      const bars = [...document.querySelectorAll('#coverage svg rect[data-tip]')].map((b) => ({ name: b.dataset.tip.match(/run-[a-z-]+/)[0], x: Number(b.getAttribute('x')), width: Number(b.getAttribute('width')), tip: b.dataset.tip }));
      return { bars, dots: document.querySelectorAll('#coverage svg circle[data-tip], #coverage svg g[data-tip]').length, card: document.getElementById('coverage').previousElementSibling.textContent };
    })()`);
    const [all, limit] = ['run-everything', 'run-limit'].map((n) => r.bars.find((b) => b.name === n));
    quiet('72. the chart has a bar only for what a save proved: none for one cut short, cancelled or of one thread, and every dot stays',
      r.bars.length === 2 && r.dots === 6 && all?.x === 200 && /from the start/.test(all.tip) && limit?.x > 600 && /No bar means/.test(r.card) && /bar end at the newest message/.test(r.card)
      && /a save without thread replies has its bar too/.test(r.card), r);
  } finally { await page.close(); }
};

// ---------------------------------------------------------------- hostile data
const MARK = `"'></title></style></textarea></script><img data-pwn src=x onerror="window.__pwned=1">`;
const TEXT = [MARK, 'constructor', '__proto__'];
const TYPED = MARK.replaceAll('<', '&lt;').replaceAll('>', '&gt;'); // as Slack writes it when a person types it
const MARKDOWN = '[a](javascript:window.__pwned=1) ![b](https://127.0.0.1/x.png) [c]: file:///x'; // links and a picture, once it is saved as Markdown
const TIME = [`1789000100.000100${MARK}`, MARK, '1e300', 'constructor'];
const NUM = [MARK, `7${MARK}`, 1e300, { toString: 1, valueOf: 1 }];
const LINK = [`javascript:window.__pwned=1//${MARK}`, 'JavaScript:window.__pwned=1', ' javascript:window.__pwned=1', 'data:text/html,<script>alert(1)</script>', 'file:///C:/Windows/win.ini', '//127.0.0.1/x', MARK];
const PATH = [...LINK, 'https://127.0.0.1/x', '/etc/passwd', '\\\\127.0.0.1\\x', 'C:\\Windows\\win.ini', '../../outside.png', 'a/..\\..\\outside.html', `ok/${MARK}.png`, 'ok/\ud800.png'];

const T = 1789000000;
const ts = (n) => `${T + n}.000100`;
const base = () => ({
  generated_at: '2026-01-02T03:04:05+00:00', tool_version: '1.0',
  conversations: [{ id: 'C1', label: '#alpha', type: 'channel' }, { id: 'G1', label: 'Group DM: Ada, Bea', type: 'mpim' }, { id: 'D1', label: 'DM with Bea', type: 'im' }],
  names: { U1: 'Ada Lovelace', U2: 'Bea', B1: 'Builder' },
  messages: [
    { c: 0, t: ts(0), u: 'U1', x: 'Look at <https://example.com/a|this page>, <@U2>, <#C1|alpha>, <!here>, <!date^1^{date}|May 1> :tada:', r: 2, e: 1, v: 1, d: '2026-01-03T00:00:00+00:00',
      f: [['pic.png', 'conversations/a_C1/attachments/pic.png', 10, 'image/png', 'https://example.com/p'], ['doc.pdf', 'conversations/a_C1/attachments/doc.pdf', 10, 'application/pdf', ''], ['far.bin', null, 10, '', 'https://example.com/f']],
      re: [['tada', 2], ['custom', 1]],
      a: [{ k: 'forward', by: 'Ada', at: ts(0), t: 'a title', l: 'https://example.com/t', x: 'part text', f: [['Name', 'value']], files: ['z.txt'], b: ['Go'], n: 'where', more: '... and 1 more' },
        { k: 'app', t: 'another', n: 'foot' }] },
    { c: 0, t: ts(1), p: ts(0), u: 'U2', x: 'first reply' },
    { c: 0, t: ts(2), b: ts(0), u: 'U1', x: 'second reply', s: 'thread_broadcast' },
    { c: 0, t: ts(400), u: 'U2', x: '<@U2> has joined the channel', s: 'channel_join' },
    { c: 0, t: ts(500), u: 'U2', x: 'set the channel topic: things', s: 'channel_topic' },
    { c: 0, t: ts(600), u: 'B1', x: 'built', s: 'bot_message' },
    { c: 0, t: ts(90000), p: ts(80000), u: 'U2', x: 'a reply to a message that was not saved' },
    { c: 1, t: ts(10), u: 'U1', x: 'hello group' }, { c: 1, t: ts(20), u: 'U2', x: 'hello' },
    { c: 2, t: ts(30), u: '~guest', x: 'hi there' }, { c: 2, t: ts(40), u: 'U2', x: 'hi' },
  ],
  runs: [
    { id: 'a', status: 'complete', finished_at: '2026-09-10T00:00:00Z', started_at: '2026-09-09T23:59:00Z', duration_ms: 1000, label: '#alpha', file: 'a.json', raw_path: 'raw/2026-09/a.json',
      target: { kind: 'conversation', channel: 'C1' }, range: { mode: 'since_last', since: ts(0), oldest: ts(0), latest: ts(100000) },
      counts: { messages: 5, reread_messages: 1, replies: 2, files_downloaded: 2, api_calls: 3 }, saved: [ts(0), ts(100000)], attachments_dir: 'conversations/a_C1/attachments/', markdown: 'conversations/a_C1/conversation.md', messages_json: 'conversations/a_C1/messages.json' },
    { id: 'b', status: 'partial', partial_reason: 'stopped', finished_at: '2026-09-11T00:00:00Z', started_at: '2026-09-11T00:00:00Z', target: { kind: 'thread', channel: 'C1' }, range: { mode: 'dates', oldest: ts(0), latest: ts(5) }, counts: {}, msg_min_ts: T, msg_max_ts: T + 5, saved: null },
    { id: 'c', status: 'cancelled', finished_at: '2026-09-12T00:00:00Z', started_at: '2026-09-12T00:00:00Z', target: { kind: 'conversation', channel: 'G1' }, range: { mode: 'all' }, counts: { files_downloaded: 1 }, saved: null, attachments_dir: 'conversations/g_G1/attachments/' },
  ],
});

// field name, where it is in the data, the values to try
const FIELDS = [
  ['generated_at', 'generated_at', TIME], ['tool_version', 'tool_version', TEXT],
  ['conversation id', 'conversations.0.id', TEXT], ['conversation label', 'conversations.0.label', [...TEXT, MARKDOWN]], ['conversation type', 'conversations.0.type', TEXT],
  ['a person’s name', 'names.U1', [...TEXT, MARKDOWN]],
  ['message conversation number', 'messages.0.c', [MARK, '0', 99, -1, 'constructor']], ['message time', 'messages.0.t', TIME], ['author id', 'messages.0.u', [...TEXT, `~${MARK}`, ['~']]],
  ['message text', 'messages.0.x', [MARK, TYPED, MARKDOWN, `\`${TYPED}\` \`\`\`${TYPED}\`\`\`\n&gt; ${TYPED}`, `<https://example.com|${TYPED}>`, `<javascript:window.__pwned=1|${MARK}>`, '<data:text/html,x|y>', '</relative|y>', `<https://example.com/"onmouseover="window.__pwned=1|y>`, `<@${MARK}> <#C|${MARK}> <!date^1|${MARK}> <!x|${MARK}>`, `\`${MARK}\` *${MARK}* :${MARK}:`, '<https://example.com/```|a> ```', 'hello <https://x.test/(*a*)|one> and <https://y.test/ style=position:fixed;inset:0 onmouseover=window.__pwned=1 z|two>']],
  ['reply parent', 'messages.1.p', TIME], ['reply time', 'messages.1.t', TIME], ['unsaved parent', 'messages.6.p', TIME], ['parent of a reply also sent to the channel', 'messages.2.b', TIME],
  ['reply count', 'messages.0.r', NUM], ['edited mark', 'messages.0.e', TEXT], ['other company mark', 'messages.0.o', TEXT], ['version count', 'messages.0.v', NUM], ['not seen date', 'messages.0.d', TIME],
  ['message type', 'messages.0.s', TEXT], ['system message type', 'messages.4.s', TEXT], ['system message text', 'messages.4.x', [MARK, '']],
  ['file name', 'messages.0.f.0.0', [...TEXT, MARKDOWN]], ['other file name', 'messages.0.f.1.0', TEXT], ['remote file name', 'messages.0.f.2.0', TEXT],
  ['picture path', 'messages.0.f.0.1', PATH], ['file path', 'messages.0.f.1.1', PATH], ['file size', 'messages.0.f.1.2', NUM], ['file type', 'messages.0.f.1.3', TEXT], ['file link', 'messages.0.f.2.4', LINK],
  ['reaction name', 'messages.0.re.0.0', [...TEXT, MARKDOWN, `tada::${MARK}`, 7]], ['reaction count', 'messages.0.re.0.1', NUM],
  ['file list', 'messages.0.f', [MARK, {}, [null], [MARK]]], ['reaction list', 'messages.0.re', [MARK, {}, [null], [MARK]]], ['one message', 'messages.1', [null, MARK]],
  ...['k', 'by', 't', 'x', 'n', 'more'].map((k) => [`part ${k}`, `messages.0.a.0.${k}`, [...TEXT, TYPED, MARKDOWN, `<javascript:window.__pwned=1|${TYPED}>`, `<https://example.com|${TYPED}>`]]),
  ['part time', 'messages.0.a.0.at', TIME], ['part title link', 'messages.0.a.0.l', LINK], ['title with a link', 'messages.0.a.0.t', [`${TYPED} <@U2>`]],
  ['part field name', 'messages.0.a.0.f.0.0', [...TEXT, TYPED, MARKDOWN]], ['part field value', 'messages.0.a.0.f.0.1', [...TEXT, TYPED, MARKDOWN]], ['part file name', 'messages.0.a.0.files.0', [...TEXT, TYPED, MARKDOWN]],
  ['part button', 'messages.0.a.0.b.0', [...TEXT, TYPED, MARKDOWN]], ['part field list', 'messages.0.a.0.f', [MARK, {}, [null], [MARK]]], ['part name list', 'messages.0.a.0.files', [MARK, {}, [null]]],
  ['part button list', 'messages.0.a.0.b', [MARK, {}, [null]]], ['part list', 'messages.0.a', [MARK, {}, [null], [MARK]]], ['one part', 'messages.0.a.0', [MARK, { f: MARK, files: MARK, b: MARK }]],
  ['run id', 'runs.0.id', TEXT], ['run status', 'runs.1.status', TEXT], ['partial reason', 'runs.1.partial_reason', TEXT], ['run start', 'runs.0.started_at', TIME], ['run end', 'runs.0.finished_at', TIME],
  ['run duration', 'runs.0.duration_ms', NUM], ['run kind', 'runs.0.target.kind', TEXT], ['run channel', 'runs.0.target.channel', TEXT], ['run range mode', 'runs.0.range.mode', TEXT],
  ['range start', 'runs.0.range.since', TIME], ['range oldest', 'runs.1.range.oldest', TIME], ['range latest', 'runs.1.range.latest', TIME],
  ...['messages', 'reread_messages', 'replies', 'files_downloaded', 'api_calls'].map((k) => [`run count of ${k}`, `runs.0.counts.${k}`, NUM]),
  ['run label', 'runs.0.label', TEXT], ['run file', 'runs.0.file', TEXT], ['first message time of a run', 'runs.1.msg_min_ts', TIME], ['last message time of a run', 'runs.1.msg_max_ts', TIME],
  ['capture link', 'runs.0.raw_path', PATH], ['attachments link', 'runs.0.attachments_dir', PATH], ['transcript link', 'runs.0.markdown', PATH], ['messages link', 'runs.0.messages_json', PATH],
  ['saved period', 'runs.0.saved', [MARK, {}, [MARK, MARK], { from: MARK, to: MARK }, ['0', '1e300'], [ts(9), ts(1)]]], ['saved from', 'runs.0.saved.0', [...TIME, '0']], ['saved to', 'runs.0.saved.1', TIME],
  ['run list', 'runs', [MARK, {}, [null], [MARK]]], ['one run', 'runs.0', [MARK, { target: MARK, counts: MARK, range: MARK }]], ['name list', 'names', [null, MARK]],
];
const set = (data, where, value) => {
  const keys = where.split('.'), last = keys.pop();
  keys.reduce((o, k) => o[k], data)[last] = value;
  return data;
};

// A capture as the extension writes it, with one value changed
const capture = (change) => {
  const c = {
    format: 'chat-export-capture', format_version: 1,
    capture: { id: 'cap-1', status: 'complete', partial_reason: null, started_at: '2026-09-10T00:00:00.000Z', finished_at: '2026-09-10T00:01:00.000Z', duration_ms: 1000, target: { kind: 'conversation', channel: 'C1', thread_ts: null }, range: { mode: 'all' }, counts: { messages: 2, replies: 0, files_downloaded: 0, api_calls: 1 } },
    conversation: { id: 'C1', name: 'alpha' },
    directory: { users: { U1: { display_name: 'Ada' } }, bots: {}, conversations: { C1: { label: '#alpha', type: 'channel' }, D1: { label: 'DM with Bea', type: 'im' } } },
    messages: [
      { type: 'message', ts: ts(0), user: 'U1', text: 'see the file', reactions: [{ name: 'tada', count: 1 }], files: [{ id: 'F1', name: 'far.bin', size: 1, mimetype: '', permalink: 'https://example.com/f' }] },
      { type: 'message', ts: ts(1), user: 'U1', text: 'another' },
    ],
    threads: {}, files: [],
  };
  change(c, c.messages[0], c.messages[0].files[0]);
  return c;
};
const OTHER_CAPTURE = { format: 'chat-export-capture', format_version: 1, capture: { id: 'cap-2', status: 'complete', started_at: '2026-09-10T00:00:00.000Z', finished_at: '2026-09-10T00:00:30.000Z', target: { kind: 'conversation', channel: 'D1' } },
  conversation: {}, directory: { conversations: { D1: { label: 'DM with Bea', type: 'im' } } }, messages: [{ type: 'message', ts: ts(5), user: 'U2', text: 'hello' }], threads: {}, files: [] };
const CAPTURE_CASES = [
  ['reaction count', (c, m) => { m.reactions[0].count = MARK; }], ['reaction name', (c, m) => { m.reactions[0].name = MARK; }],
  ['file link', (c, m, f) => { f.permalink = 'javascript:window.__pwned=1'; }], ['file link with markup', (c, m, f) => { f.permalink = `data:text/html,${MARK}`; }],
  ['file name', (c, m, f) => { f.name = MARK; }], ['file size', (c, m, f) => { f.size = MARK; }], ['file type', (c, m, f) => { f.mimetype = MARK; }],
  ['message text', (c, m) => { m.text = MARK; }], ['link in the text', (c, m) => { m.text = '<javascript:window.__pwned=1|click>'; }],
  ['message type', (c, m) => { m.subtype = MARK; }], ['author id', (c, m) => { m.user = MARK; }], ['user name', (c, m) => { delete m.user; m.username = MARK; }], ['bot id', (c, m) => { delete m.user; m.bot_id = MARK; }],
  ['reply count', (c, m) => { m.reply_count = MARK; }], ['numbers that are not numbers', (c, m, f) => { m.reactions[0].count = '__NaN__'; f.size = '__NaN__'; }], ['thread time', (c) => { c.threads = { [ts(0)]: [{ type: 'message', ts: `${ts(2)}${MARK}`, thread_ts: ts(0), user: 'U1', text: 'reply' }] }; }],
  ['display name', (c) => { c.directory.users.U1.display_name = MARK; }], ['conversation label', (c) => { c.directory.conversations.C1.label = MARK; }], ['conversation type', (c) => { c.directory.conversations.C1.type = MARK; }],
  ['capture status', (c) => { c.capture.status = MARK; }], ['partial reason', (c) => { c.capture.status = 'partial'; c.capture.partial_reason = MARK; }], ['range mode', (c) => { c.capture.range.mode = MARK; }],
  ['attachment', (c, m) => { m.attachments = [{ title: MARK, title_link: 'javascript:window.__pwned=1', text: MARK, pretext: MARK, footer: MARK, author_name: MARK, image_url: MARK, fields: [{ title: MARK, value: MARK }], files: [{ name: MARK }], actions: [{ type: MARK, text: MARK }] }]; }],
  ['forwarded message', (c, m) => { m.attachments = [{ is_share: true, author_id: MARK, channel_name: MARK, ts: MARK, text: `<javascript:window.__pwned=1|${MARK}>` }]; }],
  ['app layout', (c, m) => { m.blocks = [{ type: 'header', text: { type: 'plain_text', text: MARK } }, { type: 'section', text: { type: 'mrkdwn', text: MARK }, fields: [{ type: 'mrkdwn', text: MARK }] }, { type: 'image', image_url: MARK, alt_text: MARK }, { type: 'actions', elements: [{ type: 'button', text: { type: 'plain_text', text: MARK } }] }]; }],
  ['target kind', (c) => { c.capture.target.kind = MARK; }], ['run duration', (c) => { c.capture.duration_ms = MARK; }], ['run count', (c) => { c.capture.counts.api_calls = MARK; }],
];
const NAMES = [['<!--<script>', 'comment then script'], ['</script><img data-pwn src=x onerror=window.__pwned=1>', 'closing script tag'], ['Ada\u2028Lovelace\u2029', 'line and paragraph separators']];
for (const [name, what] of NAMES) CAPTURE_CASES.push([`name with a ${what}`, (c, m) => { c.directory.users.U1.display_name = name; c.directory.conversations.C1.label = `#${name}`; m.text = name; }, name]);

const stripPolicy = (file) => { const to = file.replace(/\.html$/, '-open.html'); writeFileSync(to, readFileSync(file, 'utf8').replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, '')); return to; };

// A few tabs at a time, in the one browser
const few = async (items, work) => { let next = 0; await Promise.all(Array.from({ length: 6 }, async () => { while (next < items.length) { const i = next++; await work(items[i], i); } })); };

// Opens one hostile page and says what is wrong with it
const judge = async (file, conversations, word) => {
  let page;
  try {
    page = await open(pathToFileURL(stripPolicy(file)).href);
    if (word) await page.evaluate(`window.__word = ${JSON.stringify(word)}; true`);
    const r = await page.evaluate(EXERCISE, 20000);
    const wrong = [...r.bad, ...page.log.exceptions.map((e) => `error: ${e.slice(0, 90)}`)];
    if (r.listed !== conversations) wrong.push(`${r.listed} of ${conversations} conversations listed`);
    return { wrong, text: r.text };
  } catch (e) {
    return { wrong: [e.message.slice(0, 120)], text: '' };
  } finally { await page?.close(); }
};

const hostileCaptures = async () => {
  const jobs = CAPTURE_CASES.map(([, change], i) => {
    const inbox = path.join(work, 'cap', `${i}`, 'in');
    put(path.join(inbox, 'chatexport_a_C1.json'), JSON.stringify(capture(change)).replaceAll('"__NaN__"', 'NaN'));
    put(path.join(inbox, 'chatexport_b_D1.json'), OTHER_CAPTURE);
    return { archive: path.join(work, 'cap', `${i}`, 'archive'), inboxes: [inbox] };
  });
  build(jobs);
  const said = [];
  await few(CAPTURE_CASES, async ([, , literal], i) => {
    // a message without a usable time cannot be kept, so merge.py leaves that capture out
    const { wrong, text } = await judge(path.join(jobs[i].archive, 'viewer.html'), CAPTURE_CASES[i][0] === 'thread time' ? 1 : 2, literal ? 'ada' : '');
    if (literal && !text.includes(literal)) wrong.push('the name is not shown as written');
    said[i] = wrong;
  });
  CAPTURE_CASES.forEach(([name], i) => check(`9. capture: ${name}`, !said[i].length, [...new Set(said[i])].slice(0, 3).join('; ')));
};

const hostileData = async () => {
  const cases = FIELDS.flatMap(([name, where, values]) => values.map((value) => ({ name, where, value })));
  const jobs = [{ archive: path.join(work, 'data', 'plain'), data: base() },
    ...cases.map((c, i) => ({ archive: path.join(work, 'data', `${i}`), data: set(base(), c.where, c.value) }))];
  build(jobs);
  const plain = await judge(path.join(jobs[0].archive, 'viewer.html'), 3, 'page');
  check('10. the made-up archive with nothing hostile in it passes the same checks', !plain.wrong.length, plain.wrong.slice(0, 3).join('; '));
  const wrong = new Map(FIELDS.map(([name]) => [name, new Set()]));
  await few(cases, async (c, i) => {
    const r = await judge(path.join(jobs[i + 1].archive, 'viewer.html'), 3, c.where === 'messages.0.x' || /^messages\.0\.(f\.\d\.0$|a\.)/.test(c.where) ? 'a' : '');
    for (const w of r.wrong) wrong.get(c.name).add(w);
  });
  for (const [name, , values] of FIELDS) check(`11. field: ${name}, ${values.length} values`, !wrong.get(name).size, [...wrong.get(name)].slice(0, 3).join('; '));
};

// ---------------------------------------------------------------- days without a midnight
const at = (iso, x = 'm', more = {}) => ({ c: 0, t: `${Date.parse(iso) / 1000}.000100`, u: 'U1', x, ...more });
const only = (messages) => ({ ...base(), conversations: base().conversations.slice(0, 1), messages, runs: base().runs.slice(0, 1) });
// Each zone moves its clock at midnight on the middle day, so that day starts at 01:00. The last one is by month.
const CHANGES = [['America/Santiago', '2025-08-20', '2025-09-07', '2025-09-20'], ['Asia/Beirut', '2025-03-10', '2025-03-30', '2025-04-09'],
  ['America/Havana', '2025-03-01', '2025-03-09', '2025-04-09'], ['Africa/Cairo', '2025-04-10', '2025-04-25', '2025-05-09'], ['America/Asuncion', '2015-08-12', '2017-10-01', '2017-12-05']];
const clockChanges = async () => {
  const jobs = CHANGES.map(([zone, ...days]) => ({ archive: path.join(work, 'zones', zone), data: only(days.map((d) => at(`${d}T15:00:00Z`))) }));
  jobs.push({ archive: path.join(work, 'zones', 'back'), data: only([at('2025-10-25T20:30:00Z'), at('2025-10-25T21:30:00Z'), at('2025-10-25T22:30:00Z')]) });
  build(jobs);
  const see = async (job, zone, expression) => {
    const page = await open(pathToFileURL(path.join(job.archive, 'viewer.html')).href, zone);
    try { return { said: page.log.exceptions[0] || '', ...(await page.evaluate(expression)) }; } catch (e) { return { said: e.message }; } finally { await page.close(); }
  };
  for (const [i, [zone, , day]] of CHANGES.entries()) {
    const r = await see(jobs[i], zone, `(() => {
      const rows = () => [...document.querySelectorAll('#actTable tr')].slice(1).map((r) => [r.cells[0].textContent, Number(r.cells[r.cells.length - 1].textContent)]);
      const all = rows(), starts = all.map(([d]) => d);
      const out = { total: all.reduce((a, [, n]) => a + n, 0), days: document.querySelectorAll('#transcript .day').length, twice: starts.length - new Set(starts).size,
        mondays: starts.every((d) => !/^\\d/.test(d) || new Date(d + 'T12:00:00').getDay() === 1) };
      const bars = [...document.querySelectorAll('#activity .hit')];
      bars[all.findIndex(([, n], k) => n && k > 0 && k < all.length - 1)].dispatchEvent(new MouseEvent('click'));
      return { ...out, one: document.getElementById('count').textContent };
    })()`);
    check(`16. ${zone}: the clock changed at midnight on ${day}, and every message is shown and counted`, !r.said && r.total === 3 && r.days === 3 && !r.twice && r.mondays && /^1 of 3 /.test(r.one), r.said || JSON.stringify(r));
  }
  const back = await see(jobs.at(-1), 'Asia/Beirut', `(() => { const to = document.getElementById('to'); to.value = '2025-10-25'; to.dispatchEvent(new Event('change')); return { count: document.getElementById('count').textContent }; })()`);
  check('17. a day whose last hour comes twice is shown to its end', /^2 of 3 /.test(back.count), back.said || back.count);
};

// ---------------------------------------------------------------- long runs of one character
const LONG = ['<', ' ', '<a', '<@U1|', '<a|', '<#C1|', '&lt;'];
const longText = async () => {
  const data = { ...base(), runs: [], conversations: LONG.map((_, i) => ({ id: `C${i}`, label: `#c${i}`, type: 'channel' })), messages: [] };
  LONG.forEach((bit, c) => data.messages.push({ ...at('2026-09-10T00:00:00Z', `a${bit.repeat(200000 / bit.length)}b`), c }, { ...at('2026-09-10T00:01:00Z', 'reply'), p: at('2026-09-10T00:00:00Z').t, c }));
  // and a person with a very long name, named over and over in one message
  const many = LONG.length;
  data.names = { ...data.names, U2: 'n'.repeat(100000) };
  data.conversations.push({ id: `C${many}`, label: '#names', type: 'channel' });
  data.messages.push({ ...at('2026-09-10T00:00:00Z', '<@U2> '.repeat(10000)), c: many });
  build([{ archive: path.join(work, 'long'), data }]);
  let page, slow;
  try {
    page = await open(pathToFileURL(path.join(work, 'long', 'viewer.html')).href);
    const took = await page.evaluate(`[...document.querySelectorAll('#convList .crow')].map((_, i) => { const t = performance.now(); document.querySelectorAll('#convList .crow')[i].click(); return Math.round(performance.now() - t); })`, 30000);
    const found = await page.evaluate(`(async () => {
      const q = document.getElementById('q'), count = document.getElementById('count'), t = performance.now();
      q.value = 'reply'; q.dispatchEvent(new Event('input'));
      while (!count.textContent) await new Promise((r) => setTimeout(r, 10));
      return Math.round(performance.now() - t) - 200; // the box waits this long for more typing
    })()`, 30000);
    const shared = await page.evaluate(`(async () => { document.getElementById('reset').click(); const out = []; for (let i = 0; i <= ${many}; i++) { document.querySelectorAll('#convList .crow')[i].click(); const t = performance.now(), { md } = await window.__share(); out.push(md.length > 9999 ? Math.round(performance.now() - t) : Infinity); } return out; })()`, 30000);
    // The slowest takes 0.4 s on a fast computer and 2.4 s on a slow one. Text that is gone over again for each of its characters takes far longer
    slow = took.length === many + 1 && [...took, found].every((ms) => ms < 3000) && shared.length === many + 1 && shared.every((ms) => ms < 6000) ? '' : `${took.join(', ')} ms to open, ${found} ms to search, ${shared.join(', ')} ms to share`;
  } catch (e) { slow = e.message.slice(0, 100); } finally { await page?.close(); }
  check('18. messages of 200,000 characters open, are searched and are copied without a wait', !slow, slow);
};

// ---------------------------------------------------------------- saved files that are pages
const ACTIVE = ['F1_x.html', 'F2_X.HTM', 'F3_x.xhtml', 'F4_x.xml', 'F5_x.svg', 'F6_x.html.', 'F7_x.shtml', 'F8_x.mht', 'H1_x.rss'];
const savedPages = async () => {
  const to = (n) => `conversations/a_C1/attachments/${n}`, archive = path.join(work, 'active');
  const files = ACTIVE.map((n) => ['Report.pdf', to(n), 10, 'application/pdf', '']);
  files.push(['photo.png', to('F9_y.html'), 10, 'image/png', ''], ['ok.png', to('G1_ok.png'), 10, 'image/png', ''], ['ok.pdf', to('G2_ok.pdf'), 10, 'application/pdf', '']);
  build([{ archive, data: only([at('2026-09-10T00:00:00Z', 'files', { f: files })]) }]);
  put(path.join(archive, to('F5_x.svg')), '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>window.top.__pwned = 1</script><rect width="10" height="10"/></svg>');
  const page = await open(pathToFileURL(path.join(archive, 'viewer.html')).href);
  try {
    const r = await page.evaluate(`(async () => {
      const links = () => [...document.querySelectorAll('a[href]')].map((a) => decodeURIComponent(a.getAttribute('href'))).filter((h) => h.includes('/attachments/') && !h.endsWith('/'));
      const out = { links: links(), cards: [...document.querySelectorAll('#transcript .fcard')].map((c) => c.textContent), big: [] };
      for (const b of document.querySelectorAll('.thumb')) {
        b.click(); const img = document.getElementById('lb-img');
        for (let k = 0; k < 40 && !img.naturalWidth && b.dataset.img.endsWith('.svg'); k++) await new Promise((r) => setTimeout(r, 50));
        out.big.push([b.dataset.img.split('/').pop(), img.naturalWidth, document.querySelectorAll('#lb-cap a').length]); document.getElementById('lb-close').click();
      }
      return { ...out, pwned: window.__pwned || 0 };
    })()`);
    const held = [...ACTIVE.filter((n) => !/svg/.test(n)), 'F9_y.html'];
    check('19. a saved page is not linked, and its card shows the real file name and where it is', r.links.join() === to('G2_ok.pdf')
      && held.every((n) => r.cards.some((c) => c.includes(n) && /attachments folder/.test(c))), `links: ${r.links.join(', ')}; cards: ${r.cards.slice(0, 2).join(' / ')}`);
    check('20. a saved SVG is shown as a picture only, and other pictures still open', !r.pwned && JSON.stringify(r.big) === JSON.stringify([['F5_x.svg', 10, 0], ['G1_ok.png', 0, 1]]), JSON.stringify(r.big));
  } finally { await page.close(); }
};

// ---------------------------------------------------------------- Slack's &amp;, &lt; and &gt; inside <...>
const linkEntities = async () => {
  const archive = path.join(work, 'entities');
  build([{ archive, data: only([at('2026-09-10T00:00:00Z', '<https://x.test/a?b=1&amp;c=2|R&amp;D &lt;notes&gt;> <https://x.test/?d=3&amp;e=4> <mailto:r&amp;d@x.test|mail R&amp;D> <#C9|q&amp;a> <!subteam^S1|@r&amp;d> <!date^1^{date}|May &amp; June> <@U9|x> <ftp://x.test/?a&amp;b|not &amp; linked> &amp;lt;')]) }]);
  const page = await open(pathToFileURL(path.join(archive, 'viewer.html')).href);
  try {
    const r = await page.evaluate(`(() => { const body = document.querySelector('#transcript .body');
      return { links: [...body.querySelectorAll('a')].map((a) => [a.getAttribute('href'), a.textContent]), text: body.textContent }; })()`);
    const links = [['https://x.test/a?b=1&c=2', 'R&D <notes>'], ['https://x.test/?d=3&e=4', 'https://x.test/?d=3&e=4'], ['mailto:r&d@x.test', 'mail R&D']];
    check('21. links, labels and mentions that hold &, < or > read and open as written', JSON.stringify(r.links) === JSON.stringify(links)
      && r.text.endsWith(' #q&a @r&d May & June @U9 not & linked &lt;'), JSON.stringify(r));
  } finally { await page.close(); }
};

// ---------------------------------------------------------------- search finds what is on the screen
const searches = async () => {
  const archive = path.join(work, 'search'), day = (n) => `2026-09-10T0${n}:00:00Z`;
  build([{ archive, data: only([
    at(day(0), 'R&amp;D <@U2> in <#C1|ops-room> with <!subteam^S1|@crew>'),
    at(day(1), 'the plan is *very* important :tada:', { f: [['Q&A plan.pdf', 'conversations/a_C1/attachments/plan.pdf', 10, 'application/pdf', '']] }),
    at(day(2), 'base camp: <https://x.test/report?q=1&amp;z=2|here> R&amp;D'),
    at(day(3), '&lt;draft&gt; run `_init_` first'),
    at(day(4), 'hello <https://x.test/(*a*)|one> then *bold* and <https://x.test/```|two> ``` tail'),
    at(day(5), 'shipped :+1::skin-tone-2: great'),
  ]) }]);
  const page = await open(pathToFileURL(path.join(archive, 'viewer.html')).href);
  // what is typed, how many of the messages match, and what is marked
  const WANTED = [['r&d', 2, ['R&D', 'R&D']], ['@bea', 1, ['@Bea']], ['ops-room', 1, ['ops-room']], ['@crew', 1, ['@crew']],
    ['very important', 1, []], ['very', 1, ['very']], ['🎉', 1, ['🎉']], [':tada:', 1, []], ['q&a plan', 1, ['Q&A plan']], ['x.test/report?q=1&z=2', 1, []],
    ['<draft>', 1, ['<draft>']], ['_init_', 1, ['_init_']], ['amp', 1, ['amp']], ['lt', 0, []], ['U2', 0, []], ['hello', 1, ['hello']], ['tail', 1, ['tail']], ['👍 great', 1, []]];
  // the links of the last message, whose addresses hold marks of formatting: each keeps its address and nothing else
  const LINKS = [['https://x.test/(*a*)', 'href target rel'], ['https://x.test/```', 'href target rel']];
  try {
    const got = await page.evaluate(`(async () => {
      const q = document.getElementById('q'), texts = () => [...document.querySelectorAll('#transcript .body, #transcript .fcard')].map((e) => e.textContent);
      const linked = () => [...document.querySelectorAll('#transcript .body a')].filter((a) => /[(\\x60]/.test(a.getAttribute('href'))).map((a) => [a.getAttribute('href'), a.getAttributeNames().join(' ')]);
      const before = texts(), unsearched = linked(), out = [];
      for (const word of ${JSON.stringify(WANTED.map(([w]) => w))}) {
        q.value = word; q.dispatchEvent(new Event('input')); await new Promise((r) => setTimeout(r, 260));
        const n = document.getElementById('count').textContent.split(' ')[0];
        out.push([word, Number(n || -1), [...document.querySelectorAll('#transcript mark')].map((m) => m.textContent), texts().every((t) => before.includes(t)), linked()]);
      }
      return { out, unsearched };
    })()`, 30000);
    const wrong = got.out.filter(([word, n, marks, same, links], i) => n !== WANTED[i][1] || JSON.stringify(marks) !== JSON.stringify(WANTED[i][2]) || !same
      || ((word === 'hello' || word === 'tail') && JSON.stringify(links) !== JSON.stringify(LINKS)));
    check('22. search finds names, files, link addresses and text as shown, and marks it without changing it', got.out.length === WANTED.length && !wrong.length
      && JSON.stringify(got.unsearched) === JSON.stringify(LINKS), JSON.stringify([got.unsearched, ...wrong.slice(0, 4)]));
  } finally { await page.close(); }
};

// ---------------------------------------------------------------- a reply that was also sent to the channel
const broadcasts = async () => {
  const archive = path.join(work, 'broadcast'), top = '2026-09-10T00:00:00Z';
  build([{ archive, data: only([at(top, 'the question', { r: 1 }),
    at('2026-09-10T01:00:00Z', 'zebra answer', { b: at(top).t, s: 'thread_broadcast', f: [['ok.png', 'conversations/a_C1/attachments/ok.png', 10, 'image/png', '']] }),
    // one that was read again with its thread, and so lost the type that says it went to the channel
    at('2026-09-10T02:00:00Z', 'later answer', { b: at(top).t })]) }]);
  const page = await open(pathToFileURL(path.join(archive, 'viewer.html')).href);
  try {
    const r = await page.evaluate(`(async () => {
      const all = (q) => [...document.querySelectorAll(q)], texts = (q) => all(q).map((e) => e.textContent), big = () => { const c = document.getElementById('lb-cap').textContent.match(/\\d+ of \\d+/); document.getElementById('lb-close').click(); return c && c[0]; };
      all('#openAll')[0]?.click();
      const out = { bars: texts('.tbar b'), inThread: texts('.thread .msg .body'), shown: texts('#transcript .body'), pictures: [] };
      // each message's own tag, not one of a reply under it
      out.tags = all('#transcript .msg').map((e) => e.querySelector(':scope > .main > .head .tag')?.textContent || '');
      for (const i of [0, 1]) { all('.thumb')[i]?.click(); out.pictures.push(big()); }
      out.rows = texts('#threads td.num').concat(texts('#convTable td.num'));
      const q = document.getElementById('q'); q.value = 'zebra'; q.dispatchEvent(new Event('input')); await new Promise((r) => setTimeout(r, 260));
      return { ...out, count: document.getElementById('count').textContent, marks: all('#transcript mark').length };
    })()`);
    check('24. such a reply counts once in its thread, in the tables, in search and among the pictures', JSON.stringify(r.bars) === '["2 replies"]' && JSON.stringify(r.inThread) === '["zebra answer","later answer"]'
      && JSON.stringify(r.shown) === '["the question","zebra answer","later answer","zebra answer","later answer"]'
      && JSON.stringify(r.tags.map((t) => t === 'Also sent to the channel')) === '[false,true,true,true,true]' && r.pictures.every((p) => p === '1 of 1') && JSON.stringify(r.rows) === '["2","1","2"]'
      && /^1 of 3 /.test(r.count) && r.marks === 2, JSON.stringify(r));
  } finally { await page.close(); }
};

// ---------------------------------------------------------------- what app messages, previews and forwards say
const appContent = async () => {
  const inbox = path.join(work, 'apps-in'), archive = path.join(work, 'apps');
  const said = (n, more) => ({ type: 'message', ts: ts(n), user: 'U1', text: '', ...more });
  const app = (n, more) => ({ type: 'message', subtype: 'bot_message', ts: ts(n), bot_id: 'B1', username: 'Pager', text: '', ...more });
  put(path.join(inbox, 'chatexport_a_C1.json'), capture((c) => {
    c.messages = [
      app(0, { attachments: [{ fallback: 'Disk full', title: 'Disk almost full', title_link: 'https://example.com/a?b=1&c=2', text: '*walrus* at 91%\nsecond line, <@U1>', fields: [{ title: 'Severity', value: 'P1' }], footer: 'from the monitor',
        actions: [{ type: 'button', text: 'Acknowledge', url: 'https://example.com/ack' }], image_url: 'https://127.0.0.1/graph.png', color: 'a30200' }] }),
      said(1, { attachments: [{ is_share: true, author_name: 'Bea <B>', footer: 'Posted in #secret', ts: ts(-5000), text: 'the narwhal plan <https://x.test|here>', files: [{ name: 'tusk.pdf' }] }] }),
      said(2, { text: 'see <https://x.test/p>', attachments: [{ from_url: 'https://x.test/p', service_name: 'x.test', title: 'Puffin | News', title_link: 'https://x.test/p', text: 'p'.repeat(900) }] }),
      app(3, { blocks: [{ type: 'header', text: { type: 'plain_text', text: 'Review <wanted>' } }, { type: 'section', text: { type: 'mrkdwn', text: '```\nquokka = 1\n```' } },
        { type: 'context', elements: [{ type: 'mrkdwn', text: '&gt; a quoted context' }] }, { type: 'actions', elements: [{ type: 'static_select', placeholder: { type: 'plain_text', text: 'Choose one' } }] }, { type: 'call' }] }),
      app(4, {}),
      said(5, { subtype: 'pinned_item', text: '<@U1> pinned a message to this channel.', attachments: [{ author_name: 'Robin', text: 'the okapi words\non two lines' }] }),
      said(6, { subtype: 'channel_join', text: '<@U1> has joined the channel', attachments: [{ title: 'Invited by tapir' }] }),
      said(7, { user: 'U2', subtype: 'channel_join', text: '<@U2> has joined the channel' }),
    ];
    c.threads = { [ts(0)]: [app(10, { thread_ts: ts(0), attachments: [{ title: 'Disk fine again' }] })] };
  }));
  const failed = build([{ archive, inboxes: [inbox], more: ['--markdown'] }]);
  const page = await open(pathToFileURL(path.join(archive, 'viewer.html')).href);
  try {
    const r = await page.evaluate(`(async () => {
      const tick = () => new Promise((r) => setTimeout(r, 260)), q = document.getElementById('q'), text = () => document.getElementById('transcript').innerText;
      document.querySelector('.navitem[data-page=messages]').click(); await tick(); // so that the text is as it is laid out
      document.getElementById('openAll')?.click();
      const notices =[...document.querySelectorAll('#transcript .sys')].map((s) => [s.innerText, s.nextElementSibling?.className === 'sys-parts' ? s.nextElementSibling.innerText : '']);
      const shown = text(), buttons = document.querySelectorAll('#transcript .att button').length, links = [...document.querySelectorAll('#transcript .att a')].map((a) => a.getAttribute('href'));
      const sent = await window.__share(${JSON.stringify(ALL)}, true), printed = (await window.__print()) && document.getElementById('print').innerText;
      window.dispatchEvent(new Event('afterprint')); document.getElementById('sh-close').click();
      const bare = await window.__share({ 'sh-files': false }), found = [];
      for (const word of ['walrus', 'severity', 'acknowledge', 'narwhal', 'tusk.pdf', 'puffin', 'quokka', 'choose one', 'okapi', 'tapir']) {
        q.value = word; q.dispatchEvent(new Event('input')); await tick();
        found.push([word, document.getElementById('count').textContent.split(' ')[0], !!document.querySelector('#transcript mark')]);
      }
      document.getElementById('reset').click();
      return { shown, notices, buttons, links, sent, printed, bare, found, lists: document.getElementById('threads').textContent + document.getElementById('rail').textContent };
    })()`, 30000);
    const wanted = ['Disk almost full', 'walrus at 91%', 'second line, @Ada', 'Severity', 'P1', 'Acknowledge', 'not usable here', 'from the monitor', 'Forwarded message: Bea <B>, Posted in #secret', 'the narwhal plan', 'tusk.pdf',
      'Link preview: x.test', 'Puffin | News', 'Review <wanted>', 'quokka = 1', 'a quoted context', 'Choose one', 'cannot show', 'Disk fine again'];
    const missing = wanted.filter((w) => !r.shown.includes(w)), unsent = wanted.filter((w) => w !== 'not usable here' && !r.sent.preview.includes('Nothing') && !r.sent.html.replace(/<[^>]+>/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/ +/g, ' ').includes(w));
    quiet('74. app messages, link previews and forwarded messages show what they say, with nothing that can be pressed or loads a picture', !failed[0] && !missing.length && !r.buttons
      && !r.shown.includes('p'.repeat(400)) && r.shown.includes('p'.repeat(300) + '...') && r.links.includes('https://example.com/a?b=1&c=2') && !r.links.some((l) => /127\.0\.0\.1|\/ack/.test(l)) && !(await page.evaluate('window.__csp.length')),
      [failed[0], missing, r.buttons, r.links]);
    const mine = cutUp(r.sent.md), theirs = cutUp(readFileSync(path.join(archive, 'conversations', readdirSync(path.join(archive, 'conversations'))[0], 'conversation.md'), 'utf8'));
    const differ = mine.map((m, i) => (m.text.replace(/^\(app message.*\)$/, '') === theirs[i]?.text ? '' : JSON.stringify([m.text, theirs[i]?.text]))).filter(Boolean); // only the share says why a message is empty
    // the Markdown escapes what a page shows plainly, so only words without marks are looked for
    quiet('75. a share holds it too, as the transcript of merge.py does, and only the message with nothing to show says so', mine.length === 9 && theirs.length === 9 && !differ.length && !unsent.length
      && ['Disk almost full', 'Severity: P1', 'Buttons (not usable here): Acknowledge', 'Forwarded message: ', '📎 tusk.pdf', 'Disk fine again'].every((w) => r.sent.md.includes(w))
      && (r.sent.md.match(/app message: its content is not shown/g) || []).length === 1 && inHtml(r.sent.html) === 9 && ['Disk almost full', 'Forwarded message: ', 'tusk.pdf', 'Disk fine again'].every((w) => String(r.printed).includes(w))
      && !r.bare.md.includes('tusk.pdf') && !r.bare.html.includes('tusk.pdf') && /1 file name was left out/.test(r.bare.words),
      [differ.slice(0, 2), unsent, r.sent.md.slice(0, 400), r.bare.words]);
    quiet('76. search finds it and marks it, and the lists use it for a message with no text of its own', r.found.every(([, n, marked]) => n === '1' && marked) && r.lists.includes('Disk almost full'), [r.found, r.lists.slice(0, 200)]);
    const [pinned, came, plain] = r.notices;
    quiet('82. a notice from Slack stays one quiet line, with what is attached to it below', r.notices.length === 3 && /pinned a message/.test(pinned[0]) && /App content: Robin\s+the okapi words\non two lines/.test(pinned[1])
      && /joined/.test(came[0]) && /Invited by tapir/.test(came[1]) && /joined/.test(plain[0]) && plain[1] === '', r.notices);
  } finally { await page.close(); }
  const changed = path.join(work, 'versions');
  build([{ archive: changed, data: only([at('2026-09-10T00:00:00Z', '', { v: 2, a: [{ k: 'app', t: 'status' }] })]) }]);
  const other = await open(pathToFileURL(path.join(changed, 'viewer.html')).href);
  try {
    const shown = await other.evaluate(`document.getElementById('transcript').innerText`);
    const md = (await other.evaluate(`window.__share({}, true)`)).md;
    quiet('77. a message that changed without Slack marking it says how many earlier versions are kept, and a share that it changed', /2 earlier versions kept/.test(shown) && !/\(edited\)/.test(shown)
      && /\(changed\)/.test(md) && !/\(edited\)|earlier version/.test(md), [shown.slice(0, 200), md.slice(0, 300)]);
  } finally { await other.close(); }
};

// ---------------------------------------------------------------- whose time zone
const zoneNamed = async () => {
  const archive = path.join(work, 'named');
  build([{ archive, data: only([at('2026-01-10T12:00:00Z'), at('2026-07-10T12:00:00Z')]) }]);
  const page = await open(pathToFileURL(path.join(archive, 'viewer.html')).href, 'Asia/Beirut');
  const see = `(() => ({ built: document.getElementById('sub').textContent, card: document.getElementById('heat').previousElementSibling.textContent, head: document.querySelector('#convHead .csub').textContent }))()`;
  try {
    const named = await page.evaluate(see);
    check('25. the page names the time zone its times are in', Object.values(named).every((t) => t.includes('Asia/Beirut')), JSON.stringify(named));
    // a browser that cannot name the zone: the offset of the latest date shown, here in summer
    await page.evaluate(`Intl.DateTimeFormat.prototype.resolvedOptions = () => ({}); document.getElementById('reset').click(); true`);
    const bare = await page.evaluate(see);
    check('26. where the zone has no name, the offset on that date is given', [bare.card, bare.head].every((t) => t.includes('UTC+03:00')), JSON.stringify(bare));
  } finally { await page.close(); }
};

// ---------------------------------------------------------------- sharing one conversation
const ALL = { 'sh-files': true, 'sh-reacts': true, 'sh-notices': true, 'sh-gone': true }; // everything that can go out
// A transcript, or what was copied, cut into its messages: who, when, the marks, and the text without the lines for its files and reactions
const cutUp = (md) => {
  const out = [];
  let day = '', now = null;
  for (const line of md.replace(/\r\n/g, '\n').split('\n')) {
    const text = line.replace(/^> /, ''), head = text.match(/^\*\*(.+)\*\* (?:0?(\d+ \w+ \d{4}) )?(\d\d:\d\d)((?: _\([^)]+\)_)*) {2}$/), on = line.match(/^## \w+day 0?(\d+ \w+ \d{4})$/);
    if (on) { day = on[1]; now = null; } else if (head) out.push(now = { key: `${head[1]}, ${head[2] || day} ${head[3]}`, marks: head[4], reply: text !== line, lines: [] });
    else if (/^(\*\*\d\d:\d\d\*\* )?_\((the message that started|the first message|first message|the thread started).*\)_$/.test(line)) now = null;
    else now?.lines.push(text);
  }
  return out.map((m) => ({ ...m, text: m.lines.join('\n').split(/(?:^| {2}\n)(?:📎|Reactions:) /)[0].trim() }));
};
const inHtml = (html) => (html.match(/<(?:p|div)><b>[^<]*<\/b> (?:\d+ \w+ \d{4} )?\d\d:\d\d/g) || []).length;

const sharedWhole = async (archive) => {
  const page = await open(pathToFileURL(path.join(archive, 'viewer.html')).href), folder = new Map(readdirSync(path.join(archive, 'conversations')).map((d) => [d.split('_').pop(), path.join(archive, 'conversations', d)]));
  try {
    const list = await page.evaluate(`(async () => {
      const out = [], ids = JSON.parse(document.getElementById('data').textContent).conversations.map((c) => c.id);
      for (let i = 0; i < document.querySelectorAll('#convList .crow').length; i++) {
        const row = document.querySelectorAll('#convList .crow')[i]; row.click();
        out.push({ id: ids[row.dataset.c], older: !!document.getElementById('more'), usual: (await window.__share()).words, ...await window.__share(${JSON.stringify(ALL)}) });
      }
      return out;
    })()`, 60000);
    const wrong = [], drift = [];
    let compared = 0;
    for (const s of list) {
      const saved = Object.keys(JSON.parse(readFileSync(path.join(folder.get(s.id), 'messages.json'), 'utf8')).messages).length, mine = cutUp(s.md);
      if (s.count !== saved || mine.length !== saved || inHtml(s.html) !== saved) wrong.push(`${s.id}: ${saved} saved, ${s.count} in the window, ${mine.length} in the Markdown, ${inHtml(s.html)} in the formatted text`);
      const theirs = new Set(cutUp(readFileSync(path.join(folder.get(s.id), 'conversation.md'), 'utf8')).map((m) => `${m.key}\n${m.text}`));
      for (const m of mine) if (theirs.has(`${m.key}\n${m.text}`)) { compared++; theirs.delete(`${m.key}\n${m.text}`); } else drift.push(`${s.id} ${m.key}: ${m.text.slice(0, 60)}`);
      for (const t of theirs) drift.push(`${s.id}, only in the transcript: ${t.slice(0, 80)}`);
    }
    const support = list.find((s) => s.id === 'C0SUPPORT'), long = list.filter((s) => s.older).map((s) => s.id);
    check('27. a share holds every message of a conversation, long threads and all, without loading older ones', list.length === 17 && !wrong.length && long.includes('C0DEPLOYS')
      && cutUp(support?.md || '').filter((m) => m.reply).length > 230, wrong.slice(0, 3).join('; ') || `${support?.count} in #support, longer than one page: ${long.join(', ')}`);
    quiet('28. the text of each message is the same as in the transcript merge.py writes', compared === 1031 && !drift.length, `${compared} compared; ${drift.slice(0, 3).join('; ')}`);
    const join = list.find((s) => s.id === 'C0EXTMAPS'), dm = list.find((s) => s.id === 'D0MOCKIM'), group = list.find((s) => s.id === 'G0MOCKMP'), closed = list.find((s) => s.id === 'C0MOCK2');
    // What is shared says what the screen and the transcripts say
    const of = (id) => list.find((s) => s.id === id), times = (text, what) => text.split(what).length - 1;
    const ext = readFileSync(path.join(folder.get('C0EXTMAPS'), 'conversation.md'), 'utf8'), marks = times(ext, 'from another company');
    const nameless = [['C0MOCK2', 'File deleted in Slack'], ['C0SUPPORT', 'File hidden by the storage limit of the Slack plan']];
    quiet('81. a share marks people from another company, names a file Slack no longer hands over, and calls the notes to yourself that',
      marks === 10 && times(of('C0EXTMAPS').md, 'from another company') === marks && times(of('C0EXTMAPS').html, 'from another company') === marks
      && nameless.every(([id, said]) => [of(id).md, of(id).html].every((text) => text.includes(`📎 ${said}`) && !/📎 F[0-9A-Z]{8}/.test(text)))
      && of('D0SELFDM').md.startsWith('# Notes to yourself (Sam)\n') && of('D0SELFDM').html.startsWith('<h2>Notes to yourself (Sam)</h2>'),
      [marks, times(of('C0EXTMAPS').md, 'from another company'), times(of('C0EXTMAPS').html, 'from another company'), of('D0SELFDM').md.slice(0, 40)]);
    quiet('29. notices stay out unless they are wanted, and the window says how many', /^#ext-tidewater-maps, 16 messages, /.test(join?.usual) && /3 notices from Slack, such as joins and renames, were left out\./.test(join.usual) && !/left out/.test(join.words), join?.usual);
    quiet('30. a warning for private conversations, and none for a public channel', [dm, group, closed].every((s) => /^This is a private conversation\. Check that the people in it are happy/.test(s?.caution)) && support.caution === '', [dm?.caution, support?.caution]);
  } finally { await page.close(); }
};

// Texts that could come out differently in the viewer and in merge.py
const HARD = ['R&amp;D &lt;b&gt; <@U2> <@U9|x> <@U2|label> <@constructor> <@> <#C1|ops|x> <#C9> <!here> <!here|@here> <!subteam^S1|@crew> <!date^1^{date}|May 1> <!x|a|b> <|c>',
  '<https://x.test/a?b=1&amp;c=2|one\ttwo> <https://x.test|> <mailto:a@x.test|mail> <MAILTO:a@x.test|mail> <ftp://x.test|no> <javascript:x|no> <ftp://x.test|> <https://x.test> <https://x.test/$&|$1>',
  '![pic](https://x.test/p.png) ![![ [a]: https://x.test ]:]: [b](javascript:x) [c](  https://x.test) [d](\ufeffhttps://x.test) [e](\u00a0mailto:x) [f](http\u017f://x.test) [g](\x1cHTTPS://x.test) ](',
  '<a\nb|c\n\nd> a < b <img src=x> </p> <!-- <?x &lt;img&gt; &amp;lt;i&gt; <@U3>', '```code <https://x.test|y>\n> quoted``` ` $& $1 $$ \\ * _ ~\n> :tada:', '  spaces \n\n\n lines\r\nand more \u2028 \u0085 \ufeff<@U4>',
  '~~~\n&gt; ~~~ note\n- ~~~~\n  1. ~~~\n```\n~~~\n``` `~~~` a ~~~ b\r~~~', 'Run this:\n```first line\nsecond line```', 'a lone ``` here\nand more', 'see ```one``` and ```two\r\nlines```then `````` ```\nthree```'];
const sameText = async () => {
  const archive = path.join(work, 'hard'), data = only(HARD.map((x, i) => at(`2026-09-10T10:${String(i).padStart(2, '0')}:00Z`, x)));
  data.names = { ...data.names, U3: '</script><b>', U4: ' \ufeffOdd\u0085 na\u2028me\n**Bea** 10:00  ' };
  const [bodies] = Object.values(build([{ archive, data, texts: HARD }]));
  const page = await open(pathToFileURL(path.join(archive, 'viewer.html')).href, 'UTC');
  try {
    const { md } = await page.evaluate('window.__share()');
    const rest = `\n## Thursday 10 September 2026\n\n${bodies.map((b, i) => `**Ada Lovelace** 10:${String(i).padStart(2, '0')}  \n${b}\n`).join('\n')}`;
    const from = [...rest].findIndex((_, i) => !md.endsWith(rest.slice(-i - 1)));
    quiet('31. so is text that is hard to write safely', bodies.length === HARD.length && md.endsWith(rest), from < 0 ? '' : `differs before ${JSON.stringify(rest.slice(-from).slice(0, 60))}`);
    const lone = '\\`\\`\\`', code = `
**Ada Lovelace** 10:07  
Run this:
\`\`\`
first line
second line
\`\`\`

**Ada Lovelace** 10:08  
a lone ${lone} here
and more

**Ada Lovelace** 10:09  
see \`\`\`one\`\`\` and 
\`\`\`
two\r
lines
\`\`\`
then ${lone}${lone} 
\`\`\`
three
\`\`\`
`;
    quiet('68. the marks of a code block stand on lines of their own, so it ends before the next message', md.endsWith(code), md.slice(-code.length));
  } finally { await page.close(); }
};

// One conversation in which everything a share has to tell apart comes once
const plan = () => {
  const d = (day, time, x, more) => at(`2026-${day}T${time}:00Z`, x, more), root = (m) => m.t;
  const q = d('03-03', '10:00', 'the question', { r: 9 }), taken = d('04-02', '12:00', 'taken back', { u: 'U2', d: '2026-05-02T00:00:00Z' });
  return { ...only([q, d('03-03', '10:05', 'zebra one', { u: 'U2', p: root(q) }), d('04-02', '09:00', 'late answer', { p: root(q) }), d('04-03', '09:00', 'told everyone', { u: 'U2', b: root(q), s: 'thread_broadcast' }),
    d('04-03', '10:00', 'zebra regret', { u: 'U2', p: root(q), d: '2026-05-02T00:00:00Z' }),
    d('04-01', '08:00', '<@U2> has joined the channel', { u: 'U2', s: 'channel_join' }), taken, d('04-02', '12:30', 'a zebra too', { p: root(taken) }),
    d('04-02', '15:00', '', { u: 'B1', s: 'bot_message' }), d('04-02', '16:00', '', { u: 'U2', f: [['a [plan].pdf', 'conversations/a_C1/attachments/F1_a.pdf', 10, 'application/pdf', 'https://example.com/slack-file']] }),
    d('04-02', '17:00', 'to nobody', { u: 'U2', p: d('03-20', '09:00').t }), d('05-01', '09:00', '*bold* &lt;b&gt; <https://x.test/a|here>', { e: 1, v: 1, re: [['tada', 2], ['own', 1]], f: [['notes.txt', null, 10, '', '']] })]),
  names: { U1: 'Ada', U2: 'Bea', B1: 'Builder' } };
};
const heads = (md) => md.split('\n').filter((l) => /^(> )?\*\*|^_\(/.test(l)).map((l) => l.trim());
const setTo = (o) => `for (const [id, v] of Object.entries(${JSON.stringify(o)})) { document.getElementById(id).value = v; document.getElementById(id).dispatchEvent(new Event(id === 'q' ? 'input' : 'change')); }
  await new Promise((r) => setTimeout(r, ${'q' in o ? 260 : 0}));`;
const shareChoices = async () => {
  const archive = path.join(work, 'choices');
  build([{ archive, data: plan() }]);
  const page = await open(pathToFileURL(path.join(archive, 'viewer.html')).href, 'UTC');
  const ask = (filters, ...ticks) => page.evaluate(`(async () => { document.getElementById('reset').click(); ${setTo(filters)} return [${ticks.map((t) => `await window.__share(${JSON.stringify(t)})`).join(', ')}]; })()`, 20000);
  try {
    const [whole] = await ask({}, { 'sh-reacts': true });
    quiet('32. the Markdown says what it is of, marks what needs a mark, and has each message once', whole.md === `# #alpha

Public channel, 11 messages, 3 March 2026 to 1 May 2026, 3 people

1 notice from Slack, such as joins and renames, was left out. Slack counts 5 more replies to these messages than the archive has. Files are given by name only. Times are in UTC.

## Tuesday 3 March 2026

**Ada** 10:00  
the question

> **Bea** 10:05  
> zebra one

> **Ada** 2 April 2026 09:00  
> late answer

> **Bea** 3 April 2026 09:00 _(also sent to the channel)_  
> told everyone

> **Bea** 3 April 2026 10:00 _(possibly deleted in Slack)_  
> zebra regret

## Thursday 2 April 2026

**Bea** 12:00 _(possibly deleted in Slack)_  
taken back

> **Ada** 12:30  
> a zebra too

**Builder** 15:00 _(app)_  
(app message: its content is not shown by this tool)

**Bea** 16:00  
📎 a \\[plan\\].pdf

_(the message that started this thread is not in the archive)_

> **Bea** 17:00  
> to nobody

## Friday 1 May 2026

**Ada** 09:00 _(edited)_  
*bold* &lt;b> [here](https://x.test/a)  
📎 notes.txt  
Reactions: 🎉 2, :own: 1
`, whole.md);
    quiet('33. the formatted text says the same, in plain tags', whole.html.startsWith('<h2>#alpha</h2><p>Public channel, 11 messages, 3 March 2026 to 1 May 2026, 3 people</p><p>1 notice from Slack')
      && whole.html.includes('<h3>Tuesday 3 March 2026</h3><p><b>Ada</b> 10:00<br>the question</p><blockquote><p><b>Bea</b> 10:05<br>zebra one</p></blockquote>')
      && whole.html.includes('<b>Bea</b> 3 April 2026 10:00 <i>(possibly deleted in Slack)</i><br>zebra regret') && whole.html.includes('<p><i>(the message that started this thread is not in the archive)</i></p>')
      && whole.html.endsWith('<p><b>Ada</b> 09:00 <i>(edited)</i><br><b>bold</b> &lt;b&gt; <a href="https://x.test/a">here</a><br>📎 notes.txt<br>Reactions: 🎉 2, :own: 1</p>') && !/slack-file|F1_a|attachments/.test(whole.html + whole.md)
      && /^Tuesday 3 March 2026\s+Ada 10:00\s+the question\s+Bea 10:05\s+zebra one\s/.test(whole.preview) && /…$/.test(whole.preview), [whole.html, whole.preview]);

    const [threads, matches] = await ask({ q: 'zebra' }, {}, { 'sh-only': true });
    const bare = (s) => cutUp(s.md).map((m) => m.text);
    quiet('34. with a word filter: whole threads or only what matches, as the window says', threads.count === 7 && JSON.stringify(bare(threads)) === '["the question","zebra one","late answer","told everyone","zebra regret","taken back","a zebra too"]' && /messages that match "zebra", with their whole threads/.test(threads.words)
      && matches.count === 3 && JSON.stringify(bare(matches)) === '["zebra one","zebra regret","a zebra too"]' && /4 other messages of these threads do not match and were left out/.test(matches.words) && [matches.words, matches.md].every((t) => /messages that match "zebra"\./.test(t))
      && !/the question|taken back/.test(matches.md + matches.html) && matches.md.split('_(the first message of this thread does not match the filters)_').length === 3, [threads.words, matches.words, bare(threads), bare(matches)]);
    quiet('70. replies that were never saved are named also when only what matches goes out, because they may match too', [threads, matches].every((s) => [s.words, s.md, s.html].every((x) => x.includes('Slack counts 5 more replies to these messages than the archive has.'))), [threads.words, matches.words]);
    const typed = await page.evaluate(`(async () => {
      const q = document.getElementById('q'), type = (v) => { q.value = v; q.dispatchEvent(new Event('input')); };
      document.getElementById('reset').click(); type('regret'); const { md } = await window.__share({ 'sh-only': true });
      type('nowhere'); document.getElementById('shareBtn').click(); return { md, open: document.getElementById('share').open };
    })()`);
    quiet('47. Share pressed right after typing goes by what was typed, and opens nothing when nothing matches', JSON.stringify(cutUp(typed.md).map((m) => m.text)) === '["zebra regret"]' && !typed.open, typed);
    const [person] = await ask({ person: 'U2', q: '' }, { 'sh-only': true });
    quiet('35. with a person filter, only what that person wrote', person.count === 6 && /only messages from Bea\./i.test(person.words) && cutUp(person.md).every((m) => /^Bea, /.test(m.key)) && !/Ada/.test(person.md + person.html), [person.words, person.md]);

    const [inside, around] = await ask({ from: '2026-04-02', to: '2026-04-02' }, {}, { 'sh-whole': true });
    const [both] = await ask({ q: 'zebra', from: '2026-04-02', to: '2026-04-03' }, {});
    quiet('36. with dates, nothing from outside them, and a line where a thread began earlier', inside.count === 6 && cutUp(inside.md).every((m) => / 2 April 2026 /.test(m.key)) && !/the question|zebra one|told everyone/.test(inside.md + inside.html)
      && inside.md.includes('## Thursday 2 April 2026\n\n_(the thread started on 3 March 2026, outside these dates)_\n\n> **Ada** 09:00  \n> late answer\n') && inside.html.includes('<i>(the thread started on 3 March 2026, outside these dates)</i>')
      && [inside.words, inside.md].every((t) => /Dates: 2 April 2026\. 4 messages of these threads are outside the dates and were left out\./.test(t)), [inside.words, heads(inside.md)]);
    quiet('48. dates and a word filter together: the threads with a match, inside the dates', JSON.stringify(bare(both)) === '["late answer","told everyone","zebra regret","taken back","a zebra too"]'
      && /Dates: 2 April 2026 to 3 April 2026\. Only messages that match "zebra", with their threads inside these dates\. 2 messages of these threads are outside the dates/.test(both.words), [both.words, bare(both)]);
    quiet('37. with the tick for whole threads, the rest of those threads too', around.count === 10 && /Dates: 2 April 2026, and whole threads, also outside these dates\./.test(around.words) && !/outside the dates/.test(around.words)
      && ['the question', 'zebra one', 'told everyone', 'zebra regret'].every((x) => bare(around).includes(x)) && !/\*bold\*/.test(around.md), [around.words, heads(around.md)]);

    const [without] = await ask({}, { 'sh-gone': false, 'sh-files': false });
    const none = await page.evaluate(`(async () => { document.getElementById('reset').click(); ${setTo({ from: '2026-04-01', to: '2026-04-01' })} return { ...await window.__share({}, true), off: [document.getElementById('sh-copy').disabled, document.getElementById('sh-save').disabled] }; })()`);
    quiet('38. messages left out for one share are counted, their text and author with them', without.count === 9 && /2 messages possibly deleted in Slack were left out\./.test(without.words) && /2 file names were left out\./.test(without.md) && !/taken back|zebra regret|plan|notes\.txt/.test(without.md + without.html)
      && without.md.includes('_(first message possibly deleted in Slack, hidden)_\n\n> **Ada** 12:30  \n') && without.md.includes('**Bea** 16:00  \n(1 file, not named here)\n') && /^Includes 2 messages possibly deleted in Slack\. Someone may have removed them on purpose\.$/m.test(whole.words)
      && none.count === 0 && none.off.every(Boolean) && /1 notice from Slack/.test(none.words), [without.words, without.md, none.words]);
  } finally { await page.close(); }
};

// The setting for messages that may have been deleted, and what each part of the viewer makes of it
const goneSetting = async () => {
  const archive = path.join(work, 'gone'), url = pathToFileURL(path.join(archive, 'viewer.html')).href;
  build([{ archive, data: plan() }]);
  const look = `(async () => {
    const $ = (id) => document.getElementById(id), all = (q) => [...document.querySelectorAll(q)].map((e) => e.textContent);
    $('openAll')?.click();
    const shared = await window.__share();
    return { setting: $('gone').value, tiles: all('#tiles b').slice(1, 3).join('+'), nav: $('navMsgs').textContent, head: document.querySelector('#convHead .csub').textContent, body: all('#transcript .body'), notes: all('#transcript .note'),
      bars: all('.tbar b'), marks: all('#transcript .tag.warn').length, tables: all('#threads td').concat(all('#convTable td.num')).join('|'), menus: all('#convMenu label .muted').concat(all('#person option')).join('|'), rail: $('rail').textContent, count: $('count').textContent, hidden: $('goneNote').textContent, shared: shared.count, md: shared.md, words: shared.words };
  })()`;
  let page = await open(url, 'UTC');
  try {
    const before = await page.evaluate(look);
    await page.evaluate(`(() => { const s = document.getElementById('gone'); s.value = 'hide'; s.dispatchEvent(new Event('change')); })()`);
    const after = await page.evaluate(look);
    await page.close(); page = await open(url, 'UTC');
    const later = await page.evaluate(look);
    const again = await page.evaluate(`(async () => { document.querySelector('#goneNote button').click(); return ${look}; })()`);
    quiet('39. possibly deleted messages are shown and marked until they are hidden', before.setting === 'show' && before.nav === '12' && before.marks === 2 && before.body.includes('taken back') && before.shared === 11 && !before.hidden && !/\d of 12/.test(before.count), before);
    quiet('40. hidden, they are in no text, no count and no share, and the page says how many', after.nav === '10' && after.tiles === '5+5' && / 10 messages/.test(after.head) && after.marks === 0 && after.shared === 9 && after.count === '' && /^2 possibly deleted messages are hidden/.test(after.hidden)
      && !/taken back|zebra regret/.test(JSON.stringify([after.body, after.tables, after.rail, after.md])) && after.notes.includes('(first message possibly deleted in Slack, hidden)') && after.md.includes('_(first message possibly deleted in Slack, hidden)_')
      && after.bars[0] === '3 of 9 replies' && /^10\|.*\|Bea \(5\)/.test(after.menus) && /2 messages possibly deleted in Slack were left out/.test(after.words), after);
    quiet('41. the choice is still there the next time, and one press shows them again', JSON.stringify(later) === JSON.stringify(after) && JSON.stringify(again) === JSON.stringify(before), [later.setting, later.nav, again.setting, again.nav]);
    const threads = await page.evaluate(`(async () => {
      const $ = (id) => document.getElementById(id), hide = (v) => { $('gone').value = v; $('gone').dispatchEvent(new Event('change')); };
      const see = () => ({ insights: document.querySelectorAll('#tiles b')[3].textContent, details: [...document.querySelectorAll('#rail .fact')].find((f) => f.firstChild.textContent === 'Threads').lastChild.textContent,
        big: [...document.querySelectorAll('#rail .rrow[data-open]:not([data-target])')].map((b) => [b.querySelector('b'), b.querySelector('small'), b.querySelector('.av')].map((e) => e.textContent.split(' · ')[0]).join(', ')), folds: !!$('openAll') });
      const shown = see(); hide('hide'); const hidden = see();
      const row = [...document.querySelectorAll('#rail .rrow')].find((b) => b.textContent.includes('hidden')); row?.click(); await new Promise((r) => setTimeout(r, 100));
      const opened = document.querySelector('#transcript .flash')?.textContent || '';
      $('q').value = 'a zebra too'; $('q').dispatchEvent(new Event('input')); await new Promise((r) => setTimeout(r, 260)); const alone = see();
      $('reset').click(); hide('show'); return { shown, hidden, opened, alone };
    })()`);
    quiet('66. Details counts and lists the threads that Insights does, also one whose first message is hidden or was not saved', JSON.stringify([threads.shown, threads.hidden, threads.alone]) === JSON.stringify([
      { insights: '3', details: '3', big: ['the question, 4 replies, AD', 'taken back, 1 reply, BE', '(first message not saved), 1 reply, BE'], folds: true },
      { insights: '3', details: '3', big: ['the question, 3 replies, AD', '(first message possibly deleted in Slack, hidden), 1 reply, AD', '(first message not saved), 1 reply, BE'], folds: true },
      { insights: '1', details: '1', big: ['(first message possibly deleted in Slack, hidden), 1 reply, AD'], folds: false }]) && threads.opened.includes('a zebra too'), threads);
    // a browser that keeps nothing for a page opened from a file
    const kept = await page.evaluate(`(() => { Object.defineProperty(window, 'localStorage', { get() { throw new Error('no'); } }); const s = document.getElementById('gone'); s.value = 'hide'; s.dispatchEvent(new Event('change')); return document.getElementById('navMsgs').textContent; })()`);
    quiet('42. where the browser keeps nothing, the choice still works for this visit', kept === '10' && !page.log.exceptions.length, `${kept} ${page.log.exceptions.join()}`);
  } finally { await page.evaluate('localStorage.clear()').catch(() => {}); await page.close(); }
};

// One thread, shared from its own button
const threadShares = async () => {
  const folder = path.join(work, 'archive', 'conversations'), support = readdirSync(folder).find((d) => d.endsWith('_C0SUPPORT'));
  const saved = Object.entries(JSON.parse(readFileSync(path.join(folder, support, 'messages.json'), 'utf8')).messages), replies = new Map();
  for (const [, rec] of saved) if (rec.thread_ts) replies.set(rec.thread_ts, (replies.get(rec.thread_ts) || 0) + 1);
  const [root] = [...replies].sort((a, b) => b[1] - a[1])[0], mine = saved.filter(([ts, rec]) => ts === root || rec.thread_ts === root).length;
  let page = await open(pathToFileURL(path.join(work, 'archive', 'viewer.html')).href, 'UTC');
  try {
    const long = await page.evaluate(`(async () => {
      [...document.querySelectorAll('#convList .crow')].find((b) => b.querySelector('b').textContent === 'support').click();
      document.querySelector('.navitem[data-page=messages]').click(); // only what is on the screen can take the focus back
      const button = [...document.querySelectorAll('[data-share]')].find((b) => b.dataset.share.endsWith(':${root}')), key = button.dataset.share;
      const folded = document.querySelector('[data-for="' + key + '"]').hidden, out = await window.__share(${JSON.stringify(ALL)}, true, key);
      const title = document.getElementById('sh-title').textContent;
      document.getElementById('sh-close').click();
      for (let k = 0; k < 100 && document.activeElement.dataset.share !== key; k++) await new Promise((r) => setTimeout(r, 50)); // a slow computer takes its time
      return { ...out, folded, title, label: button.textContent, back: document.activeElement.dataset.share === key, hidden: document.querySelector('[data-for="' + key + '"]').hidden };
    })()`, 30000);
    quiet('49. a folded thread of over 230 replies goes out whole, with as many messages as messages.json has', mine > 230 && long.folded && long.hidden && long.count === mine && cutUp(long.md).length === mine && inHtml(long.html) === mine
      && long.label === 'Share thread' && long.title === 'Share this thread' && long.back && /^#support, one thread started by .+ on \d+ \w+ \d{4} at \d\d:\d\d, /.test(long.words) && /Public channel, one thread started by /.test(long.md), { mine, count: long.count, words: long.words, back: long.back, folded: long.folded });
    // Slack puts a notice of its own in the place of a deleted message, so who wrote that one is not known
    const taken = await page.evaluate(`(async () => {
      [...document.querySelectorAll('#convList .crow')].find((b) => b.querySelector('b').textContent === 'random').click();
      return window.__share({}, false, [...document.querySelectorAll('[data-share]')].find((b) => b.dataset.share.endsWith(':1794015195.715119')).dataset.share);
    })()`);
    quiet('69. a thread whose first message was deleted before it was saved names nobody as the one who started it', taken.count === 3 && /Me!!/.test(taken.md) && [taken.words, taken.md, taken.html].every((s) => /one thread started on \d+ \w+ \d{4} at \d\d:\d\d, 3 messages, /.test(s) && !/started by/.test(s)), [taken.words, taken.md]);
  } finally { await page.close(); }

  const data = plan(), [q, taken, unsaved] = ['03-03T10:00', '04-02T12:00', '03-20T09:00'].map((w) => `0:${at(`2026-${w}:00Z`).t}`);
  build([{ archive: path.join(work, 'thread'), data }]);
  page = await open(pathToFileURL(path.join(work, 'thread', 'viewer.html')).href, 'UTC');
  const ask = (filters, key, ...ticks) => page.evaluate(`(async () => { document.getElementById('reset').click(); ${setTo(filters)} const out = [];
    for (const t of ${JSON.stringify(ticks)}) { const one = await window.__share(t, true, '${key}'); one.off = document.getElementById('sh-copy').disabled; one.labels = [...document.querySelectorAll('#sh-scope label, #sh-dates label')].filter((e) => e.getClientRects().length).map((e) => e.textContent.trim()); document.getElementById('sh-close').click(); out.push(one); } return out; })()`, 20000);
  const texts = (s) => cutUp(s.md).map((m) => m.text), WHOLE = '["the question","zebra one","late answer","told everyone","zebra regret"]';
  try {
    const [plain] = await ask({}, q, {});
    quiet('50. a thread says who started it and when, and holds that thread only', plain.count === 5 && JSON.stringify(texts(plain)) === WHOLE && !plain.labels.length
      && plain.md.startsWith('# #alpha\n\nPublic channel, one thread started by Ada on 3 March 2026 at 10:00, 5 messages, 3 March 2026 to 3 April 2026, 2 people\n\nSlack counts 5 more replies to this thread than the archive has. Times are in UTC.\n')
      && plain.html.includes('one thread started by Ada on 3 March 2026 at 10:00, 5 messages'), [plain.words, plain.md]);
    const [all, only] = await ask({ q: 'zebra' }, q, {}, { 'sh-only': true });
    quiet('51. with a word filter, the whole thread unless only what matches is asked for, and the window says which', JSON.stringify(texts(all)) === WHOLE && all.words.includes('The whole thread, not only messages that match "zebra".')
      && all.labels.join('|') === 'The whole thread|Only the matching messages' && JSON.stringify(texts(only)) === '["zebra one","zebra regret"]' && only.words.includes('Only messages that match "zebra".')
      && /3 other messages of this thread do not match and were left out/.test(only.words) && /one thread started on 3 March 2026 at 10:00, 2 messages/.test(only.words) && !/by Ada|the question/.test(only.words + only.md + only.html), [all.words, all.labels, only.words, only.md]);
    quiet('71. the same for one thread', [all, only].every((s) => [s.words, s.md, s.html].every((x) => x.includes('Slack counts 5 more replies to this thread than the archive has.'))), [all.words, only.words]);
    const [inside, around] = await ask({ from: '2026-04-02', to: '2026-04-03' }, q, {}, { 'sh-whole': true });
    quiet('52. with dates, only what is inside them, and no name of a starter who is outside', JSON.stringify(texts(inside)) === '["late answer","told everyone","zebra regret"]' && inside.md.includes('_(the thread started on 3 March 2026, outside these dates)_')
      && /one thread started on 3 March 2026 at 10:00, 3 messages/.test(inside.words) && /2 messages of this thread are outside the dates and were left out/.test(inside.words) && !/by Ada|the question/.test(inside.words + inside.md + inside.html)
      && inside.labels.join() === 'Include the whole thread, also outside these dates' && JSON.stringify(texts(around)) === WHOLE && /by Ada/.test(around.words) && /and the whole thread, also outside these dates\./.test(around.words), [inside.words, inside.md, inside.labels, around.words]);
    // the one message that matches does not go out: the rest of a thread asked for by name still does, unless only matches are
    const [rest, none] = await ask({ q: 'taken back' }, taken, { 'sh-gone': false }, { 'sh-gone': false, 'sh-only': true });
    const whole = await page.evaluate(`window.__share({ 'sh-gone': false })`); // the conversation, through the same filter
    quiet('67. a thread is still shared whole when the only message that matches is left out', rest.count === 1 && !rest.off && JSON.stringify(texts(rest)) === '["a zebra too"]' && rest.md.includes('_(first message possibly deleted in Slack, hidden)_')
      && [rest.words, rest.md].every((s) => /The whole thread, not only messages that match "taken back"\. 1 message possibly deleted in Slack was left out\./.test(s)) && !/Bea/.test(rest.words + rest.md + rest.html)
      && none.count === 0 && none.off && /1 other message of this thread does not match and was left out\. 1 message possibly deleted in Slack was left out\./.test(none.words)
      && whole.count === 0 && /1 message possibly deleted in Slack was left out\./.test(whole.words), [rest.words, rest.off, rest.md, none.words, whole.words]);
    const [gone] = await ask({}, taken, { 'sh-gone': false });
    const [lost] = await ask({}, unsaved, {});
    await page.evaluate(`(() => { const s = document.getElementById('gone'); s.value = 'hide'; s.dispatchEvent(new Event('change')); })()`);
    const [hid] = await ask({}, taken, {});
    quiet('53. a thread whose first message is hidden or was not saved is shared too, with a line that says so', [gone, hid].every((s) => s.count === 1 && JSON.stringify(texts(s)) === '["a zebra too"]' && s.md.includes('_(first message possibly deleted in Slack, hidden)_')
      && /one thread started on 2 April 2026 at 12:00, 1 message,/.test(s.words) && !/Bea|taken back/.test(s.words + s.md + s.html))
      && lost.count === 1 && lost.md.includes('_(the message that started this thread is not in the archive)_') && /one thread started on 20 March 2026 at 09:00, 1 message,/.test(lost.words), [gone.words, gone.md, lost.words, lost.md, hid.words]);
  } finally { await page.evaluate('localStorage.clear()').catch(() => {}); await page.close(); }
};

// Print or save as PDF. Pictures that are there, one that is not, a saved page that says it is a picture, and more
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAD0lEQVR4nGNo+M+AjBgAAKsRB/3nG5kaAAAAAElFTkSuQmCC', 'base64');
const printed = () => {
  const data = plan(), file = (name, saved, mime) => [name, saved && `conversations/a_C1/attachments/${saved}`, 10, mime, 'https://example.com/slack-file'];
  data.messages.push(at('2026-05-02T09:00:00Z', `<img src=x onerror="window.__pwned=1"> ${'w'.repeat(400)}\n\`\`\`${'code '.repeat(100)}\`\`\``.replaceAll('<img', '&lt;img').replace('">', '"&gt;'), {
    f: [file('here #1.png', 'F1 #1.png', 'image/png'), file('drawing.svg', 'F2_x.svg', 'image/svg+xml'), file('gone.png', 'F3_gone.png', 'image/png'), file('looks.png', 'F4_x.html', 'image/png'), file('doc.pdf', 'F5_x.pdf', 'application/pdf'), file('elsewhere.png', null, 'image/png')] }));
  return data;
};
// What is on the page at the moment the printer is asked for
const AT_PRINT = `window.__atPrint = () => { const box = document.getElementById('print'); window.__at = { title: document.title, on: document.documentElement.className, html: box.innerHTML, text: box.textContent,
  messages: (box.innerHTML.match(/<(?:p|div)><b>[^<]*<\\/b> (?:\\d+ \\w+ \\d{4} )?\\d\\d:\\d\\d/g) || []).length, links: [...box.querySelectorAll('a')].map((a) => a.getAttribute('href')),
  pictures: [...box.querySelectorAll('img')].map((i) => [decodeURIComponent(i.getAttribute('src').split('/').pop()), i.complete && i.naturalWidth > 0]), when: performance.now() }; };`;
const printing = async () => {
  const archive = path.join(work, 'print'), attachments = path.join(archive, 'conversations', 'a_C1', 'attachments');
  build([{ archive, data: printed() }]);
  put(path.join(attachments, 'F1 #1.png'), PNG);
  put(path.join(attachments, 'F2_x.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><script>window.__pwned=1</script><rect width="40" height="20"/></svg>');
  put(path.join(attachments, 'F4_x.html'), '<script>window.__pwned=1</script>');
  const page = await open(pathToFileURL(path.join(archive, 'viewer.html')).href, 'UTC');
  const media = (of) => send('Emulation.setEmulatedMedia', { media: of }, page.sid);
  const shown = () => page.evaluate(`[...document.body.children].filter((e) => e.tagName !== 'SCRIPT' && getComputedStyle(e).display !== 'none').map((e) => e.id || e.className)`);
  const pdf = async (more) => Buffer.from((await send('Page.printToPDF', { printBackground: true, ...more }, page.sid)).data, 'base64').toString('latin1');
  const now = `({ title: document.title, on: document.documentElement.className, left: document.getElementById('print').childNodes.length, open: document.getElementById('share').open, said: document.getElementById('sh-about').textContent })`;
  try {
    await page.evaluate(AT_PRINT);
    await media('print'); const menu = await shown(); await media('screen');
    const before = await page.evaluate(now);
    const out = await page.evaluate(`(async () => {
      document.querySelector('.navitem[data-page=messages]').click();
      const share = await window.__share({ 'sh-reacts': true }, true);
      // a picture that is slow to arrive: the printer is asked for only when it has
      const decode = HTMLImageElement.prototype.decode; let arrived = 0;
      HTMLImageElement.prototype.decode = function () { return decode.call(this).finally(() => new Promise((r) => setTimeout(() => { arrived = performance.now(); r(); }, 400))); };
      const went = await window.__print();
      HTMLImageElement.prototype.decode = decode;
      return { share, went, after: window.__at.when - arrived, arrived, at: window.__at, said: document.getElementById('sh-said').textContent };
    })()`, 30000);
    const { share, at: laid } = out;
    quiet('54. print lays out every message of the share, threads open, with what the window says at the top', out.went && share.count === 12 && laid.messages === 12 && inHtml(share.html) === 12 && /printing/.test(laid.on)
      && laid.html.includes('<h2>#alpha</h2><p>Public channel, 12 messages, 3 March 2026 to 2 May 2026, 3 people</p>') && laid.text.includes('1 notice from Slack') && laid.text.includes('Times are in UTC.') && laid.text.includes('zebra regret (possibly'.slice(0, 12))
      && /Saved pictures are shown; other files are given by name only\./.test(laid.text) && /Files are given by name only\. Print or save as PDF also shows 3 saved pictures\./.test(share.words) && /Files are given by name only\. Times/.test(share.md), [share.count, laid.messages, laid.text.slice(0, 500), share.words]);
    quiet('55. a message that holds HTML is text, saved pictures are waited for, and other files are names', laid.text.includes('<img src=x onerror="window.__pwned=1">') && !/onerror="[^&]/.test(laid.html.replace(/&lt;.*?&gt;/g, ''))
      && JSON.stringify(laid.pictures) === '[["F1 #1.png",true],["F2_x.svg",true]]' && out.arrived > 0 && out.after >= 0 && /\(picture not shown\) 📎 gone\.png/.test(laid.text)
      && ['here #1.png', 'drawing.svg', 'looks.png', 'doc.pdf', 'elsewhere.png', 'a [plan].pdf', 'notes.txt'].every((n) => laid.text.includes(`📎 ${n}`)) && JSON.stringify(laid.links) === '["https://x.test/a"]' && !/slack-file|F4_x|F5_x/.test(laid.html), [laid.pictures, out.arrived, out.after, laid.links, laid.text.slice(-600)]);
    quiet('56. the title is the name a PDF is saved under, while it prints', laid.title === 'alpha_2026-03-03_2026-05-02', laid.title);

    await media('print'); const only = await shown(), shell = await page.evaluate(`[document.documentElement, document.body].map((e) => getComputedStyle(e).overflow)`);
    const wide = await page.evaluate(`[...document.querySelectorAll('#print *')].filter((e) => e.getBoundingClientRect().right > document.getElementById('print').getBoundingClientRect().right + 1).map((e) => e.tagName)`);
    await media('screen'); const screen = await shown();
    quiet('57. on paper there is the share and nothing else, long words and code wrap, and the screen is as it was', JSON.stringify(only) === '["print"]' && shell.join() === 'visible,visible' && !wide.length && !screen.includes('print') && screen.includes('app'), [only, shell, wide, screen]);
    const file = await pdf();
    await page.evaluate(`window.dispatchEvent(new Event('afterprint'))`);
    const after = await page.evaluate(now);
    quiet('58. a PDF of more than one page comes out, and afterwards all is as before', file.startsWith('%PDF') && (file.match(/\/Type *\/Page\b/g) || []).length > 1 && after.title === before.title && after.on === '' && after.left === 0 && after.open && out.said === '1 picture could not be shown, and is named instead.', [(file.match(/\/Type *\/Page\b/g) || []).length, before, after, out.said]);
    // the browser's headers and footers would put the file's own address on every page: there is no room for them
    await page.evaluate(`window.__print()`);
    const headed = await pdf({ displayHeaderFooter: true });
    quiet('65. the browser cannot print where the file is, even with its headers and footers on', headed.length === file.length && headed.startsWith('%PDF'), [file.length, headed.length]);
    await media('print'); const again = await shown(); await media('screen');
    quiet('59. printing from the browser’s own menu is as it was', menu.includes('app') && !menu.includes('print') && JSON.stringify(again.filter((x) => x !== 'share')) === JSON.stringify(menu), [menu, again]);

    const bare = await page.evaluate(`(async () => {
      document.getElementById('sh-files').click(); await window.__print(); const at = window.__at; window.dispatchEvent(new Event('afterprint'));
      // a picture that neither loads nor fails does not hold up the printer for ever
      document.getElementById('sh-files').click();
      const wait = window.setTimeout; window.setTimeout = (f, ms) => wait(f, Math.min(ms, 300));
      const decode = HTMLImageElement.prototype.decode; HTMLImageElement.prototype.decode = () => new Promise(() => {});
      const went = await window.__print(), stuck = window.__at; HTMLImageElement.prototype.decode = decode; window.setTimeout = wait;
      document.getElementById('sh-close').click(); await new Promise((r) => setTimeout(r, 50));
      return { at, went, stuck, closed: [document.title, document.documentElement.className, document.getElementById('print').childNodes.length] };
    })()`, 30000);
    quiet('60. with file names off, no picture goes out either', !bare.at.pictures.length && !/📎|drawing\.svg|here #1/.test(bare.at.text) && /8 file names were left out\./.test(bare.at.text), [bare.at.pictures, bare.at.text.slice(0, 400)]);
    quiet('61. a picture that never answers is named instead, and the printer is still reached', bare.went && !bare.stuck.pictures.length && (bare.stuck.text.match(/\(picture not shown\)/g) || []).length === 3, [bare.went, bare.stuck.pictures]);
    quiet('62. closing the window puts the page back even where the browser says nothing after printing', bare.closed[0] === before.title && bare.closed[1] === '' && bare.closed[2] === 0, bare.closed);
    check('63. nothing from a saved file ran, and nothing was blocked', !(await page.evaluate('window.__pwned || 0')) && !(await page.evaluate('window.__csp.length')) && !page.log.exceptions.length, page.log.exceptions[0] || '');
  } finally { await page.close(); }

  // More than 2,000 messages: it asks first
  const many = (n) => only(Array.from({ length: n }, (_, i) => at(new Date(Date.parse('2026-01-01T00:00:00Z') + i * 600000).toISOString(), `message ${i}`)));
  const jobs = [2000, 2001].map((n) => ({ archive: path.join(work, 'print', `${n}`), data: many(n) }));
  build(jobs);
  const seen = [];
  for (const job of jobs) {
    const tab = await open(pathToFileURL(path.join(job.archive, 'viewer.html')).href, 'UTC');
    try {
      seen.push(await tab.evaluate(`(async () => {
        document.getElementById('sh-print') && document.getElementById('shareBtn').click();
        const $ = (id) => document.getElementById(id), tick = () => new Promise((r) => setTimeout(r, 300));
        $('sh-print').click(); await tick(); const first = [window.__printed, $('sh-said').textContent];
        if (!first[0]) { $('sh-reacts').click(); $('sh-print').click(); await tick(); } // a changed tick asks again
        const changed = window.__printed;
        if (!changed) { $('sh-print').click(); await tick(); }
        return { first, changed, then: window.__printed, messages: $('print').querySelectorAll('p').length };
      })()`, 60000));
    } finally { await tab.close(); }
  }
  quiet('64. more than 2,000 messages are printed only after it has asked', seen[0].first[0] === 1 && !seen[0].first[1] && seen[1].first[0] === 0 && /^That is 2,001 messages\b.*Press Print or save as PDF again/.test(seen[1].first[1]) && seen[1].changed === 0 && seen[1].then === 1 && seen[1].messages >= 2001, seen);
};

// Copying refused, saving, and everything from the keyboard
const shareActions = async () => {
  const downloads = path.join(work, 'downloads'), data = plan();
  data.conversations[0].label = '#al/pha: "x"';
  build([{ archive: path.join(work, 'actions'), data }]);
  const page = await open(pathToFileURL(path.join(work, 'actions', 'viewer.html')).href, 'UTC');
  try {
    mkdirSync(downloads);
    await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads });
    const saved = await page.evaluate(`(async () => {
      const urls = [], back = [], make = URL.createObjectURL, take = URL.revokeObjectURL, wait = window.setTimeout;
      URL.createObjectURL = (b) => { const u = make.call(URL, b); urls.push(u); return u; }; URL.revokeObjectURL = (u) => { back.push(u); take.call(URL, u); };
      window.setTimeout = (f, ms) => wait(f, Math.min(ms, 300));
      const { md } = await window.__share({}, true);
      document.getElementById('sh-save').click();
      await new Promise((r) => wait(r, 600));
      const bad = new Set(); window.__scan(bad);
      document.getElementById('sh-close').click();
      return { md, urls, back, bad: [...bad], links: document.querySelectorAll('a[download], a[href^="blob:"]').length };
    })()`);
    const name = 'al_pha_ _x__2026-03-03_2026-05-01.md';
    for (let k = 0; k < 40 && !existsSync(path.join(downloads, name)); k++) await sleep(100);
    const text = existsSync(path.join(downloads, name)) ? readFileSync(path.join(downloads, name), 'utf8') : '';
    quiet('43. Save as Markdown saves what Copy copies, under the name and the dates, and leaves no link behind', text === saved.md && text.length > 500 && saved.urls.length === 1 && JSON.stringify(saved.back) === JSON.stringify(saved.urls) && !saved.links && !saved.bad.length,
      [readdirSync(downloads), text.length, saved.md.length, saved.urls, saved.back, saved.bad]);

    const refused = await page.evaluate(`(async () => {
      navigator.clipboard.write = async () => { throw new DOMException('no', 'NotAllowedError'); };
      document.getElementById('shareBtn').click(); document.getElementById('sh-copy').click(); await new Promise((r) => setTimeout(r, 50));
      const out = { said: document.getElementById('sh-said').textContent, text: String(getSelection()), inside: document.getElementById('sh-preview').contains(getSelection().anchorNode) };
      document.getElementById('sh-reacts').click(); out.then = document.getElementById('sh-said').textContent; document.getElementById('sh-close').click();
      return out;
    })()`);
    quiet('44. when copying is refused, all of the text is there and selected, to copy by hand', /did not allow copying/.test(refused.said) && refused.inside && ['al/pha', '11 messages', 'the question', 'zebra regret', 'to nobody', 'notes.txt'].every((x) => refused.text.includes(x)) && refused.then === '', refused);

    const press = async (key, shift) => { for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key, code: key === ' ' ? 'Space' : key, windowsVirtualKeyCode: { Tab: 9, Enter: 13, Escape: 27, ' ': 32 }[key], modifiers: shift ? 8 : 0, ...(type === 'keyDown' && { Enter: { text: '\r' }, ' ': { text: ' ' } }[key]) }, page.sid); };
    const where = () => page.evaluate(`document.activeElement.id || document.activeElement.name || document.activeElement.tagName`);
    await send('Emulation.setFocusEmulationEnabled', { enabled: true }, page.sid);
    await page.evaluate(`document.querySelector('.navitem[data-page=messages]').click()`);
    for (const [n, width] of [[45, 1500], [46, 400]]) {
      await send('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: false }, page.sid);
      await page.evaluate(`navigator.clipboard.write = async (items) => { window.__copied = items.length; }; window.__copied = null; document.getElementById('shareBtn').focus()`);
      await press('Enter');
      const opened = await where(), seen = [opened];
      for (let k = 0; k < 30; k++) { await press('Tab'); const at = await where(); if (at === opened) break; seen.push(at); }
      await press('Tab', true); const back = await where(); // from the first one back to the last
      const at = await page.evaluate(`(() => { document.getElementById('sh-notices').focus(); const d = document.getElementById('share'), r = d.getBoundingClientRect(), wide = [...d.querySelectorAll('*')].filter((e) => e.getBoundingClientRect().right > r.right + 1 && !e.closest('#sh-preview')).map((e) => e.id || e.tagName);
        return { name: document.getElementById(d.getAttribute('aria-labelledby'))?.textContent, box: [r.left >= 0, r.right <= innerWidth, r.top >= 0, r.bottom <= innerHeight], wide }; })()`);
      await press(' '); const ticked = await page.evaluate(`document.getElementById('sh-notices').checked && /12 messages/.test(document.getElementById('sh-about').textContent)`);
      await page.evaluate(`document.getElementById('sh-copy').focus()`); await press('Enter'); await sleep(50);
      const copied = await page.evaluate('window.__copied');
      await press('Escape'); await sleep(50);
      const shut = [await page.evaluate(`document.getElementById('share').open`), await where()];
      quiet(`${n}. everything works from the keyboard alone, ${width} pixels wide`, opened === 'sh-close' && ['sh-files', 'sh-reacts', 'sh-notices', 'sh-gone', 'sh-preview', 'sh-copy', 'sh-save', 'sh-print'].every((id) => seen.includes(id)) && seen.every((id) => /^sh-/.test(id)) && back === seen.at(-1)
        && at.name === 'Share this conversation' && at.box.every(Boolean) && !at.wide.length && ticked && copied === 1 && shut.join() === 'false,shareBtn', [opened, seen, back, at, ticked, copied, shut]);
    }
  } finally { await page.close(); }
};

// ---------------------------------------------------------------- the other formats
// Text that a spreadsheet would run as a formula, or that could break a line of CSV, in every place a stranger writes
const sheet = () => {
  const d = (when, x, more) => at(`2026-${when}:00Z`, x, more), first = d('03-28T12:00', '=1+1', { r: 1, re: [['+1', 3], ['tada', 1]] });
  const data = only([first,
    d('03-28T12:05', '\na "quoted", line\n=2+2\n- a point\r\nwait;@SUM(A1);"=3+3"\n\n\n```x\n\n\ny``` ', { u: 'U2', p: first.t, o: 1, e: 1 }),
    d('03-30T12:00', '<@U2> said <https://x.test/a|here | there> &amp; &lt;b&gt; <!date^1^{date}|May 1 | noon>', { u: 'U3', v: 1, d: '2026-05-02T00:00:00Z', f: [['-plan; =x.pdf', 'conversations/a_C1/attachments/F1_plan.pdf', 10, 'application/pdf', 'https://example.com/slack-file'], ['logo.png', null, 10, 'image/png', '']] }),
    d('03-30T12:05', ' \n', { u: 'B1', s: 'bot_message', a: [{ k: 'preview', by: '+example', t: '@title | Site', l: 'https://x.test/p', x: '=in a preview', files: ['<@U2>.txt'], n: '#foot', b: ['R&amp;D'] },
      ...['#team', 'Posted in #team'].map((n) => ({ k: 'forward', by: 'Bea', n, x: 'news' }))] })]);
  data.conversations[0].label = '=alpha';
  data.names = { U1: '@Ada', U2: 'Bea', U3: '-Cy', B1: 'Builder' };
  return data;
};
// CSV as a spreadsheet reads it: quoted cells can hold commas, quotes and line breaks
const csvRows = (text) => {
  const rows = [[]];
  let cell = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) { if (c !== '"') cell += c; else if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false; }
    else if (c === '"') quoted = true;
    else if (c === ',') { rows.at(-1).push(cell); cell = ''; }
    else if (c === '\r' && text[i + 1] === '\n') { rows.at(-1).push(cell); cell = ''; rows.push([]); i++; }
    else cell += c;
  }
  rows.pop();
  return rows;
};
const csvFile = async () => {
  const archive = path.join(work, 'sheet'), data = sheet(), [a, b, c, e] = data.messages.map((m) => `C1-${m.t}`);
  build([{ archive, data }, { archive: path.join(work, 'sheet-plan'), data: plan() }]);
  let page = await open(pathToFileURL(path.join(archive, 'viewer.html')).href, 'Europe/London');
  try {
    const r = await page.evaluate(`(async () => {
      const out = await window.__share({ 'sh-reacts': true }, true);
      const all = await window.__save('sh-csv'), said = document.getElementById('sh-said').textContent, note = document.getElementById('share').innerText;
      await window.__share({ 'sh-reacts': false, 'sh-files': false }, true);
      return { count: out.count, all, said, note, bare: await window.__save('sh-csv') };
    })()`);
    const rows = csvRows(r.all.text.slice(1)), B = '=alpha', A = `'${B}`;
    const want = [
      ['sent_at', 'utc_offset', 'conversation', 'author', 'text', 'is_reply', 'thread_started', 'files', 'reactions', 'edited', 'possibly_deleted', 'message_id', 'marks'],
      ['2026-03-28 12:00', '+00:00', A, "'@Ada", "'=1+1", 'no', '2026-03-28 12:00', '', "'+1 3; tada 1", '', '', a, ''],
      ['2026-03-28 12:05', '+00:00', A, 'Bea', '\na "quoted", line\n\'=2+2\n\'- a point\nwait;\'@SUM(A1);\'"=3+3"\n\n\n```x\n\n\ny``` ', 'yes', '2026-03-28 12:00', '', '', 'yes', '', b, 'from another company'],
      ['2026-03-30 13:00', '+01:00', A, "'-Cy", "'@Bea said here | there (https://x.test/a) & <b> May 1 | noon", 'no', '', "'-plan; =x.pdf; logo.png", '', '', 'yes', c, 'changed'],
      ['2026-03-30 13:05', '+01:00', A, 'Builder', "Link preview: +example\n'@title | Site (https://x.test/p)\n'=in a preview\n📎 @Bea.txt\n#foot\nButtons (not usable here): R&D\n\nForwarded message: Bea, #team\nnews\n\nForwarded message: Bea, Posted in #team\nnews", 'no', '', '', '', '', '', e, 'app'],
    ];
    const off = rows.flatMap((row, i) => row.map((x, k) => (x === want[i]?.[k] ? null : `row ${i} ${want[0][k]}: ${JSON.stringify(x)}`))).filter(Boolean);
    quiet('83. a CSV has one row for each message the window counts, and a message =1+1 is text in it', r.count === 4 && rows.length === 5 && !off.length && r.all.text.startsWith('\ufeffsent_at,') && /;?charset=utf-8/.test(r.all.type)
      && r.all.name === '=alpha_2026-03-28_2026-03-30.csv' && /^The browser saves 4 messages as /.test(r.said), [off.slice(0, 4), r.count, r.all.name, r.all.type, r.said]);
    // Excel in many countries splits lines at semicolons, where quotes in the middle of a cell mean nothing
    const loose = r.all.text.slice(1).split(/[\r\n;]/).map((s) => s.replace(/^"+/, '')).filter((s) => /^[=+\-@\t]/.test(s));
    quiet('84. no formula starts a cell also where a spreadsheet splits at semicolons and lines, and the window speaks of the apostrophe', !loose.length && /apostrophe .* semicolon/.test(r.note), [loose, r.note.slice(-300)]);
    const bare = csvRows(r.bare.text.slice(1));
    quiet('85. with file names and reactions off, a CSV holds neither, and it never holds a path or an address of a file', bare.length === 5 && bare.slice(1).every((row) => row[7] === '' && row[8] === '') && !/plan|logo|tada/.test(r.bare.text)
      && !/attachments|slack-file|F1_/.test(r.all.text + r.bare.text), bare.map((row) => [row[4], row[7], row[8]]));
  } finally { await page.close(); }

  page = await open(pathToFileURL(path.join(work, 'sheet-plan', 'viewer.html')).href, 'UTC');
  try {
    const r = await page.evaluate(`(async () => {
      const out = [];
      for (const [filters, ticks] of [[{}, {}], [{ q: 'zebra' }, { 'sh-only': true }], [{ from: '2026-04-02', to: '2026-04-02' }, {}], [{}, { 'sh-gone': false }]]) {
        document.getElementById('reset').click();
        for (const [id, v] of Object.entries(filters)) { document.getElementById(id).value = v; document.getElementById(id).dispatchEvent(new Event(id === 'q' ? 'input' : 'change')); }
        await new Promise((r) => setTimeout(r, 260));
        const shared = await window.__share(ticks, true);
        out.push({ count: shared.count, csv: (await window.__save('sh-csv')).text });
        document.getElementById('sh-close').click();
      }
      return out;
    })()`, 30000);
    const rows = r.map((s) => csvRows(s.csv.slice(1)).slice(1));
    quiet('86. with filters and ticks too, a CSV has as many rows as the window counts, replies with the time their thread started', r.every((s, i) => s.count > 0 && rows[i].length === s.count) && JSON.stringify(r.map((s) => s.count)) === '[11,3,6,9]'
      && rows[2].filter((row) => row[5] === 'yes' && row[6] === '2026-03-03 10:00').length > 0 && rows[0].some((row) => row[5] === 'yes' && row[6] === '2026-03-20 09:00'), [r.map((s) => s.count), rows.map((x) => x.length), rows[0].map((row) => row[6])]);
  } finally { await page.close(); }
};
// A conversation's name in the name of a saved file: what Windows does not allow, what it keeps for itself, and a very long one
const fileNames = async () => {
  const labels = ['#a<b>:"c/d\\e|f?g*', '#CON', 'con.notes', `#${'long name '.repeat(60)}`], data = only(labels.map((_, c) => ({ ...at('2026-03-03T10:00:00Z'), c })));
  data.conversations = labels.map((label, i) => ({ id: `C${i}`, label, type: 'channel' }));
  build([{ archive: path.join(work, 'names'), data }]);
  const page = await open(pathToFileURL(path.join(work, 'names', 'viewer.html')).href, 'UTC');
  try {
    const names = await page.evaluate(`(async () => {
      const out = [];
      for (const label of ${JSON.stringify(labels)}) {
        [...document.querySelectorAll('#convList .crow')].find((b) => b.querySelector('b').textContent === label.replace(/^#/, '')).click();
        document.getElementById('shareBtn').click();
        out.push((await window.__save('sh-csv')).name);
        document.getElementById('sh-close').click();
      }
      return out;
    })()`);
    const tail = '_2026-03-03_2026-03-03.csv';
    quiet('87. the name of a saved file holds nothing that Windows refuses, whatever the conversation is called', JSON.stringify(names.slice(0, 3)) === JSON.stringify([`a_b_c_d_e_f_g_${tail}`, `CON${tail}`, `_con.notes${tail}`])
      && names[3].startsWith('long name long name ') && names[3].endsWith(tail) && names[3].length <= 120 + tail.length, names);
  } finally { await page.close(); }
};

// The web page: one file that is read without the viewer, so it is opened here as the person who gets it would
const webPage = async () => {
  const archive = path.join(work, 'web');
  build([{ archive, data: printed() }]);
  const viewer = await open(pathToFileURL(path.join(archive, 'viewer.html')).href, 'UTC');
  let shared;
  try {
    shared = await viewer.evaluate(`(async () => ({ ...await window.__share({ 'sh-reacts': true }, true), file: await window.__save('sh-web') }))()`);
  } finally { await viewer.close(); }
  const { name, type, text } = shared.file, file = path.join(work, 'web-page.html');
  put(file, text);
  quiet('88. a share can be saved as a web page that says what Copy says, message for message, with pictures and files as names', name === 'alpha_2026-03-03_2026-05-02.html' && type.startsWith('text/html')
    && text.startsWith('<!DOCTYPE html>') && shared.html.length > 500 && text.includes(shared.html) && inHtml(text) === shared.count && shared.count === 12 && text.includes('📎 here #1.png') && !/<script|<img|attachments|slack-file|F1 /i.test(text)
    && /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">/.test(text), [name, type, shared.count, inHtml(text), text.slice(0, 300)]);
  const seen = [];
  for (const url of [pathToFileURL(file).href, pathToFileURL(stripPolicy(file)).href]) {
    const page = await open(url, 'UTC', ['Network']);
    try {
      seen.push({ ...await page.evaluate(`(() => { const of = (q) => getComputedStyle(document.querySelector(q)); return { pwned: window.__pwned || 0, scripts: document.scripts.length, csp: window.__csp,
        shown: document.body.innerText, heading: of('h2').fontSize, day: of('h3').borderBottomStyle, inside: of('body').paddingLeft, title: document.title, wide: document.documentElement.scrollWidth <= innerWidth }; })()`),
        requests: page.log.requests.filter((u) => u !== url), errors: [...page.log.errors, ...page.log.exceptions] });
    } finally { await page.close(); }
  }
  quiet('89. the web page asks for nothing, runs nothing and is laid out as in print', seen.every((s) => !s.pwned && !s.scripts && !s.requests.length && !s.errors.length && !s.csp.length && s.shown.includes('the question') && s.shown.includes('a [plan].pdf')
    && s.heading === '20px' && s.day === 'solid' && parseFloat(s.inside) > 40 && s.title === '#alpha' && s.wide), seen.map((s) => ({ ...s, shown: s.shown.slice(0, 80) })));
};

// JSON for other programs: names filled in, times with their offset, and nothing that says where anything is
const jsonFile = async () => {
  const archive = path.join(work, 'sheet'), data = sheet();
  let page = await open(pathToFileURL(path.join(archive, 'viewer.html')).href, 'Europe/London');
  let file;
  try {
    file = await page.evaluate(`(async () => { await window.__share({ 'sh-reacts': true }, true); return window.__save('sh-json'); })()`);
  } finally { await page.close(); }
  let got = {};
  try { got = JSON.parse(file.text); } catch (e) { /* the check says so */ }
  const [a, b, c, e] = got.messages || [], start = '2026-03-28T12:00:00+00:00';
  quiet('90. a share can be saved as JSON with names filled in, times with their offset and their message stamp, and parts as parts', file.name === '=alpha_2026-03-28_2026-03-30.json' && file.type.startsWith('application/json')
    && got.format === 'chat-export-selection' && got.format_version === 1 && got.message_count === 4 && got.messages.length === 4 && got.conversation.name === '=alpha' && got.time_zone === 'Europe/London'
    && a.ts === data.messages[0].t && a.message_id === `C1-${a.ts}` && a.sent_at === start && a.author === '@Ada' && a.text === '=1+1' && a.is_reply === false && a.thread_started === start && JSON.stringify(a.reactions) === '[{"name":"+1","count":3},{"name":"tada","count":1}]'
    && b.is_reply === true && b.thread_started === start && b.edited === true && b.text === data.messages[1].x.replace('\r', '') && JSON.stringify(b.marks) === '["from another company"]'
    && c.sent_at === '2026-03-30T13:00:00+01:00' && c.text === '@Bea said here | there (https://x.test/a) & <b> May 1 | noon' && c.thread_started === '' && c.possibly_deleted === true && JSON.stringify(c.files) === '["-plan; =x.pdf","logo.png"]'
    && e.text === '' && JSON.stringify(e.parts.map((p) => [p.kind, p.channel, p.footer])) === '[["preview","","#foot"],["forward","#team",""],["forward","","Posted in #team"]]' && e.parts[0].kind === 'preview' && e.parts[0].title === '@title | Site' && e.parts[0].link === 'https://x.test/p' && e.parts[0].text === '=in a preview' && e.parts[0].from === '+example' && e.parts[0].files[0] === '@Bea.txt' && e.parts[0].buttons[0] === 'R&D'
    && !/attachments|slack-file|F1_|@example\.com/.test(file.text), [file.name, file.type, file.text.slice(0, 1500)]);

  // the same choices in every format: one count, and the same words about what was left out
  page = await open(pathToFileURL(path.join(work, 'sheet-plan', 'viewer.html')).href, 'UTC');
  try {
    const r = await page.evaluate(`(async () => {
      const out = [];
      for (const [filters, ticks] of [[{}, {}], [{ q: 'zebra' }, { 'sh-only': true }], [{ from: '2026-04-02', to: '2026-04-02' }, {}], [{}, { 'sh-gone': false, 'sh-files': false }]]) {
        document.getElementById('reset').click();
        for (const [id, v] of Object.entries(filters)) { document.getElementById(id).value = v; document.getElementById(id).dispatchEvent(new Event(id === 'q' ? 'input' : 'change')); }
        await new Promise((r) => setTimeout(r, 260));
        const shared = await window.__share(ticks, true);
        out.push({ ...shared, csv: (await window.__save('sh-csv')).text, web: (await window.__save('sh-web')).text, json: (await window.__save('sh-json')).text });
        document.getElementById('sh-close').click();
      }
      return out;
    })()`, 30000);
    const counts = r.map((s) => [s.count, cutUp(s.md).length, inHtml(s.html), csvRows(s.csv.slice(1)).length - 1, inHtml(s.web), JSON.parse(s.json).messages.length]);
    const gaps = JSON.parse(r[2].json).messages.map((m) => m.thread_note).filter(Boolean);
    quiet('91. every format reports the count of the window, and the web page and the JSON say what was left out', JSON.stringify(counts) === JSON.stringify([11, 3, 6, 9].map((n) => Array(6).fill(n)))
      && /2 messages possibly deleted in Slack were left out\. 2 file names were left out\./.test(JSON.parse(r[3].json).notes[1]) && JSON.parse(r[3].json).left_out.possibly_deleted === 2 && r[3].web.includes('2 file names were left out.') && !/plan|notes\.txt/.test(r[3].json + r[3].web + r[3].csv)
      && gaps.includes('(the thread started on 3 March 2026, outside these dates)'), [counts, gaps]);
  } finally { await page.close(); }

  // and merge.py does not take it back, whatever it is called
  const inbox = path.join(work, 'shared-back'), back = path.join(work, 'shared-back-archive'), names = [file.name || 'none.json', 'chatexport_copy.json'];
  for (const name of names) put(path.join(inbox, name), file.text);
  const said = execFileSync(PYTHON, [path.join(TOOL, 'merge.py'), '--inbox', inbox, '--archive', back, '--move'], { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
  quiet('92. merge.py refuses a saved JSON, says why, and leaves it where it is', names.every((name) => said.includes(`skip ${name}: it is a copy made with Share in the viewer`) && existsSync(path.join(inbox, name))) && /Archive .*: 0 conversations, 0 captures imported/.test(said), said);
};

// An app can show a picture by its address in Slack. A share gives its title, and never that address
const fileAddresses = async () => {
  const files = ['https://files.slack.com/files-pri/T1-F1/plan.png', 'https://FILES-edge.Slack.com/T1/F1', 'https://team.slack.com:8443/files/U1/F1/plan.png?a=1', 'https://slack-files.com/T1-F1-0a1b'];
  const others = ['https://team.slack.com/archives/C1/p1774699200000100', 'https://x.test/files/slack.com', 'https://notslack.com/files/plan.png'];
  const links = [...files, ...others], archive = path.join(work, 'addresses');
  build([{ archive, data: only([at('2026-03-03T10:00:00Z', 'see', { a: links.map((l, i) => ({ k: i % 2 ? 'preview' : 'app', t: `title ${i}`, l })) })]) }]);
  const page = await open(pathToFileURL(path.join(archive, 'viewer.html')).href, 'UTC');
  try {
    const r = await page.evaluate(`(async () => {
      const out = { shown: [...document.querySelectorAll('#transcript .att a')].map((a) => a.getAttribute('href')), sent: [] };
      for (const on of [true, false]) {
        const { md, html, words } = await window.__share({ 'sh-files': on }, true); out.words = words;
        const texts = { md, html, print: (await window.__print()) && document.getElementById('print').innerHTML };
        window.dispatchEvent(new Event('afterprint'));
        for (const id of ['sh-csv', 'sh-web', 'sh-json']) texts[id] = (await window.__save(id)).text;
        document.getElementById('sh-close').click();
        out.sent.push(texts);
      }
      return out;
    })()`, 30000);
    const wrong = r.sent.flatMap((texts, i) => Object.entries(texts).flatMap(([format, text]) => [/F1/.test(text) && 'an address of a file', !links.every((_, k) => String(text).includes(`title ${k}`)) && 'a title is missing',
      !others.every((l) => String(text).includes(l)) && 'another link is missing',
      format !== 'sh-csv' && !String(text).includes('4 links to files in Slack were left out.') && 'nothing says that links are missing'].filter(Boolean).map((what) => `${format}, file names ${i ? 'off' : 'on'}: ${what}`)));
    quiet('93. no format gives the address of a file in Slack, also of a picture that an app shows, the window says so, and other links stay', !wrong.length && r.words.includes('4 links to files in Slack were left out.') && r.sent.every((texts) => Object.keys(texts).length === 6) && JSON.stringify(r.shown) === JSON.stringify(links), [wrong, r.words, r.shown]);
  } finally { await page.close(); }
};

// ---------------------------------------------------------------- the policy
const policy = async () => {
  const hits = [];
  const server = http.createServer((q, r) => { hits.push(q.url); r.writeHead(200, { 'Access-Control-Allow-Origin': '*' }); r.end('x'); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const at = `http://127.0.0.1:${server.address().port}`;
  build([{ archive: path.join(work, 'policy'), data: base() }]);
  const file = path.join(work, 'policy', 'viewer.html');
  const html = readFileSync(file, 'utf8');
  const meta = (html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]*)"/) || [])[1] || '';
  check('12. the viewer has a policy that allows only its own script, by hash', /default-src 'none'/.test(meta) && /script-src 'sha256-[A-Za-z0-9+/=]+'(;|$)/.test(meta)
    && /base-uri 'none'/.test(meta) && /form-action 'none'/.test(meta), meta.slice(0, 80) || 'no policy');
  const page = await open(pathToFileURL(file).href);
  try {
    await page.evaluate(`(async () => {
      const at = ${JSON.stringify(at)}, add = (html) => document.body.insertAdjacentHTML('beforeend', html);
      add('<img src=x onerror="window.__pwned=1">'); add('<img src="' + at + '/img">'); add('<iframe name="f" src="' + at + '/frame"></iframe>');
      add('<form action="' + at + '/form" target="f" method="post"><button></button></form>'); document.querySelector('form button').click();
      const s = document.createElement('script'); s.textContent = 'window.__pwned = 2'; document.body.append(s);
      await fetch(at + '/fetch').catch(() => {});
      navigator.sendBeacon(at + '/beacon', 'x');
      const css = document.createElement('link'); css.rel = 'stylesheet'; css.href = at + '/css'; document.head.append(css);
      await new Promise((r) => setTimeout(r, 500));
      return true;
    })()`);
    check('13. the policy stops added script and every network request', !(await page.evaluate('window.__pwned || 0')) && !hits.length, hits.join(', ') || (await page.evaluate('String(window.__pwned || "0 requests")')));
  } finally { await page.close(); server.close(); server.closeAllConnections(); }
};

// ---------------------------------------------------------------- the merge page
const mergePage = async () => {
  const tool = path.join(work, 'tool'), inbox = path.join(work, 'ui-inbox');
  for (const f of ['merge.py', 'merge_ui.py', 'viewer-template.html']) cpSync(path.join(TOOL, f), path.join(tool, f)); // its settings are saved next to it
  put(path.join(inbox, 'chatexport_a&b_C1.json'), capture((c) => {
    c.directory.conversations.C1.label = MARK; c.capture.status = MARK; c.capture.range.mode = 'constructor';
  }));
  put(path.join(inbox, 'chatexport-files_left & over.zip'), 'x');
  put(path.join(inbox, "chatexport_bad & 'name'.json"), '{');
  const server = spawn(PYTHON, [path.join(tool, 'merge_ui.py'), '--no-browser', '--inbox', inbox, '--archive', path.join(work, 'ui-archive')], { env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }, stdio: ['ignore', 'pipe', 'ignore'] });
  let page;
  try {
    const url = await new Promise((done, no) => {
      let said = '';
      server.stdout.on('data', (d) => { said += d; const m = said.match(/http:\/\/127\.0\.0\.1:\d+\/\?key=[\w-]+/); if (m) done(m[0]); });
      setTimeout(() => no(new Error('merge_ui.py printed no address')), 15000);
    });
    const got = await fetch(url), csp = got.headers.get('content-security-policy') || '';
    await got.text(); // left unread, a long page can stop Node when the server closes the connection
    check('14. the merge page sends a policy and refuses to be framed', /default-src 'none'/.test(csp) && /script-src 'sha256-/.test(csp) && /frame-ancestors 'none'/.test(csp) && /base-uri 'none'/.test(csp), csp.slice(0, 80) || 'no policy');
    page = await open(url);
    const r = await page.evaluate(`(async () => {
      const tick = () => new Promise((r) => setTimeout(r, 100));
      for (let k = 0; k < 80 && !document.querySelector('#waiting table'); k++) await tick();
      document.getElementById('merge').click();
      for (let k = 0; k < 100 && !document.querySelector('#result .note'); k++) await tick();
      document.querySelectorAll('details').forEach((d) => { d.open = true; });
      return { pwned: window.__pwned || 0, injected: document.querySelectorAll('[data-pwn]').length, rows: document.querySelectorAll('#result table tr').length,
        done: document.querySelector('#result .note')?.textContent || '', csp: window.__csp };
    })()`, 30000);
    const wrong = [...page.log.exceptions, ...page.log.errors, ...r.csp];
    check('15. the merge page shows hostile names as text, merges, and reports no error', !r.pwned && !r.injected && r.rows === 2 && /^Done/.test(r.done) && !wrong.length, wrong.slice(0, 2).join('; ') || r.done.slice(0, 60));

    // a later save without one of the messages, naming a file that has not arrived
    const who = (c) => { c.capture.workspace = { team_id: 'T1' }; c.capture.captured_by = { user_id: 'U1' }; c.directory.conversations.C1.label = 'later'; };
    const save = (id, day, change) => put(path.join(inbox, `chatexport_${id}_C1.json`), capture((c) => {
      who(c); c.capture.id = id; c.capture.started_at = c.capture.finished_at = `2026-09-${day}T00:00:00.000Z`; change(c);
    }));
    save('cap-2', 11, () => {});
    save('cap-3', 12, (c) => { c.messages = c.messages.slice(0, 1); c.files = [{ file_id: 'F1', name: 'far.bin', message_ts: c.messages[0].ts, downloaded_as: 'chatexport-file_cap-3_F1_far.bin' }]; });
    const again = await page.evaluate(`(async () => {
      const tick = () => new Promise((r) => setTimeout(r, 100));
      document.getElementById('result').innerHTML = '';
      document.getElementById('merge').click();
      for (let k = 0; k < 100 && !document.querySelector('#result .note'); k++) await tick();
      return [...document.querySelectorAll('#result .note, #result table tr')].map((e) => e.textContent);
    })()`, 30000);
    const skip = again.find((t) => t.startsWith('Skipped (')) || '';
    check('99. the merge page names what it skipped, and why, on the page itself', skip.includes("chatexport_bad & 'name'.json: not valid JSON"), skip.slice(0, 80) || again.join(' | ').slice(0, 120));
    const rowOf = (id) => again.find((t) => t.includes(`chatexport_${id}_C1.json`) && !/^(Done|Skipped)/.test(t)) || '';
    check('100. a row says how many messages were not seen and how many files are not here yet', /1 earlier message not seen in this save, 1 file not here yet/.test(rowOf('cap-3')) && rowOf('cap-2') && !/not seen|not here/.test(rowOf('cap-2')), rowOf('cap-3').slice(0, 160) || again.join(' | ').slice(-200));
    // nothing left to merge but the file that cannot be read
    const last = await page.evaluate(`(async () => {
      const tick = () => new Promise((r) => setTimeout(r, 100));
      document.getElementById('result').innerHTML = '';
      document.getElementById('merge').click();
      for (let k = 0; k < 100 && !document.querySelector('#result .note'); k++) await tick();
      return [...document.querySelectorAll('#result .note')].map((e) => e.textContent);
    })()`, 30000);
    check('101. with only a skipped file left, the page does not say that all is done', /^Nothing was merged/.test(last[0]) && (last[1] || '').includes("chatexport_bad & 'name'.json"), last.join(' | ').slice(0, 160));
    // the missing file arrives
    put(path.join(inbox, 'chatexport-file_cap-3_F1_far.bin'), 'x');
    const late = await page.evaluate(`(async () => {
      const tick = () => new Promise((r) => setTimeout(r, 100));
      document.getElementById('result').innerHTML = '';
      document.getElementById('merge').click();
      for (let k = 0; k < 100 && !document.querySelector('#result .note'); k++) await tick();
      return document.querySelector('#result .note')?.textContent || '';
    })()`, 30000);
    check('102. the merge page says that a file that arrived late was added', /^Done\. Attachments that arrived late were added\./.test(late) && late.includes('chatexport_cap-3_C1.json: attachments added late'), late.slice(0, 160));
    // a record of the archive is cut off
    writeFileSync(path.join(work, 'ui-archive', 'history.json'), '{"runs": [');
    const damaged = await page.evaluate(`(async () => {
      const tick = () => new Promise((r) => setTimeout(r, 100)), notes = (id) => [...document.querySelectorAll('#' + id + ' .note')].map((e) => e.textContent).join(' | ');
      document.getElementById('refresh').click();
      for (let k = 0; k < 100 && !/damaged/.test(notes('waiting')); k++) await tick();
      const before = notes('waiting');
      document.getElementById('result').innerHTML = '';
      document.getElementById('merge').click();
      for (let k = 0; k < 100 && (!notes('result') || /damaged/.test(notes('waiting'))); k++) await tick();
      return { before, result: notes('result'), after: notes('waiting') };
    })()`, 30000);
    check('103. the merge page says that a record of the archive is damaged, and what a merge made of it', /^A record of the archive is damaged: history\.json\. /.test(damaged.before)
      && damaged.result.includes('The history of merges (history.json) was damaged. It was rebuilt from 3 saved captures; the damaged file is kept as history.json.damaged-1.') && !damaged.after, JSON.stringify(damaged).slice(0, 300));
    // a save from before all of them, with a message that they no longer found
    save('cap-0', 10, (c) => { c.messages.push({ ...c.messages[1], ts: ts(2), text: 'deleted later' }); });
    const older = await page.evaluate(`(async () => {
      const tick = () => new Promise((r) => setTimeout(r, 100));
      document.getElementById('result').innerHTML = '';
      document.getElementById('merge').click();
      for (let k = 0; k < 100 && !document.querySelector('#result .note'); k++) await tick();
      return [...document.querySelectorAll('#result table tr')].map((e) => e.textContent).find((t) => t.includes('chatexport_cap-0_C1.json')) || '';
    })()`, 30000);
    check('104. a row says how many messages of an older save a newer one no longer found', /json1 message not seen in a newer save1/.test(older), older.slice(0, 160));
    // leave a conversation out of the files for AI assistants, on the page
    const ai = (name) => readFileSync(path.join(work, 'ui-archive', name), 'utf8');
    const had = /\| C1 \|/.test(ai('all-conversations.md'));
    const chosen = await page.evaluate(`(async () => {
      const tick = () => new Promise((r) => setTimeout(r, 100)), by = (id) => document.getElementById(id);
      for (let k = 0; k < 80 && !by('ai-save'); k++) await tick();
      const one = document.querySelector('[data-ai="C1"]'), before = one.checked;
      one.click();
      const days = by('ai-days'); days.value = '7'; days.dispatchEvent(new Event('input'));
      const unsaved = by('ai-said').textContent;
      by('ai-save').click();
      for (let k = 0; k < 100 && !/^Saved/.test(by('ai-said')?.textContent || ''); k++) await tick();
      return { before, unsaved, said: by('ai-said').textContent, count: by('ai-count').textContent, after: document.querySelector('[data-ai="C1"]').checked,
        page: by('ai').textContent, csp: window.__csp };
    })()`, 30000);
    check('94. what the merge page leaves out of the files for AI assistants is out of them at once', had && chosen.before && !chosen.after && chosen.unsaved === 'Not saved yet.'
      && chosen.said === 'Saved. The two files were written again.' && chosen.count === 'Conversations (0 of 1 go in)' && /every conversation\.md and the viewer still hold everything/.test(chosen.page)
      && !/\| C1 \|/.test(ai('all-conversations.md')) && /1 conversation was left out by choice/.test(ai('all-conversations.md')) && /the 7 days before/.test(ai('recent-conversations.md')) && !chosen.csp.length, JSON.stringify(chosen).slice(0, 200));
    // the answer to an earlier look at the archive comes after a choice was saved: it still holds the choice from before
    const crossed = await page.evaluate(`(async () => {
      const tick = () => new Promise((r) => setTimeout(r, 100)), by = (id) => document.getElementById(id), real = window.fetch;
      let free, answered = false, first = true;
      const held = new Promise((r) => { free = r; });
      window.fetch = async (url, o) => { const mine = first && /status/.test(url); if (mine) first = false; const r = await real(url, o); if (mine) { answered = true; await held; } return r; };
      by('refresh').click();
      for (let k = 0; k < 100 && !answered; k++) await tick();
      document.querySelector('[data-ai="C1"]').click(); by('ai-save').click();
      for (let k = 0; k < 100 && !/^Saved/.test(by('ai-said').textContent); k++) await tick();
      for (let k = 0; k < 5; k++) await tick();
      const saved = by('ai-count').textContent;
      free(); for (let k = 0; k < 5; k++) await tick();
      window.fetch = real;
      return { answered, saved, then: by('ai-count').textContent, ticked: document.querySelector('[data-ai="C1"]').checked };
    })()`, 30000);
    check('105. an answer from before a saved choice does not bring the old choice back onto the merge page', crossed.answered && crossed.saved === 'Conversations (1 of 1 go in)' && crossed.then === crossed.saved && crossed.ticked, JSON.stringify(crossed));
    // a save made by a newer extension than the scripts
    save('cap-4', 13, (c) => { c.capture.tool_version = '99.0.0'; });
    const newer = await page.evaluate(`(async () => {
      const tick = () => new Promise((r) => setTimeout(r, 100));
      document.getElementById('result').innerHTML = '';
      document.getElementById('merge').click();
      for (let k = 0; k < 100 && !document.querySelector('#result .note'); k++) await tick();
      return [...document.querySelectorAll('#result .note')].map((e) => e.textContent);
    })()`, 30000);
    check('95. the merge page says once that the extension is newer than the merge scripts', /^Done\. 1 capture merged\./.test(newer[0])
      && newer.filter((t) => /^The extension is newer than the merge scripts: it is version 99\.0\.0, they are version [\d.]+\. Update the merge scripts\.$/.test(t)).length === 1, newer.join(' | ').slice(0, 200));
    // the saved choice gets damaged: the ticks the page then shows are not what was chosen
    const choiceFile = path.join(work, 'ui-archive', 'ai-files-choice.json');
    writeFileSync(choiceFile, '{half');
    const broken = await page.evaluate(`(async () => {
      const tick = () => new Promise((r) => setTimeout(r, 100)), by = (id) => document.getElementById(id);
      by('refresh').click();
      for (let k = 0; k < 100 && !document.querySelector('#ai .note'); k++) await tick();
      return { note: document.querySelector('#ai .note')?.textContent || '', said: by('ai-said').textContent };
    })()`, 30000);
    check('96. the merge page says that the ticks beside a damaged choice are not the earlier choice', /What is ticked here is not what you chose before/.test(broken.note)
      && /Untick again what must stay out/.test(broken.note) && !/Saved/.test(broken.said), JSON.stringify(broken).slice(0, 200));
    // a change made while a save waits, as it does while an automatic merge holds the archive
    writeFileSync(choiceFile, JSON.stringify({ format_version: 1, leave_out_direct: false, leave_out: [], recent_days: 30 }));
    const holder = spawn(PYTHON, ['-c', 'import sys\nsys.path.insert(0, sys.argv[1])\nimport merge\nwith merge.archive_lock(sys.argv[2]):\n    print("held", flush=True)\n    sys.stdin.read()',
      tool, path.join(work, 'ui-archive')], { env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }, stdio: ['pipe', 'pipe', 'inherit'] });
    let pending;
    try {
      await new Promise((done, no) => { holder.stdout.once('data', done); setTimeout(() => no(new Error('the archive was not locked')), 15000); });
      pending = await page.evaluate(`(async () => {
        const tick = () => new Promise((r) => setTimeout(r, 100)), by = (id) => document.getElementById(id);
        by('refresh').click();
        for (let k = 0; k < 100 && document.querySelector('#ai .note'); k++) await tick();
        document.querySelector('[data-ai="C1"]').click();
        window.__button = by('ai-save');
        window.__button.click();
        for (let k = 0; k < 5; k++) await tick();
        by('ai-days').value = '9'; by('ai-days').dispatchEvent(new Event('input'));
        return { waiting: by('ai-save') === window.__button && window.__button.disabled };
      })()`, 30000);
    } finally { holder.stdin.end(); }
    const after = await page.evaluate(`(async () => {
      const tick = () => new Promise((r) => setTimeout(r, 100)), by = (id) => document.getElementById(id);
      for (let k = 0; k < 150 && by('ai-save') === window.__button; k++) await tick();
      return { days: by('ai-days').value, said: by('ai-said').textContent, ticked: document.querySelector('[data-ai="C1"]').checked };
    })()`, 30000);
    check('97. a change made while a save waits stays on the merge page, marked as not saved', pending.waiting && after.days === '9' && after.said === 'Not saved yet.' && !after.ticked
      && /"recent_days": 30/.test(ai('ai-files-choice.json')), JSON.stringify([pending, after]));
    // save that change too, then let another tab save something else under this one
    const press = () => page.evaluate(`(async () => {
      const tick = () => new Promise((r) => setTimeout(r, 100)), by = (id) => document.getElementById(id), button = by('ai-save'), alerts = [];
      window.alert = (m) => alerts.push(m);
      button.click();
      for (let k = 0; k < 100 && by('ai-save') === button; k++) await tick();
      return { alerts, days: by('ai-days').value, said: by('ai-said').textContent };
    })()`, 30000);
    const next = await press();
    writeFileSync(choiceFile, JSON.stringify({ format_version: 1, leave_out_direct: true, leave_out: [], recent_days: 30 }));
    await page.evaluate(`(() => { const days = document.getElementById('ai-days'); days.value = '5'; days.dispatchEvent(new Event('input')); })()`);
    const stale = await press();
    check('98. a choice saved in another tab is not undone, and the merge page then shows it', !next.alerts.length && next.said === 'Saved. The two files were written again.' && next.days === '9'
      && /changed in another tab or window/.test(stale.alerts[0] || '') && stale.days === '30' && stale.said === '' && /"leave_out_direct": ?true/.test(ai('ai-files-choice.json')), JSON.stringify([next, stale]));
  } finally { await page?.close(); server.kill(); }
};

try {
  for (const part of { pages: [normal, coverageBars, policy, mergePage, clockChanges, longText, savedPages, linkEntities, searches, broadcasts, appContent, zoneNamed, () => sharedWhole(path.join(work, 'archive')), sameText, shareChoices, threadShares, printing, goneSetting, shareActions, csvFile, fileNames, webPage, jsonFile, fileAddresses], captures: [hostileCaptures], data: [hostileData] }[process.env.PART]) {
    try { await part(); } catch (e) { console.log('FAILED:', e.message); results.push(false); }
  }
} finally {
  await closeBrowser(chrome, profile);
  try { execFileSync(process.execPath, ['-e', 'require("fs").rmSync(process.argv[1], { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })', work]); } catch { console.log(`note: left ${work} behind`); }
}
const failed = results.filter((r) => !r).length;
console.log(failed ? `${failed} check(s) failed` : `All ${results.length} checks passed`);
process.exit(failed ? 1 : 0);
