// Checks the viewer in a real browser: it works on normal data, and nothing in an archive can run script in it.
//
//   node tests/test_viewer.mjs      (from the tool folder; needs Node 18+, Python 3 and Google Chrome; under a minute)
//
// The first part merges the Fernwood Labs captures and reads the viewer from a file:// address. The second part
// puts a script payload into one field at a time, first in captures that go through merge.py, then in the data
// write_viewer is handed, and opens each page with its content security policy removed, so that the escaping is
// tested by itself. The last part checks the policy and the merge page. All data is made up.
// TOOL_DIR=<folder> checks another copy of merge.py, merge_ui.py and viewer-template.html.
// The checks run in three parts side by side, each with its own browser. PART=pages, captures or data runs one.
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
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
real, failed = merge.viewer_data, {}
for i, job in enumerate(json.loads(Path(sys.argv[2]).read_text(encoding="utf-8"))):
    archive = Path(job["archive"])
    out = io.StringIO()
    try:
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            if "data" in job:
                archive.mkdir(parents=True, exist_ok=True)
                merge.viewer_data = lambda *a: job["data"]
                merge.write_viewer(archive, {}, [])
            else:
                merge.viewer_data = real
                for inbox in job["inboxes"]:
                    merge.main(["--inbox", inbox, "--archive", str(archive), *job.get("more", [])])
    except BaseException as e:  # a hostile capture may stop merge.py after the viewer is written
        failed[i] = repr(e)
print(json.dumps(failed))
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
});

// What the page is watched for, added before its own script runs
const WATCH = `window.__csp = []; document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(e.violatedDirective + ' ' + e.blockedURI), true);`;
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
const open = async (url, zone) => {
  const { targetId, sid } = await blankTab();
  const log = { errors: [], exceptions: [] };
  events.set(sid, log);
  for (const d of ['Log', 'Page']) await send(`${d}.enable`, {}, sid);
  if (zone) await send('Emulation.setTimezoneOverride', { timezoneId: zone }, sid);
  await send('Page.addScriptToEvaluateOnNewDocument', { source: WATCH + SCAN }, sid);
  const loaded = new Promise((r) => loads.set(sid, r));
  await send('Page.navigate', { url }, sid);
  await Promise.race([loaded, sleep(8000)]);
  const evaluate = async (expression, ms = 8000) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sid, ms);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description?.split('\n')[0] || r.exceptionDetails.text);
    return r.result.value;
  };
  return { evaluate, log, close: async () => { events.delete(sid); loads.delete(sid); await send('Target.closeTarget', { targetId }).catch(() => {}); } };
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
  } finally { await page.close(); }
};

// ---------------------------------------------------------------- hostile data
const MARK = `"'></title></style></textarea></script><img data-pwn src=x onerror="window.__pwned=1">`;
const TEXT = [MARK, 'constructor', '__proto__'];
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
      re: [['tada', 2], ['custom', 1]] },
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
      counts: { messages: 5, reread_messages: 1, replies: 2, files_downloaded: 2, api_calls: 3 }, attachments_dir: 'conversations/a_C1/attachments/', markdown: 'conversations/a_C1/conversation.md', messages_json: 'conversations/a_C1/messages.json' },
    { id: 'b', status: 'partial', partial_reason: 'stopped', finished_at: '2026-09-11T00:00:00Z', started_at: '2026-09-11T00:00:00Z', target: { kind: 'thread', channel: 'C1' }, range: { mode: 'dates', oldest: ts(0), latest: ts(5) }, counts: {}, msg_min_ts: T, msg_max_ts: T + 5 },
    { id: 'c', status: 'cancelled', finished_at: '2026-09-12T00:00:00Z', started_at: '2026-09-12T00:00:00Z', target: { kind: 'conversation', channel: 'G1' }, range: { mode: 'all' }, counts: { files_downloaded: 1 }, attachments_dir: 'conversations/g_G1/attachments/' },
  ],
});

// field name, where it is in the data, the values to try
const FIELDS = [
  ['generated_at', 'generated_at', TIME], ['tool_version', 'tool_version', TEXT],
  ['conversation id', 'conversations.0.id', TEXT], ['conversation label', 'conversations.0.label', TEXT], ['conversation type', 'conversations.0.type', TEXT],
  ['a person’s name', 'names.U1', TEXT],
  ['message conversation number', 'messages.0.c', [MARK, '0', 99, -1, 'constructor']], ['message time', 'messages.0.t', TIME], ['author id', 'messages.0.u', [...TEXT, `~${MARK}`, ['~']]],
  ['message text', 'messages.0.x', [MARK, `<javascript:window.__pwned=1|${MARK}>`, '<data:text/html,x|y>', '</relative|y>', `<https://example.com/"onmouseover="window.__pwned=1|y>`, `<@${MARK}> <#C|${MARK}> <!date^1|${MARK}> <!x|${MARK}>`, `\`${MARK}\` *${MARK}* :${MARK}:`, '<https://example.com/```|a> ```', 'hello <https://x.test/(*a*)|one> and <https://y.test/ style=position:fixed;inset:0 onmouseover=window.__pwned=1 z|two>']],
  ['reply parent', 'messages.1.p', TIME], ['reply time', 'messages.1.t', TIME], ['unsaved parent', 'messages.6.p', TIME], ['parent of a reply also sent to the channel', 'messages.2.b', TIME],
  ['reply count', 'messages.0.r', NUM], ['edited mark', 'messages.0.e', TEXT], ['version count', 'messages.0.v', NUM], ['not seen date', 'messages.0.d', TIME],
  ['message type', 'messages.0.s', TEXT], ['system message type', 'messages.4.s', TEXT], ['system message text', 'messages.4.x', [MARK, '']],
  ['file name', 'messages.0.f.0.0', TEXT], ['other file name', 'messages.0.f.1.0', TEXT], ['remote file name', 'messages.0.f.2.0', TEXT],
  ['picture path', 'messages.0.f.0.1', PATH], ['file path', 'messages.0.f.1.1', PATH], ['file size', 'messages.0.f.1.2', NUM], ['file type', 'messages.0.f.1.3', TEXT], ['file link', 'messages.0.f.2.4', LINK],
  ['reaction name', 'messages.0.re.0.0', [...TEXT, `tada::${MARK}`, 7]], ['reaction count', 'messages.0.re.0.1', NUM],
  ['file list', 'messages.0.f', [MARK, {}, [null], [MARK]]], ['reaction list', 'messages.0.re', [MARK, {}, [null], [MARK]]], ['one message', 'messages.1', [null, MARK]],
  ['run id', 'runs.0.id', TEXT], ['run status', 'runs.1.status', TEXT], ['partial reason', 'runs.1.partial_reason', TEXT], ['run start', 'runs.0.started_at', TIME], ['run end', 'runs.0.finished_at', TIME],
  ['run duration', 'runs.0.duration_ms', NUM], ['run kind', 'runs.0.target.kind', TEXT], ['run channel', 'runs.0.target.channel', TEXT], ['run range mode', 'runs.0.range.mode', TEXT],
  ['range start', 'runs.0.range.since', TIME], ['range oldest', 'runs.1.range.oldest', TIME], ['range latest', 'runs.1.range.latest', TIME],
  ...['messages', 'reread_messages', 'replies', 'files_downloaded', 'api_calls'].map((k) => [`run count of ${k}`, `runs.0.counts.${k}`, NUM]),
  ['run label', 'runs.0.label', TEXT], ['run file', 'runs.0.file', TEXT], ['first message time of a run', 'runs.1.msg_min_ts', TIME], ['last message time of a run', 'runs.1.msg_max_ts', TIME],
  ['capture link', 'runs.0.raw_path', PATH], ['attachments link', 'runs.0.attachments_dir', PATH], ['transcript link', 'runs.0.markdown', PATH], ['messages link', 'runs.0.messages_json', PATH],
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
    const r = await judge(path.join(jobs[i + 1].archive, 'viewer.html'), 3, c.where === 'messages.0.x' || /^messages\.0\.f\.\d\.0$/.test(c.where) ? 'a' : '');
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
    slow = took.length === many + 1 && took.every((ms) => ms < 1000) && found < 1000 ? '' : `${took.join(', ')} ms to open, ${found} ms to search`;
  } catch (e) { slow = e.message.slice(0, 100); } finally { await page?.close(); }
  check('18. messages of 200,000 characters open and are searched in under a second each', !slow, slow);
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
    const csp = (await fetch(url)).headers.get('content-security-policy') || '';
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
    check('27. the merge page names what it skipped, and why, on the page itself', skip.includes("chatexport_bad & 'name'.json: not valid JSON"), skip.slice(0, 80) || again.join(' | ').slice(0, 120));
    const rowOf = (id) => again.find((t) => t.includes(`chatexport_${id}_C1.json`) && !/^(Done|Skipped)/.test(t)) || '';
    check('28. a row says how many messages were not seen and how many files are not here yet', /1 earlier message not seen in this save, 1 file not here yet/.test(rowOf('cap-3')) && rowOf('cap-2') && !/not seen|not here/.test(rowOf('cap-2')), rowOf('cap-3').slice(0, 160) || again.join(' | ').slice(-200));
    // nothing left to merge but the file that cannot be read
    const last = await page.evaluate(`(async () => {
      const tick = () => new Promise((r) => setTimeout(r, 100));
      document.getElementById('result').innerHTML = '';
      document.getElementById('merge').click();
      for (let k = 0; k < 100 && !document.querySelector('#result .note'); k++) await tick();
      return [...document.querySelectorAll('#result .note')].map((e) => e.textContent);
    })()`, 30000);
    check('29. with only a skipped file left, the page does not say that all is done', /^Nothing was merged/.test(last[0]) && (last[1] || '').includes("chatexport_bad & 'name'.json"), last.join(' | ').slice(0, 160));
    // the missing file arrives
    put(path.join(inbox, 'chatexport-file_cap-3_F1_far.bin'), 'x');
    const late = await page.evaluate(`(async () => {
      const tick = () => new Promise((r) => setTimeout(r, 100));
      document.getElementById('result').innerHTML = '';
      document.getElementById('merge').click();
      for (let k = 0; k < 100 && !document.querySelector('#result .note'); k++) await tick();
      return document.querySelector('#result .note')?.textContent || '';
    })()`, 30000);
    check('30. the merge page says that a file that arrived late was added', /^Done\. Attachments that arrived late were added\./.test(late) && late.includes('chatexport_cap-3_C1.json: attachments added late'), late.slice(0, 160));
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
    check('31. the merge page says that a record of the archive is damaged, and what a merge made of it', /^A record of the archive is damaged: history\.json\. /.test(damaged.before)
      && damaged.result.includes('The history of merges (history.json) was damaged. It was rebuilt from 3 saved captures; the damaged file is kept as history.json.damaged-1.') && !damaged.after, JSON.stringify(damaged).slice(0, 300));
  } finally { await page?.close(); server.kill(); }
};

try {
  for (const part of { pages: [normal, policy, mergePage, clockChanges, longText, savedPages, linkEntities, searches, broadcasts, zoneNamed], captures: [hostileCaptures], data: [hostileData] }[process.env.PART]) {
    try { await part(); } catch (e) { console.log('FAILED:', e.message); results.push(false); }
  }
} finally {
  await closeBrowser(chrome, profile);
  try { execFileSync(process.execPath, ['-e', 'require("fs").rmSync(process.argv[1], { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })', work]); } catch { console.log(`note: left ${work} behind`); }
}
const failed = results.filter((r) => !r).length;
console.log(failed ? `${failed} check(s) failed` : `All ${results.length} checks passed`);
process.exit(failed ? 1 : 0);
