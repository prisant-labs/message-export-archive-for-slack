// Checks that saving attachments never sends a request to a site other than Slack.
//
//   node tests/test_attachments.mjs      (from the tool folder; needs Node 18+ and Google Chrome; about 20 seconds)
//
// The mock plays Slack. A second small server plays another site and counts every request it gets.
// One message carries six files: a normal one, one marked external, one marked is_external, one whose
// address is on the other site though nothing marks it, one whose address looks like Slack's, and one on
// Slack that redirects to the other site. Only the normal one may be downloaded, and the count must stay 0.
// EXT_DIR=<folder> checks another copy of the extension.
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOST_ID = 'chat-export-host', PANEL = '__chatExport', HOOK = '__CHATEXPORT_TEST__', FOLDER = 'chat-export', PREFIX = 'chatexport';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || '8775';
const ORIGIN = `http://127.0.0.1:${PORT}`;
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (!existsSync(CHROME)) { console.error('Google Chrome not found; set CHROME to its path.'); process.exit(1); }

const hits = [];
const other = http.createServer((q, r) => { hits.push(q.url); r.writeHead(200, { 'Content-Type': 'image/png', 'Access-Control-Allow-Origin': ORIGIN, 'Access-Control-Allow-Credentials': 'true' }); r.end('other'); });
await new Promise((r) => other.listen(0, '127.0.0.1', r));
const OTHER = `http://127.0.0.1:${other.address().port}`;

const profile = mkdtempSync(path.join(tmpdir(), 'att-'));
const downloads = path.join(profile, 'Downloads');
const EXT = path.join(profile, 'extension');
mkdirSync(path.join(profile, 'Default'), { recursive: true });
mkdirSync(downloads);
cpSync(process.env.EXT_DIR || path.resolve(HERE, '..', 'extension'), EXT, { recursive: true });
rmSync(path.join(EXT, 'restore-watchlist.json'), { force: true });
for (const f of ['manifest.json', 'background.js']) writeFileSync(path.join(EXT, f), readFileSync(path.join(EXT, f), 'utf8').replaceAll(':8765', `:${PORT}`));
writeFileSync(path.join(profile, 'Default', 'Preferences'), JSON.stringify({ download: { default_directory: downloads, prompt_for_download: false, directory_upgrade: true } }));
const mock = spawn('python3', [path.join(HERE, 'mock_slack_server.py'), PORT], { stdio: 'ignore' });
const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-pipe', '--enable-unsafe-extension-debugging', `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });

let id = 0, buf = '';
const waiting = new Map();
const send = (method, params = {}, sessionId) => new Promise((res, rej) => {
  const n = ++id; waiting.set(n, (m) => (m.error ? rej(new Error(`${method}: ${m.error.message}`)) : res(m.result)));
  chrome.stdio[3].write(JSON.stringify({ id: n, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0');
});
chrome.stdio[4].on('data', (d) => {
  buf += d.toString();
  let i;
  while ((i = buf.indexOf('\0')) >= 0) {
    const msg = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    if (msg.id && waiting.has(msg.id)) { waiting.get(msg.id)(msg); waiting.delete(msg.id); }
    if (msg.method === 'Fetch.requestPaused') { // the two file addresses the mock does not have
      const { requestId, request } = msg.params;
      const moved = request.url.includes('/t-moved');
      send('Fetch.fulfillRequest', { requestId, responseCode: moved ? 302 : 200, body: moved ? '' : Buffer.from('picture').toString('base64'),
        responseHeaders: [moved ? { name: 'Location', value: `${OTHER}/redirected` } : { name: 'Content-Type', value: 'image/png' }] }, msg.sessionId).catch(() => {});
    }
  }
});
const evalIn = async (sid, expression) => {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sid);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception ? r.exceptionDetails.exception.description : r.exceptionDetails.text);
  return r.result.value;
};
const until = async (sid, expression, what, ms = 45000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) { const v = await evalIn(sid, expression).catch(() => null); if (v) return v; }
  throw new Error(`timed out waiting for ${what}`);
};
const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`); };
const ROOT = `const root = () => document.getElementById('${HOST_ID}').shadowRoot;`;

try {
  for (let k = 0; k < 60; k++) { if (await fetch(`${ORIGIN}/client/T0MOCK/C0MOCK2`).then((r) => r.ok, () => false)) break; await sleep(250); }
  const { id: extId } = await send('Extensions.loadUnpacked', { path: EXT });
  const { targetId } = await send('Target.createTarget', { url: `${ORIGIN}/client/T0MOCK/C0MOCK2?noload=1` });
  const page = (await send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
  await sleep(1500);
  await send('Fetch.enable', { patterns: [{ urlPattern: `${ORIGIN}/files/t-*` }] }, page);
  let sw;
  for (let k = 0; k < 40 && !sw; k++) { sw = (await send('Target.getTargets')).targetInfos.find((t) => t.type === 'service_worker' && t.url.includes(extId)); if (!sw) await sleep(250); }
  const swSid = (await send('Target.attachToTarget', { targetId: sw.targetId, flatten: true })).sessionId;

  const file = (fid, url, extra = {}) => ({ id: fid, name: `${fid}.png`, mimetype: 'image/png', mode: 'hosted', is_external: false, size: 10, user: 'U01SELF', url_private: url, ...extra });
  const files = [
    file('FGOOD', `${ORIGIN}/files/t-good`),
    file('FEXTMODE', `${OTHER}/mode`, { mode: 'external' }),
    file('FEXTFLAG', `${ORIGIN}/files/t-flag`, { is_external: true }),
    file('FUNMARKED', `${OTHER}/unmarked`),
    file('FLOOKALIKE', `${OTHER}/lookalike?slack.com`, { url_private_download: `${OTHER}/files.slack.com/x` }),
    file('FMOVED', `${ORIGIN}/files/t-moved`),
  ];
  // The first page of messages comes back with one message that carries the six files
  await evalIn(page, `(() => { delete window.${HOOK}; window.__asked = []; let done = false; const real = window.fetch;
    window.fetch = async (u, o) => { const url = String(u); if (!/\\/api\\//.test(url)) window.__asked.push(url);
      const r = await real(u, o); if (done || !/conversations\\.history/.test(url)) return r;
      const j = await r.json(); if (j.messages && j.messages.length) { done = true; j.messages.forEach((m) => { delete m.files; }); j.messages[0].files = ${JSON.stringify(files)}; }
      return new Response(JSON.stringify(j), { status: r.status, headers: { 'Content-Type': 'application/json' } }); }; return true; })()`);
  await evalIn(swSid, `chrome.tabs.query({}).then((ts) => self.openPanel(ts.find((x) => (x.url || '').startsWith('${ORIGIN}')).id)).then(() => true)`);
  await until(page, `(() => { ${ROOT} const b = root().querySelector('[data-act=start]'); return !!b && !b.disabled && /Signed in/.test(root().textContent); })()`, 'the panel to connect');
  await evalIn(page, `(() => { ${ROOT} const set = (q, f) => { const e = root().querySelector(q); f(e); e.dispatchEvent(new Event('change', { bubbles: true })); };
    set('input[name=range][value=all]', (e) => { e.checked = true; }); set('[data-in=attachments]', (e) => { e.value = 'all'; });
    root().querySelector('[data-act=start]').click(); return true; })()`);
  const said = await until(page, `(() => { ${ROOT} const c = root().querySelector('[data-est=continue]'); if (c) { c.click(); return null; }
    const t = [...root().querySelectorAll('.banner')].map((b) => b.textContent).find((x) => /Saved \\d+ messages/.test(x)); return !window.${PANEL}.isRunning() && t; })()`, 'the save to finish');
  const dir = path.join(downloads, FOLDER);
  let name;
  for (let k = 0; k < 40 && !name; k++) { name = existsSync(dir) && readdirSync(dir).find((f) => f.startsWith(PREFIX + '_') && f.endsWith('.json')); if (!name) await sleep(250); }
  const cap = JSON.parse(readFileSync(path.join(dir, name), 'utf8'));
  const st = Object.fromEntries(cap.files.map((f) => [f.file_id, f.status]));
  const asked = await evalIn(page, 'window.__asked');
  check('a. the other site got no request at all', hits.length === 0, hits.join(', ') || '0 requests');
  check('b. a normal Slack file is still downloaded', st.FGOOD === 'downloaded', st.FGOOD);
  for (const [k, f, what] of [['c', 'FEXTMODE', 'marked external'], ['d', 'FEXTFLAG', 'marked is_external'], ['e', 'FUNMARKED', 'not marked, address on another site'], ['f', 'FLOOKALIKE', 'address that only looks like Slack']]) {
    check(`${k}. listed, not requested: ${what}`, st[f] === 'linked_only', st[f]);
  }
  check('g. only the two files on Slack were asked for', asked.filter((u) => files.some((f) => u === (f.url_private_download || f.url_private))).length === 2, `${asked.length} file requests in all`);
  check('h. a redirect is refused, and the capture says why', /^failed: .*redirect/.test(st.FMOVED), st.FMOVED);
  check('i. the panel says how many could not be downloaded', /1 attachment could not be downloaded/.test(said), said.trim().slice(-90));
  check('j. the linked file keeps its link in the message', cap.messages.some((m) => (m.files || []).some((f) => f.id === 'FEXTMODE' && f.url_private === `${OTHER}/mode`)));
} catch (e) {
  console.log('FAILED:', e.message); results.push(false);
} finally {
  chrome.kill(); mock.kill(); other.close(); other.closeAllConnections();
  await sleep(500);
  rmSync(profile, { recursive: true, force: true });
}
const failed = results.filter((r) => !r).length;
console.log(failed ? `${failed} check(s) failed` : `All ${results.length} checks passed`);
process.exit(failed ? 1 : 0);
