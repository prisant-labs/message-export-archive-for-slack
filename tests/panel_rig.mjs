// A browser with the extension loaded beside the fake Slack, and a hand on the panel. Used by test_completeness.mjs.
//
//   const rig = await startRig(PORT);
//   const tab = await rig.open('/client/T0MOCK/C0MOCK1');
//   await tab.save({ range: 'dates', from: '2026-12-01', to: '2026-12-07' });
//   rig.captures();           the capture files saved so far, oldest first, with those inside batch files
//   await rig.store();        everything the extension has stored
//   await rig.stop();
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGREE, PYTHON, ROOT as OPEN, attachWorker, closeBrowser, copyExtension, evaluate, inPanel, mockReady, openTab, panelWorlds, pressButton, startBrowser } from './browser_tools.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ROOT = `${OPEN} const $ = (q) => root().querySelector(q), $$ = (q) => [...root().querySelectorAll(q)];
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const said = () => { const x = $('.body:not(.hidden) [data-act=flash-x]'); return x ? x.closest('.banner').textContent.replace(/\\s+/g, ' ') : ''; };
  // Closes the last message, and waits until it has gone, so that it is not taken for the answer to what comes next
  const hush = async () => { const x = $('.body:not(.hidden) [data-act=flash-x]'); if (x) { x.click(); for (let k = 0; k < 300 && said(); k++) await wait(10); await wait(150); } };
  // Waits for a run to begin, so that waiting for its end does not see the quiet before it
  const begun = async () => { for (let k = 0; k < 300 && !window.__chatExport.isRunning(); k++) await wait(10); return true; };
  const text = () => (root().querySelector('.body:not(.hidden)') || root()).textContent.replace(/\\s+/g, ' ');`;

export const startRig = async (port, { settings = {}, stored = {}, from = process.env.EXT_DIR || path.resolve(HERE, '..', 'extension'), apiPort } = {}) => {
  const origin = `http://127.0.0.1:${port}`;
  const profile = mkdtempSync(path.join(tmpdir(), 'sb-rig-'));
  const downloads = path.join(profile, 'Downloads'), ext = path.join(profile, 'extension');
  mkdirSync(path.join(profile, 'Default'), { recursive: true });
  mkdirSync(downloads);
  copyExtension(from, ext, origin);
  writeFileSync(path.join(profile, 'Default', 'Preferences'), JSON.stringify({ download: { default_directory: downloads, prompt_for_download: false, directory_upgrade: true } }));
  const mock = spawn(PYTHON, [path.join(HERE, 'mock_slack_server.py'), String(port), '--out', path.join(profile, 'out'), ...(apiPort ? ['--api-port', String(apiPort)] : [])], { stdio: 'ignore', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
  process.once('exit', () => mock.kill()); // also when the browser never starts
  // Questions the browser itself puts on the screen, and how to answer the next ones. Yes, unless told otherwise
  const dialogs = [], answers = [];
  const browser = await startBrowser(profile, ['--enable-unsafe-extension-debugging', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'], (e, reply) => {
    if (e.method !== 'Page.javascriptDialogOpening') return;
    dialogs.push(e.params.message);
    reply('Page.handleJavaScriptDialog', { accept: answers.length ? answers.shift() : true }, e.sessionId).catch(() => {});
  });
  const { chrome, send } = browser;
  const evalIn = (sid, expression, world) => evaluate(send, sid, expression, world);
  await mockReady(origin);
  const { id: extId } = await send('Extensions.loadUnpacked', { path: ext });
  let worker = null; // looked for only before the first panel, and right after a reload has cut the old one off
  const again = () => send('Extensions.loadUnpacked', { path: ext });
  const findWorker = async (sid) => {
    // A worker that has only just started has no chrome.* yet. One that does not answer at all is asked again from the start
    for (let k = 0, silent = 0, w = await attachWorker(browser, extId, sid, again); ; k++) {
      const r = await send('Runtime.evaluate', { expression: `typeof chrome !== 'undefined' && !!chrome.storage`, returnByValue: true }, w, 5000).catch((e) => ({ why: e.message }));
      if (r.result && r.result.value) { worker = w; return; }
      if (k === 100 || silent === 5) throw new Error(`the extension background worker started but never became ready${r.why ? `: ${r.why}` : ''}`);
      if (r.why) { console.log(`note: the extension background worker did not answer, attaching again (${++silent})`); w = await attachWorker(browser, extId, sid, again); }
      await sleep(100);
    }
  };

  const rig = {
    origin, profile, ext, downloads, dialogs, answers,
    async mock(where, body) {
      const r = await fetch(origin + where, body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) });
      return r.json();
    },
    store: () => evalIn(worker, 'chrome.storage.local.get(null)').then((s) => Object.fromEntries(Object.entries(s).map(([k, v]) => [k.replace(/^kv:/, ''), v]))),
    put: (items) => evalIn(worker, `chrome.storage.local.set(${JSON.stringify(Object.fromEntries(Object.entries(items).map(([k, v]) => [`kv:${k}`, v])))}).then(() => true)`),
    inWorker: (code) => evalIn(worker, code),
    // From follow() on, written() gives every change to the store in order. Records written in one call are one change.
    follow: () => evalIn(worker, `self.__seen = []; if (!self.__follow) chrome.storage.onChanged.addListener(self.__follow = (c) => self.__seen.push(Object.fromEntries(Object.entries(c).map(([k, v]) => [k.replace(/^kv:/, ''), v.newValue])))); true`),
    written: () => evalIn(worker, 'self.__seen'),
    folder: path.join(downloads, 'chat-export'),
    files: () => (existsSync(rig.folder) ? readdirSync(rig.folder).filter((f) => !/\.crdownload$/.test(f)).sort((a, b) => statSync(path.join(rig.folder, a)).mtimeMs - statSync(path.join(rig.folder, b)).mtimeMs) : []),
    captures() {
      const out = execFileSync(PYTHON, ['-c', `
import json, sys, zipfile
from pathlib import Path
sys.stdout.reconfigure(encoding="utf-8")
found = []
for p in Path(sys.argv[1]).glob("chatexport*"):
    if p.name.startswith("chatexport_"): found.append(json.loads(p.read_text(encoding="utf-8")))
    elif p.name.startswith("chatexport-batch_"):
        with zipfile.ZipFile(p) as z: found += [json.loads(z.read(n)) for n in z.namelist() if n.startswith("chatexport_") and n.endswith(".json")]
print(json.dumps(sorted(found, key=lambda d: d["capture"]["finished_at"])))`, existsSync(rig.folder) ? rig.folder : downloads], { encoding: 'utf8', maxBuffer: 1 << 28 });
      return JSON.parse(out);
    },
    merge(archive = path.join(profile, 'archive'), ...more) {
      const said = execFileSync(PYTHON, [path.join(HERE, '..', 'merge.py'), '--inbox', rig.folder, '--archive', archive, '--no-viewer', ...more], { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
      return { said, restore: JSON.parse(readFileSync(path.join(archive, 'restore-watchlist.json'), 'utf8')) };
    },
    // A Slack tab, with the panel opened in it as the toolbar button does
    async open(where, { panel = true } = {}) {
      const { targetId, sid } = await openTab(send, `${origin}${where}${where.includes('?') ? '&' : '?'}noload=1`);
      if (!worker) await findWorker(sid);
      if (!rig.ready) { rig.ready = true; await rig.put({ settings: { delayMs: 5, jitter: 0, ...settings }, ...stored }); }
      const tab = {
        // In the panel's world: run in the newest panel, inOld in one left behind by an extension that was loaded again
        run: (code) => inPanel(browser, extId, sid, `(async () => { ${ROOT} ${code} })()`),
        async inOld(code) {
          const all = await panelWorlds(browser, extId, sid);
          if (!tab.old || !all.includes(tab.old)) return null;
          return evalIn(sid, `(async () => { const root = () => window.__oldRoot; const $ = (q) => root().querySelector(q); ${code} })()`, tab.old);
        },
        // Loads the extension again while this tab stays as it is, as an update does. from: another version of it
        async reloadExtension({ from: next } = {}) {
          [tab.old] = await panelWorlds(browser, extId, sid);
          if (tab.old) await evalIn(sid, `(() => { ${ROOT} window.__oldRoot = root(); return true; })()`, tab.old); // chrome.* ends with the extension
          if (next) copyExtension(next, ext, origin);
          await send('Extensions.loadUnpacked', { path: ext }); await sleep(1000);
          await findWorker(sid);
        },
        press: () => pressButton(send, extId, sid),
        // A person's mouse and keyboard, as the browser sees them
        async mouse(x, y) { for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }, sid); await sleep(300); },
        type: (words) => send('Input.insertText', { text: words }, sid),
        async until(code, what, ms = 45000) {
          const end = Date.now() + ms;
          while (Date.now() < end) { const v = await tab.run(`return ${code};`).catch(() => null); if (v) return v; await sleep(80); }
          throw new Error(`timed out waiting for ${what}. The panel says: ${await tab.run('return text().slice(0, 600);').catch((e) => e.message)}`);
        },
        async panel() {
          await evalIn(sid, 'delete window.__CHATEXPORT_TEST__; true'); // the mock page can catch saves itself; here they go through the extension
          await pressButton(send, extId, sid);
          await tab.until(`(() => { ${AGREE} return /Signed in/.test(root().textContent) && !!$('.body:not(.hidden)').textContent.trim(); })()`, 'the panel to connect');
        },
        who: () => tab.run(`return $('[data-id=who]').textContent;`),
        // Opens a tab and waits until it is drawn: the mark goes when what the tab showed before is replaced
        async show(name) {
          await tab.run(`const mark = document.createComment(''); $('[data-pane=${name}]').append(mark); $('[data-tab=${name}]').click();
            await wait(250); for (let k = 0; k < 300 && mark.isConnected; k++) await wait(10); return true;`);
          return tab.run('return text();');
        },
        // Fills in the Save tab and saves. Answers every question with yes unless told otherwise.
        async save({ range = 'all', from = '', to = '', threads = true, attachments = 'none', answer = 'continue', finish = true } = {}) {
          await tab.show('save');
          await tab.run(`window.confirm = () => true;
            const set = (el, v, k = 'value') => { el[k] = v; el.dispatchEvent(new Event('change', { bubbles: true })); };
            await hush();
            if (${JSON.stringify(from)}) { set($('[data-in=from]'), ${JSON.stringify(from)}); await wait(120); }
            if (${JSON.stringify(to)}) { set($('[data-in=to]'), ${JSON.stringify(to)}); await wait(120); }
            const r = $('input[name=range][value=${range}]'); if (r) set(r, true, 'checked');
            const t = $('[data-in=threads]'); if (t) set(t, ${threads}, 'checked');
            set($('[data-in=attachments]'), ${JSON.stringify(attachments)});
            $('[data-act=start]').click(); return true;`);
          if (!finish) return tab.until(`!!$('[data-est=continue]')`, 'the estimate');
          return tab.settle(answer);
        },
        settle: (answer = 'continue') => tab.until(`(() => { const c = $('[data-est=${answer}]'); if (c) { c.click(); return null; }
          return !window.__chatExport.isRunning() && (said() || ($$('.body:not(.hidden) .banner').find((b) => /Cancelled/.test(b.textContent)) || {}).textContent || null); })()`, 'the save to finish'),
        // Updates the whole watch list. confirms: what to answer to each question, in order (yes when it runs out).
        async update(confirms = []) {
          await tab.show('watch');
          await tab.run(`window.__asked = []; const answers = ${JSON.stringify(confirms)}; window.confirm = (q) => { window.__asked.push(q); return answers.length ? answers.shift() : true; };
            $('[data-act=update-all]').click(); return begun();`);
          await tab.until(`(() => { const c = $('[data-est=continue]'); if (c) { c.click(); return null; } return !window.__chatExport.isRunning() && !$('[data-act=b-stop]'); })()`, 'the update to finish', 60000);
          await sleep(250);
          return { asked: await tab.run('return window.__asked;'), text: await tab.run('return text();'), rows: await tab.run(`return $$('[data-bitem]').map((n) => n.dataset.bitem + ':' + n.dataset.state);`) };
        },
        async importJson(act, data) {
          await tab.run(`window.confirm = () => true; await hush(); const inp = $('[data-act=${act}]'); const dt = new DataTransfer();
            dt.items.add(new File([${JSON.stringify(JSON.stringify(data))}], 'x.json', { type: 'application/json' })); inp.files = dt.files; inp.dispatchEvent(new Event('change', { bubbles: true })); return true;`);
          return tab.until('said()', 'the import to answer');
        },
        async pageSays(code) { return evalIn(sid, code); },
        // Holds back every call of the panel to the extension's storage that is about one of these records alone, until
        // release(), so that something else can happen at that very moment. Resolves once something is held.
        async hold(keys, start) {
          await tab.run(`const area = chrome.storage.local, one = (x) => { const k = typeof x === 'string' ? [x] : Object.keys(x || {}); return k.length === 1 ? k[0].replace(/^kv:/, '') : ''; };
            window.__held = []; window.__area = window.__area || { get: area.get.bind(area), set: area.set.bind(area), remove: area.remove.bind(area) };
            for (const op of ['get', 'set', 'remove']) area[op] = (x) => (${keys}.test(one(x)) ? new Promise((res, rej) => window.__held.push(() => window.__area[op](x).then(res, rej))) : window.__area[op](x));
            return true;`);
          await tab.run(`${start}; return true;`);
          await tab.until('window.__held.length > 0', 'the panel to ask for the record');
        },
        release: () => tab.run('Object.assign(chrome.storage.local, window.__area); window.__held.splice(0).forEach((go) => go()); return true;'),
        // Someone else signs in to the workspace, in another tab, and this panel connects again
        async signIn(who) {
          await evalIn(sid, `(() => { const c = JSON.parse(localStorage.getItem('localConfig_v2')); c.teams.T0MOCK.token = '${{ bea: 'xoxc-mock-1111-not-a-real-token', sam: 'xoxc-mock-0000-not-a-real-token' }[who]}'; localStorage.setItem('localConfig_v2', JSON.stringify(c)); return true; })()`);
        },
        async becomes(who) {
          await tab.signIn(who); await tab.run(`$('[data-act=connect]').click(); return true;`);
          await tab.until(`/as ${who} /.test($('[data-id=who]').textContent)`, `the panel to connect as ${who}`);
        },
        close: () => send('Target.closeTarget', { targetId }),
      };
      if (panel) await tab.panel();
      return tab;
    },
    async stop() { mock.kill(); await closeBrowser(chrome, profile); },
  };
  return rig;
};

// Runs the checks of one part and prints them. body(check) gets a function check(name, ok, detail).
export const runChecks = async (body) => {
  const results = [];
  const check = (name, ok, detail = '') => { results.push(!!ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail !== '' ? `  (${typeof detail === 'string' ? detail : JSON.stringify(detail)})`.slice(0, 900) : ''}`); };
  try { await body(check); } catch (e) { results.push(false); console.log(`FAIL  stopped: ${e.message}`); }
  const failed = results.filter((x) => !x).length;
  console.log(failed ? `${failed} check(s) failed` : `All ${results.length} checks passed`);
  return failed ? 1 : 0;
};
