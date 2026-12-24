// Makes the frozen test captures in tests/fixtures/captures/ by driving the real panel against the mock.
//
//   node tests/make_captures.mjs            (from the tool folder; needs Node 18+ and Google Chrome)
//
// It starts the mock on port 8767, opens it in a throwaway headless Chrome profile, and uses the panel
// the way a person would:
//   round1/  every conversation, Everything, thread replies, all files
//   round2/  after POST /mock/advance: #product-launch again, Since last save
//            (the frozen round2 was made before 1.4.1; made again, it also reads the 14 days before the
//            last save, so the deletion is already flagged in round 2)
//   round3/  #product-launch again, Everything (so the message deleted by the advance is missed)
// Then run `python3 tests/test_merge.py --update` to refresh the expected results, and review the diff.
// Only needed when the workspace, the panel's capture format or the mock changes; the merge test
// itself reads the frozen files and needs neither Node nor Chrome.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = 8767;
const ORIGIN = `http://localhost:${PORT}`;
const FIXTURES = path.join(HERE, 'fixtures', 'captures');
const CHROME = process.env.CHROME || ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium']
  .find((p) => existsSync(p));
const ROUND1 = ['C0GENERAL', 'C0MOCK1', 'C0MOCK2', 'C0ENGBE', 'C0INCSYNC', 'C0DEPLOYS', 'C0RANDOM', 'D0MOCKIM', 'D0FORMER', 'G0MOCKMP',
  'C0SUPPORT', 'C0EXTMAPS', 'C0REVIEWS', 'C0OLD1X', 'D0SELFDM', 'D0SLACKBOT', 'G0MPCOPY'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!CHROME) { console.error('Google Chrome not found; set CHROME to its path.'); process.exit(1); }
const out = mkdtempSync(path.join(tmpdir(), 'sb-captures-'));
const mock = spawn('python3', [path.join(HERE, 'mock_slack_server.py'), String(PORT), '--out', out], { stdio: 'inherit' });
const profile = mkdtempSync(path.join(tmpdir(), 'sb-chrome-'));
const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-pipe', `--user-data-dir=${profile}`, '--no-first-run',
  '--no-default-browser-check', 'about:blank'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });

// DevTools protocol over the pipe
let id = 0, buf = '';
const waiting = new Map();
chrome.stdio[4].on('data', (d) => {
  buf += d.toString();
  let i;
  while ((i = buf.indexOf('\0')) >= 0) {
    const msg = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    if (msg.id && waiting.has(msg.id)) { waiting.get(msg.id)(msg); waiting.delete(msg.id); }
  }
});
const send = (method, params = {}, sessionId) => new Promise((res, rej) => {
  const n = ++id; waiting.set(n, (m) => (m.error ? rej(new Error(`${method}: ${m.error.message}`)) : res(m.result)));
  chrome.stdio[3].write(JSON.stringify({ id: n, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0');
});
const evalIn = async (sid, expression) => {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sid);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception ? r.exceptionDetails.exception.description : r.exceptionDetails.text);
  return r.result.value;
};
const until = async (sid, expression, what, ms = 180000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await evalIn(sid, expression).catch(() => null);
    if (v) return v;
    await sleep(300);
  }
  throw new Error(`timed out waiting for ${what}`);
};

// Panel helpers, evaluated in the page
const IN_PANEL = `const root = () => document.getElementById('chat-export-host').shadowRoot;`;
const ready = `(() => { ${IN_PANEL} const h = document.getElementById('chat-export-host'); if (!h) return false;
  const b = root().querySelector('[data-act=start]'); return !!b && !b.disabled && /Signed in/.test(root().textContent); })()`;
const choose = (range) => `(() => { ${IN_PANEL}
  const r = root().querySelector('input[name=range][value=${range}]'); if (!r || r.disabled) return 'range ${range} not available';
  r.checked = true; r.dispatchEvent(new Event('change', { bubbles: true }));
  const th = root().querySelector('[data-in=threads]'); if (th && !th.checked) { th.checked = true; th.dispatchEvent(new Event('change', { bubbles: true })); }
  const at = root().querySelector('[data-in=attachments]'); at.value = 'all'; at.dispatchEvent(new Event('change', { bubbles: true }));
  root().querySelector('[data-act=start]').click(); return 'started'; })()`;
const step = `(() => { ${IN_PANEL}
  const c = root().querySelector('[data-est=continue]'); if (c) { c.click(); return null; }
  const done = window.__downloads.filter((d) => /^chatexport_.*\\.json$/.test(d.name));
  return !window.__chatExport.isRunning() && done.length ? done.map((d) => d.name) : null; })()`;

async function capture(page, cid, range) {
  await send('Page.navigate', { url: `${ORIGIN}/client/T0MOCK/${cid}` }, page);
  await until(page, ready, `the panel on ${cid}`);
  const r = await evalIn(page, choose(range));
  if (r !== 'started') throw new Error(`${cid}: ${r}`);
  const names = await until(page, step, `the capture of ${cid}`);
  console.log(`  ${cid}: ${names.join(', ')}`);
}

function moveAll(dest) {
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  for (const f of readdirSync(out)) renameSync(path.join(out, f), path.join(dest, f));
}

try {
  await sleep(1500);
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const page = (await send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
  await send('Page.enable', {}, page);
  console.log('Round 1: every conversation, Everything, all files');
  for (const cid of ROUND1) await capture(page, cid, 'all');
  moveAll(path.join(FIXTURES, 'round1'));
  const adv = await (await fetch(`${ORIGIN}/mock/advance`, { method: 'POST' })).json();
  console.log('Advanced the mock:', JSON.stringify(adv));
  console.log('Round 2: #product-launch, Since last save');
  await capture(page, 'C0MOCK1', 'since_last');
  moveAll(path.join(FIXTURES, 'round2'));
  console.log('Round 3: #product-launch, Everything');
  await capture(page, 'C0MOCK1', 'all');
  moveAll(path.join(FIXTURES, 'round3'));
  console.log(`Captures written to ${FIXTURES}`);
} catch (e) {
  console.error('FAILED:', e.message);
  process.exitCode = 1;
} finally {
  chrome.kill();
  mock.kill();
  await sleep(500);
  rmSync(profile, { recursive: true, force: true });
  rmSync(out, { recursive: true, force: true });
}
