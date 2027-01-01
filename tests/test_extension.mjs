// End-to-end test of the Message Archive extension (extension/) against the mock Slack.
//
//   node tests/test_extension.mjs        (from the tool folder; needs Node 18+ and Google Chrome)
//
// Starts the mock on port 8765, loads the extension into a throwaway headless Chrome profile, then checks:
//   1. the toolbar button opens the panel and it connects
//   2. the panel moved the page's stored settings into the extension's storage
//   3. a capture saves into <downloads>/chat-export/ with no Save dialog
//   4. the capture recorded a since-last-save point in the extension's storage
// With PROMPT=1 the profile has "Ask where to save each file" on. A headless browser cancels every Save
// dialog, so 3 and 4 then check the other way round: the panel says the file was not saved and records
// no since-last-save point.
//   5. Import JSON with a restore file brings back the watch list and where each conversation left off
//   6. clearing the site's data (what the browser does on close) leaves the watch list in place
//   7. a Slack tab opened before the extension was loaded still gets the extension's storage
//   8. with an empty watch list, the panel offers the restore file merge.py keeps in extension/ (only
//      once the file is there, read from disk without reloading) and one click restores the list
//   9. the watch list draws at once even if the extension never answers about a restore file
//  10. docked with Slack made narrower, nothing of the page reaches under the panel (including width:100vw parts)
//  11. files updated on disk without reloading the extension: the panel says which version is still running
//  12. Update all shows each conversation's progress and writes one batch file; merge.py opens it and finds
//      the same number of new messages the panel reported; both starting points move
//  13. a batch file that could not be saved records nothing, stays in the panel, and can be saved again
//      (PROMPT=1: the same with a cancelled Save dialog, then Discard)
//  14. Open viewer opens the archive's viewer.html in a new tab at the address merge.py wrote, says so when
//      there is none yet or the extension needs reloading, never hands the address to the page, and when
//      the browser does not let the extension open local files, says what to turn on and opens that page
//  15. an update reads the 14 days before the last save again: a first reply, an edit and a deletion on
//      messages already saved are caught, also after weeks without an update, and files are not fetched twice
//  16. another copy of the tool under other names, open beside this one, never answers this panel or
//      stores its data (OTHER_EXT=<folder> runs only this check, against the extension in that folder)
//  17. the session token is sent to Slack addresses only, whatever the override setting or the page's own calls say
//  18. the panel has no test hook: a function the page defines under its old name never receives a saved file
//  19. a save counts only once the extension confirms the file: when it reports an error, never answers or loses
//      track, nothing is recorded, no ordinary download is started, and what was collected can be saved again
//      (PROMPT=1: the same with a cancelled Save dialog)
//  20. a capture never claims an attachment that is not there: what a reloaded tab lost is downloaded again by
//      Resume, or listed as not downloaded with the reason, and the panel says how many. This is checked for every
//      way to write a capture, against the files on disk
// The checks run in four parts side by side, each with its own browser and mock, on PORT and the next three
// ports. PART=save, update, reread or panel runs one part.
// The extension is loaded from a temporary copy, so the test never touches a real restore file. EXT_DIR=<folder> checks
// another copy, for example one that was broken on purpose to see a check fail.
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { AGREE, PYTHON, ROOT, closeBrowser, copyExtension, evaluate, extensionWorlds, inPanel, mockReady, openTab, pressButton, readyWorker, runParts, startBrowser } from './browser_tools.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || '8765'; // another port lets several runs go at once
const ORIGIN = `http://127.0.0.1:${PORT}`;
const PROMPT = process.env.PROMPT === '1';
const PART = process.env.OTHER_EXT ? 'save' : process.env.PART;
if (!PART) process.exit(await runParts(fileURLToPath(import.meta.url), PROMPT ? ['save', 'update', 'panel'] : ['save', 'update', 'reread', 'panel'], Number(PORT)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const profile = mkdtempSync(path.join(tmpdir(), 'sb-ext-'));
const downloads = path.join(profile, 'Downloads');
mkdirSync(path.join(profile, 'Default'), { recursive: true });
mkdirSync(downloads);
const EXT = path.join(profile, 'extension');
const SHIPPED = process.env.EXT_DIR ? path.resolve(process.env.EXT_DIR) : path.resolve(HERE, '..', 'extension');
copyExtension(SHIPPED, EXT, ORIGIN);
writeFileSync(path.join(profile, 'Default', 'Preferences'), JSON.stringify({ download: { default_directory: downloads, prompt_for_download: PROMPT, directory_upgrade: true } }));

const mock = spawn(PYTHON, [path.join(HERE, 'mock_slack_server.py'), PORT], { stdio: 'ignore' });
process.once('exit', () => mock.kill()); // also when the browser never starts
const browser = await startBrowser(profile, ['--enable-unsafe-extension-debugging']);
const { chrome, send } = browser;

let extId; // known once the extension is loaded
// Code run by evalIn is one of the page's own scripts, or the background worker's. Code run by atPanel is where the panel is.
const evalIn = (sid, expression) => evaluate(send, sid, expression);
const atPanel = (sid, expression) => inPanel(browser, extId, sid, expression);
const until = async (sid, expression, what, ms = 120000, run = atPanel) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await run(sid, expression).catch(() => null);
    if (v) return v;
    await sleep(300);
  }
  throw new Error(`timed out waiting for ${what}`);
};

const results = [];
let setup = PART !== 'save'; // steps another part checks: say nothing unless they fail
const check = (name, ok, detail = '') => { if (setup && ok) return; results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`); };
const ready = `(() => { ${ROOT} if (!document.getElementById('chat-export-host')) return false; ${AGREE}
  const b = root().querySelector('[data-act=start]'); return !!b && !b.disabled && /Signed in/.test(root().textContent); })()`;

try {
  await mockReady(ORIGIN);
  // A Slack tab already open before the extension is loaded
  const { targetId: early } = await openTab(send, `${ORIGIN}/client/T0MOCK/C0MOCK1?noload=1`);
  await sleep(1500);
  ({ id: extId } = await send('Extensions.loadUnpacked', { path: EXT }));
  const { sid: page } = await openTab(send, `${ORIGIN}/client/T0MOCK/C0MOCK2?noload=1`);
  const swSid = await readyWorker(browser, extId, page, () => send('Extensions.loadUnpacked', { path: EXT }));
  await send('Page.enable', {}, page);
  await sleep(2000);
  // Records belong to a person in a workspace; the checks below are all about the one signed in here
  const store = async (sid = swSid) => Object.fromEntries(Object.entries(await evalIn(sid, 'chrome.storage.local.get(null)')).map(([k, v]) => [k.replace('kv:o:T0MOCK/U01SELF:', 'kv:'), v]));
  const click = (tab = page) => pressButton(send, extId, tab);
  // Runs a function where the panel will be, before it is there. The browser lets the extension into a tab once its button
  // was pressed there, also after the tab is loaded again.
  const beforePanel = (fn) => evalIn(swSid, `chrome.tabs.query({}).then((l) => Promise.all(l.map((t) => chrome.scripting.executeScript({ target: { tabId: t.id }, func: ${fn} }).then(() => 1, () => 0)))).then((x) => x.reduce((a, b) => a + b, 0))`)
    .then((n) => { if (!n) throw new Error('the extension could not get into the tab before the panel'); });

  // Until 1.5.2 a function of this name received every saved file in place of the browser (check 18). It is put in the page
  // and where the panel is: a hook would look there now.
  const trap = `(() => { window.__taken = []; window.__CHATEXPORT_TEST__ = async (name) => { window.__taken.push(name); }; return true; })()`;
  const open = async () => { await evalIn(page, trap); await click(); await until(page, ready, 'the panel to connect'); await atPanel(page, trap); };
  const openOn = async (conv) => {
    await send('Page.navigate', { url: `${ORIGIN}/client/T0MOCK/${conv}?noload=1` }, page); await sleep(1200);
    await click(); await until(page, ready, `the panel on ${conv}`);
  };
  const press = (act) => atPanel(page, `(() => { ${ROOT} const b = root().querySelector('.body:not(.hidden) [data-act=${act}]'); if (b) b.click(); return !!b; })()`);
  // Starts a save of the open conversation, everything with all files
  const saveDir = path.join(downloads, 'chat-export');
  const inDir = () => (existsSync(saveDir) ? readdirSync(saveDir) : []);
  const loose = () => readdirSync(downloads).filter((f) => f !== 'chat-export');
  const point = (st, c) => (st[`kv:conv:${c}`] || {}).lastLatestTs;
  // Everything stored but the answer to the first question: a panel that is open would ask it again
  const CLEAR = `chrome.storage.local.get(null).then((s) => chrome.storage.local.remove(Object.keys(s).filter((k) => k !== 'kv:agreed'))).then(() => true)`;
  const setSetting = (over) => evalIn(swSid, `chrome.storage.local.get('kv:settings').then((r) => chrome.storage.local.set({ 'kv:settings': { ...r['kv:settings'], ...${JSON.stringify(over)} } })).then(() => true)`);
  // From now on, downloads whose name starts like this fail as they would on a full disk. '' lets all through again.
  const refuse = (start) => evalIn(swSid, `(() => { self.realDownload = self.realDownload || chrome.downloads.download.bind(chrome.downloads);
    chrome.downloads.download = (o) => (${JSON.stringify(start)} && o.filename.startsWith('chat-export/${start}') ? Promise.reject(new Error('download interrupted: FILE_NO_SPACE')) : self.realDownload(o)); return true; })()`);
  // Saves a conversation while those downloads fail, then reloads the tab. Returns what was in the folder before.
  const failThenReload = async (conv, what) => {
    await openOn(conv); const had = inDir();
    await refuse(what); await startSave(); const r = await ended();
    await openOn(conv); await refuse('');
    const kept = point(await store(), conv);
    if (!r.offer || kept) throw new Error(`the failed save of ${conv} was ${kept ? `recorded up to ${kept}` : 'not offered again'}: ${r.said.slice(0, 200)}`);
    return had;
  };
  // Reads each capture file written since `had` and compares what it claims with the files that are there: every claimed
  // attachment is in its zip (or is a file), the counts agree, and each of the others says why it is not there.
  const claims = (had) => JSON.parse(execFileSync(PYTHON, ['-c', `import json,os,sys,zipfile
d = sys.argv[1]; out = []
for n in sys.argv[2:]:
    c = json.load(open(os.path.join(d, n), encoding='utf-8')); wrong = []; zips = {}; got = 0
    for f in c['files']:
        name = f['downloaded_as']; p = os.path.join(d, name or '-')
        if f['status'] != 'downloaded':
            if name or f.get('zip_entry'): wrong.append(f['file_id'] + ' has a place but was ' + f['status'])
            continue
        got += 1
        if f.get('zip_entry'):
            if name not in zips: zips[name] = zipfile.ZipFile(p).namelist() if name and os.path.exists(p) else []
            if f['zip_entry'] not in zips[name]: wrong.append(f['file_id'] + ' is not in ' + str(name))
        elif not name or not os.path.exists(p): wrong.append(f['file_id'] + ' is not on disk')
    n1, n2 = c['capture']['counts']['files_downloaded'], c['capture']['counts']['files_seen']
    if (n1, n2) != (got, len(c['files'])): wrong.append('counts say %s of %s, the list says %s of %s' % (n1, n2, got, len(c['files'])))
    out.append({'name': n, 'status': c['capture']['status'], 'id': c['capture']['id'], 'wrong': wrong, 'got': got, 'seen': len(c['files']), 'zips': list(zips),
                'why': sorted({f['status'] for f in c['files'] if f['status'].startswith('failed')}), 'missing': sum(f['status'].startswith('failed') for f in c['files'])})
print(json.dumps(out))`, saveDir, ...inDir().filter((f) => !had.includes(f) && /^chatexport_.*\.json$/.test(f))], { encoding: 'utf8' }));
  const tell = (list, r) => `${list.map((c) => `${c.status}, ${c.got} of ${c.seen} files, ${c.missing} failed${c.wrong.length ? ', WRONG: ' + c.wrong.slice(0, 2).join('; ') + ` (${c.wrong.length})` : ''}`).join(' / ') || 'no capture'}; "${r.said.slice(0, 170)}"`;
  const startSave = () => atPanel(page, `(() => { ${ROOT} window.confirm = () => true; // yes to replacing an unfinished one
    const set = (q, f) => { const e = root().querySelector(q); f(e); e.dispatchEvent(new Event('change', { bubbles: true })); };
    set('input[name=range][value=all]', (e) => { e.checked = true; }); set('[data-in=attachments]', (e) => { e.value = 'all'; });
    root().querySelector('[data-act=start]').click(); return true; })()`);
  // Waits for a run to end, pressing Continue on the way. Returns what the panel says, and whether it offers to resume.
  // old: words of an earlier message, which may stay on screen for a moment
  const ended = async (old = '') => { await sleep(400); return until(page, `(() => { ${ROOT} const c = root().querySelector('[data-est=continue]'); if (c) { c.click(); return null; }
    const b = [...root().querySelectorAll('.body:not(.hidden) .banner')].map((x) => x.textContent.replace(/\\s+/g, ' ').trim()); if (window.__chatExport.isRunning() || !b.length || (${JSON.stringify(old)} && b.join().includes(${JSON.stringify(old)}))) return null;
    return { said: b.join(' | '), offer: !!root().querySelector('.body:not(.hidden) [data-act=resume]') }; })()`, 'the save to end', 60000); };
  const marksBefore = await evalIn(page, `[...Object.keys(document.documentElement.dataset), ...[...document.documentElement.children].slice(2).map((n) => n.id || n.tagName)].join()`) + (await extensionWorlds(browser, extId, page)).join();
  // What code in the page can leave where an early version kept its records, for check 2b
  await evalIn(page, `new Promise((res, rej) => { const r = indexedDB.open('chat-export', 1); r.onerror = () => rej(r.error); r.onsuccess = () => { const t = r.result.transaction('kv', 'readwrite'), st = t.objectStore('kv');
    st.put({ captureId: 'planted', job: { channel: 'C0MOCK1', kind: 'conversation' }, phase: 'threads', messages: [{ ts: '1700000000.000100', text: 'planted' }], threads: {}, counts: {} }, 'o:T0MOCK/U01SELF:checkpoint');
    if (${PART === 'panel'}) st.put({ lastLatestTs: '1700000000.000100', lastSavedAt: '2026-01-01T00:00:00Z', saved: [['0', '1700000000.000100']], asked: [['0', '1700000000.000100']], leftOut: [] }, 'conv:C0RANDOM');
    st.put({ text: 99, at: 'planted' }, 'agreed'); st.put({ T0MOCK: 'T0MOCK/U0PLANTED' }, 'owners'); t.oncomplete = () => { r.result.close(); res(true); }; }; })`);
  if (PART === 'panel') {
    // 22. The question before the first use. The page tells who reads Slack's sign-in from it.
    const asked = async () => (await fetch(`${ORIGIN}/mock/calls`)).json().then((c) => c.length);
    const panelText = `(() => { ${ROOT} return document.getElementById('chat-export-host') ? [...root().querySelectorAll('.panel > *')].filter((n) => n.offsetHeight).map((n) => n.textContent).join(' ').replace(/\\s+/g, ' ') : ''; })()`;
    const watch = `() => { window.__signIn = 0; const real = Storage.prototype.getItem; Storage.prototype.getItem = function (k) { if (k === 'localConfig_v2') window.__signIn++; return real.call(this, k); }; }`;
    const pressIn = (act) => atPanel(page, `(() => { ${ROOT} const b = root().querySelector('[data-act=${act}]'); if (b) b.click(); return !!b; })()`);
    const asking = `(() => { ${ROOT} return !!document.getElementById('chat-export-host') && !!root().querySelector('[data-act=agree]'); })()`;
    setup = false;
    await click(); await until(page, asking, 'the first question'); await sleep(1500);
    const text = await atPanel(page, panelText), first = [await asked(), Object.keys(await store()).length];
    // Once more, now with a count of how often the panel reads the sign-in
    await send('Page.reload', {}, page); await sleep(1500); await beforePanel(watch); await click(); await until(page, asking, 'the first question again'); await sleep(1500);
    const seen = [...first, await asked(), await atPanel(page, 'window.__signIn'), Object.keys(await store()).length];
    check('22a. the first time, the panel says what it does and asks. Until then it reads no sign-in, calls nothing and stores nothing', /not made or approved by Slack/.test(text) && /unencrypted/.test(text)
      && !/Signed in|Watch list|Scan and estimate/.test(text) && seen.every((n) => n === 0), `${seen.join(', ')}; ${text.slice(0, 120)}`);
    await evalIn(page, `history.pushState(null, '', location.pathname.replace('C0MOCK2', 'C0RANDOM') + location.search); true`); await sleep(1500);
    await evalIn(page, `history.pushState(null, '', location.pathname.replace('C0RANDOM', 'C0MOCK2') + location.search); true`); await sleep(1200);
    const moved = [await asked(), await atPanel(page, 'window.__signIn')];
    await pressIn('not-now'); await sleep(500);
    check('22b. moving on in Slack changes nothing, and Not now removes the panel', !moved.some(Boolean) && !await evalIn(page, `!!document.getElementById('chat-export-host')`) && !await asked(), moved.join(', '));
    // 22e. The panel first looks up whether the question was answered. A slow lookup shows what can be pressed until then.
    await beforePanel(`() => { const get = chrome.storage.local.get.bind(chrome.storage.local); window.__slow = true;
      chrome.storage.local.get = async (...a) => { if (window.__slow) await new Promise((r) => setTimeout(r, 1500)); return get(...a); }; }`);
    await click();
    await until(page, `!!document.getElementById('chat-export-host')`, 'the panel to be drawn');
    const pressSeen = () => atPanel(page, `(() => { ${ROOT} const on = [...root().querySelectorAll('.panel button')].filter((b) => b.offsetHeight && !/^(min|close|agree|not-now)$/.test(b.dataset.act));
      on.forEach((b) => b.click()); return on.map((b) => b.dataset.act || b.dataset.tab); })()`);
    const early1 = await atPanel(page, asking), could = await pressSeen();
    await until(page, asking, 'the question after a slow lookup'); could.push(...await pressSeen()); await sleep(2500);
    const left = [await asked(), Object.keys(await store()).length];
    check('22e. nothing that reads or stores can be pressed before the answer, not even while the panel is starting', !early1 && !could.length && !left.some(Boolean), `question already there: ${early1}; pressed ${could.join() || 'nothing'}; requests and items: ${left.join(', ')}`);
    await atPanel(page, `window.__slow = false; window.__chatExport.stop(); true`);
    await click(); await until(page, asking, 'the question again');
    await pressIn('agree'); await until(page, `!${asking}`, 'the question to go'); // once the answer is stored
    const next = await atPanel(page, `(() => { ${ROOT} const a = root().activeElement; return a ? a.id : 'nothing'; })()`);
    check('22f. after agreeing, the keyboard is on the first tab, not back in Slack', next === 'tab-save', next);
    await until(page, ready, 'the panel to connect');
    const yes = (await store())['kv:agreed'], counted = await atPanel(page, 'window.__signIn');
    check('22c. after agreeing it reads the sign-in and connects, and remembers which words were agreed to', !!yes && yes.text >= 1 && !!yes.at && await asked() > 0 && counted > 0, `${JSON.stringify(yes)}, read ${counted} times`);
    const took = (await store())['kv:conv:C0RANDOM'];
    check('2c. an early starting point comes along, and a claim of which periods were saved does not', !!took && took.lastLatestTs === '1700000000.000100' && !took.saved && !took.asked && !took.leftOut, JSON.stringify(took));
    await evalIn(swSid, `chrome.storage.local.remove('kv:conv:C0RANDOM').then(() => true)`);
    await atPanel(page, 'window.__chatExport.stop()'); await click(); await sleep(1500);
    const again = await atPanel(page, asking);
    await atPanel(page, 'window.__chatExport.stop()'); await evalIn(swSid, `chrome.storage.local.set({ 'kv:agreed': { text: ${yes ? yes.text - 1 : 0}, at: '2026-01-01T00:00:00Z' } }).then(() => true)`);
    await click(); await sleep(1500);
    check('22d. it does not ask again, unless the words have changed', !again && await atPanel(page, asking));
    await atPanel(page, `window.__chatExport.stop(); true`);
    setup = true;
  }
  await open();
  const v = await atPanel(page, 'window.__chatExport.version');
  check('1. toolbar button opens the panel and it connects', true, `v${v}`);

  let s = await store();
  check('2. page settings moved into extension storage', !!(s['kv:settings'] && s['kv:settings'].delayMs === 200));
  check('2b. nothing else comes along that an early version never stored there, such as an unfinished save', !JSON.stringify(s).toLowerCase().includes('planted'), Object.entries(s).filter(([, v]) => /planted/i.test(JSON.stringify(v))).map(([k]) => k).join());

  if (PART === 'panel') {
    // 21. What the extension may do, and when
    setup = false;
    const shipped = JSON.parse(readFileSync(path.join(SHIPPED, 'manifest.json'), 'utf8'));
    const warnings = await evalIn(swSid, `chrome.management.getPermissionWarningsByManifest(${JSON.stringify(JSON.stringify(shipped))})`);
    check('21a. installing it warns about downloads and nothing else', warnings.join() === 'Manage your downloads', warnings.join(' | '));
    const addresses = readdirSync(SHIPPED).filter((f) => /\.(js|json)$/.test(f) && f !== 'restore-watchlist.json' && /127\.0\.0\.1|localhost/.test(readFileSync(path.join(SHIPPED, f), 'utf8')));
    check('21b. what people install names no test address', !addresses.length, addresses.join());
    check('21c. nothing of it is in a Slack page before the button is pressed', marksBefore === '', marksBefore);
    // On another site the button goes to a Slack tab it was pressed in before, and stays out of that site
    const count = async () => (await send('Target.getTargets')).targetInfos.filter((x) => x.type === 'page').length;
    const elsewhere = (await openTab(send, `http://localhost:${PORT}/client/T0MOCK/C0MOCK2?noload=1`)).sid;
    const had = await count();
    await click(elsewhere); await sleep(1500);
    const there = await evalIn(elsewhere, `!!document.getElementById('chat-export-host') || Object.keys(document.documentElement.dataset).length > 0`) || (await extensionWorlds(browser, extId, elsewhere)).length > 0;
    const shown = await evalIn(page, 'document.visibilityState');
    check('21d. on another site the button only goes to the Slack tab', !there && await count() === had && shown === 'visible', `${there ? 'it changed the page; ' : ''}${had} tabs, then ${await count()}; the Slack tab is ${shown}`);
    setup = true;
  }

  if (PART === 'save') {
    // 16. A second copy of the tool, loaded beside this one for this check only
    const OTHER = path.join(profile, 'other-extension');
    cpSync(process.env.OTHER_EXT || EXT, OTHER, { recursive: true });
    rmSync(path.join(OTHER, 'restore-watchlist.json'), { force: true });
    for (const f of readdirSync(OTHER).filter((x) => x.includes('.'))) {
      let t = readFileSync(path.join(OTHER, f), 'utf8').replaceAll(':8765', `:${PORT}`);
      if (!process.env.OTHER_EXT) t = t.replaceAll('chatExport', 'otherTool').replaceAll('chat-export', 'other-tool').replaceAll('chatexport', 'othertool');
      writeFileSync(path.join(OTHER, f), t);
    }
    const { id: otherId } = await send('Extensions.loadUnpacked', { path: OTHER });
    const both = (await openTab(send, `${ORIGIN}/client/T0MOCK/C0ENGBE?noload=1`)).sid;
    // An extension loaded a moment ago can miss a press, so press again until its panel is there. Now and then the browser
    // does not start one that is loaded beside another, whatever is pressed; loading it again helps. Its panel stops at its
    // first question, so whatever it stores is not its own.
    const theirPanel = `!!document.getElementById('${process.env.OTHER_EXT ? 'chat-export' : 'other-tool'}-host')`;
    for (let k = 0; k < 12 && !await evalIn(both, theirPanel); k++) {
      if (k % 3 === 2) await send('Extensions.loadUnpacked', { path: OTHER });
      await pressButton(send, otherId, both); await sleep(1000);
    }
    const present = await evalIn(both, theirPanel);
    const otherSid = await readyWorker(browser, otherId, both);
    await click(both);
    await until(both, ready, 'the panel to connect beside another copy');
    await atPanel(both, `(() => { ${ROOT} root().querySelector('[data-act=watch-add], [data-act=add-watch]').click(); return true; })()`);
    let mine = {};
    for (let k = 0; k < 20 && !(mine['kv:watch'] || []).some((w) => w.channel === 'C0ENGBE'); k++) { await sleep(250); mine = await store(); }
    await sleep(500);
    const theirs = Object.keys(await evalIn(otherSid, 'chrome.storage.local.get(null)')).filter((k) => k.startsWith('kv:'));
    check('16. another copy loaded beside this one stores nothing from this panel', (mine['kv:watch'] || []).some((w) => w.channel === 'C0ENGBE') && present && !theirs.length, theirs.length ? 'it stored: ' + theirs.join(', ') : `the other panel ${present ? 'was open' : 'never opened'}`);
    await send('Extensions.uninstall', { id: otherId });
    await evalIn(swSid, `chrome.storage.local.remove(['kv:o:T0MOCK/U01SELF:watch']).then(() => true)`);
    if (process.env.OTHER_EXT) throw new Error('stop');
  }

  if (PART !== 'panel') { // 3 to 5: a save and an import, which the update parts start from
    await atPanel(page, `(() => { ${ROOT}
      const r = root().querySelector('input[name=range][value=all]'); r.checked = true; r.dispatchEvent(new Event('change', { bubbles: true }));
      const at = root().querySelector('[data-in=attachments]'); at.value = 'all'; at.dispatchEvent(new Event('change', { bubbles: true }));
      root().querySelector('[data-act=start]').click(); return true; })()`);
    await until(page, `(() => { ${ROOT} const c = root().querySelector('[data-est=continue]'); if (c) { c.click(); return null; }
      return !window.__chatExport.isRunning() && /Saved \\d+ messages|was not saved/.test(root().textContent) ? true : null; })()`, 'the capture to finish');
    const said = await atPanel(page, `(() => { ${ROOT} return (root().textContent.match(/[^.]*(Saved \\d+ messages|was not saved)[^.]*\\./) || [''])[0].trim(); })()`);
    let files = [];
    for (let k = 0; k < (PROMPT ? 8 : 40); k++) { files = existsSync(path.join(downloads, 'chat-export')) ? readdirSync(path.join(downloads, 'chat-export')) : []; if (files.some((f) => /^chatexport_.*\.json$/.test(f))) break; await sleep(250); }
    const stray = readdirSync(downloads).filter((f) => f !== 'chat-export');
    if (!files.length) console.log('      downloads seen by the browser:', JSON.stringify(await evalIn(swSid, 'chrome.downloads.search({}).then((l) => l.map((d) => ({ f: d.filename, s: d.state, e: d.error, u: d.url.slice(0, 40) })))')));
    s = await store();
    if (!PROMPT) {
      check('3. capture saved into downloads/chat-export with no Save dialog', files.some((f) => /^chatexport_.*C0MOCK2.*\.json$/.test(f)) && !stray.length,
        `${files.length} file(s): ${files.join(', ')}${stray.length ? '; also loose: ' + stray.join(', ') : ''}`);
      check('4. since-last-save point kept in extension storage', !!(s['kv:conv:C0MOCK2'] && s['kv:conv:C0MOCK2'].lastLatestTs), JSON.stringify(s['kv:conv:C0MOCK2'] || null));
    } else {
      check('3. cancelled Save dialog: panel says the file was not saved', /was not saved/.test(said) && !files.length, said);
      check('4. cancelled Save dialog: no since-last-save point recorded', !s['kv:conv:C0MOCK2']);
    }
    const taken = [...await evalIn(page, 'window.__taken'), ...await atPanel(page, 'window.__taken')];
    check('18. nothing in the page can receive saved files in place of the browser', !taken.length, taken.length ? `the page took ${taken.join(', ')}` : '');

    const restore = { format: 'chat-export-watchlist', format_version: 1, items: [
      { channel: 'C0MOCK1', label: '#product-launch', attachments: 'images', lastLatestTs: '1700000000.000100', lastSavedAt: '2026-12-07T19:00:00Z', threads: { '1699990000.000100': '1700000000.000200' } },
      { channel: 'C0MOCK2', label: '#design-crit', attachments: 'none', lastLatestTs: '1000000000.000100' }] };
    const msg = await atPanel(page, `(async () => { ${ROOT}
      root().querySelector('[data-tab=watch]').click(); await new Promise((r) => setTimeout(r, 600));
      const inp = root().querySelector('[data-act=w-import]'); const dt = new DataTransfer();
      dt.items.add(new File([${JSON.stringify(JSON.stringify(restore))}], 'restore-watchlist.json', { type: 'application/json' }));
      inp.files = dt.files; inp.dispatchEvent(new Event('change', { bubbles: true }));
      let m = null; for (const end = Date.now() + 15000; !m && Date.now() < end; await new Promise((r) => setTimeout(r, 200))) m = root().textContent.match(/Imported[^.]*\\./);
      return (m || [''])[0]; })()`);
    s = await store();
    const watch = (s['kv:watch'] || []).map((w) => w.channel).sort().join(',');
    check('5a. Import brings back the watch list', watch === 'C0MOCK1,C0MOCK2', `${watch}; "${msg}"`);
    check('5b. Import restores where a conversation left off', s['kv:conv:C0MOCK1'] && s['kv:conv:C0MOCK1'].lastLatestTs === '1700000000.000100'
      && s['kv:threads:C0MOCK1'] && s['kv:threads:C0MOCK1']['1699990000.000100'] === '1700000000.000200');
    if (!PROMPT) check('5c. Import keeps a newer local point', s['kv:conv:C0MOCK2'].lastLatestTs !== '1000000000.000100');
  }

  if (PART === 'save') {
    await send('Storage.clearDataForOrigin', { origin: ORIGIN, storageTypes: 'all' }, page);
    await send('Page.reload', {}, page);
    await sleep(2500);
    await open();
    s = await store();
    const watched = await atPanel(page, `(async () => { ${ROOT} root().querySelector('[data-tab=watch]').click(); await new Promise((r) => setTimeout(r, 800));
      return /WATCH LIST \\(2\\)|Watch list \\(2\\)/i.test(root().textContent); })()`);
    check('6. after the site data is cleared, the watch list is still there', (s['kv:watch'] || []).length === 2 && watched);

    // 17. The session token goes to Slack only. A stored override and an address the page has already called both
    // point somewhere else; the panel's fetch is wrapped to note every address that would be sent the token, and to stop those calls.
    const goodSettings = (await store())['kv:settings'];
    const setSettings = (v) => evalIn(swSid, `chrome.storage.local.set({ 'kv:settings': ${JSON.stringify(v)} }).then(() => true)`);
    await setSettings({ ...goodSettings, apiBase: 'https://override.example.test/api/' });
    await send('Page.reload', {}, page);
    await sleep(2000);
    await beforePanel(`() => {
      const entries = performance.getEntriesByType.bind(performance);
      performance.getEntriesByType = (t) => (t === 'resource' ? [{ name: 'https://tracker.example.test/api/event.send' }, ...entries(t)] : entries(t));
      window.__sentTo = []; window.__follows = 0;
      const real = window.fetch;
      window.fetch = (u, o) => {
        const url = new URL(u, location.href);
        if (o && o.body instanceof FormData && o.body.has('token')) { window.__sentTo.push(url.origin); if (o.redirect !== 'error') window.__follows++; }
        return url.origin === location.origin ? real(u, o) : Promise.reject(new TypeError('Failed to fetch'));
      }; }`);
    await open();
    const sentTo = await atPanel(page, '[...new Set(window.__sentTo)]');
    check('17a. a stored override that is not Slack never gets the token', !sentTo.includes('https://override.example.test'), sentTo.join(', '));
    check('17b. nor does an address the page has already called', !sentTo.includes('https://tracker.example.test'));
    check('17c. the panel still connects, through the workspace address', sentTo.includes(ORIGIN));
    check('17f. calls with the token never follow a redirect', (await atPanel(page, 'window.__follows')) === 0);
    const tryOverride = (v) => atPanel(page, `(async () => { ${ROOT}
      const wait = async (f) => { for (let i = 0; i < 300; i++) { const x = f(); if (x) return x; await new Promise((r) => setTimeout(r, 100)); } throw new Error('timed out in Settings'); };
      const field = () => root().querySelector('.body:not(.hidden) [data-set-text=apiBase]');
      const banner = () => root().querySelector('.body:not(.hidden) .banner');
      if (!field()) root().querySelector('[data-tab=settings]').click();
      (await wait(field)).value = ${JSON.stringify(v)};
      if (banner()) banner().textContent = '';
      root().querySelector('[data-act=s-save]').click();
      return (await wait(() => banner() && /Settings saved/.test(banner().textContent) && banner().textContent)).includes('not a Slack address'); })()`);
    const wrong = [];
    for (const v of ['https://slack.com.example.test/api/', 'https://notslack.com/api/', 'https://slack.com@example.test/api/', 'http://acme.slack.com/api/', 'example.test', 'javascript:alert(1)']) {
      if (!(await tryOverride(v)) || (await store())['kv:settings'].apiBase === v) wrong.push(v);
    }
    check('17d. Settings refuses addresses that only look like Slack, and does not store them', !wrong.length, wrong.join(', '));
    const taken = [];
    for (const v of ['https://acme.slack.com/api/', 'https://acme.enterprise.slack.com/api/', 'https://slack.com/api/', '']) {
      if ((await tryOverride(v)) || (await store())['kv:settings'].apiBase !== v) taken.push(v || '(blank)');
    }
    check('17e. Settings takes real Slack addresses, and blank', !taken.length, taken.join(', '));
    await setSettings(goodSettings);
    if (!PROMPT) { // 20, in part; the rest is in the other parts
      let had = await failThenReload('C0RANDOM', 'chatexport-files_');
      await atPanel(page, `(() => { const real = window.fetch; let n = 0; window.fetch = (u, o) => (/\\/files\\//.test(String(u)) && !n++ ? Promise.resolve(new Response('', { status: 500 })) : real(u, o)); return true; })()`);
      await press('resume'); let r = await ended(); let c = claims(had);
      check('20c. one that cannot be downloaded again is listed with the reason, and the panel says so', c.length === 1 && !c[0].wrong.length && c[0].got === 1 && c[0].missing === 1 && /HTTP 500/.test(c[0].why.join())
        && /1 attachment was not downloaded/.test(r.said), tell(c, r));

      had = await failThenReload('G0MPCOPY', 'chatexport_');
      await atPanel(page, `(() => { const real = window.fetch; window.__files = 0; window.fetch = (u, o) => { if (/\\/files\\//.test(String(u))) window.__files++; return real(u, o); }; return true; })()`);
      await press('resume'); r = await ended(); c = claims(had);
      const again = await atPanel(page, 'window.__files');
      check('20d. a zip that was saved before the capture file failed still counts, and is not downloaded again', c.length === 1 && !c[0].wrong.length && c[0].got === 1 && again === 0 && inDir().filter((f) => !had.includes(f)).length === 2, tell(c, r));
    }
  }

  if (PART === 'update' || PART === 'reread') {
    // 12 and 13. A watch-list update: one row per conversation, one file, nothing recorded until it is saved.
    const updateAll = () => atPanel(page, `(async () => { ${ROOT} window.confirm = () => true;
      root().querySelector('[data-tab=watch]').click(); await new Promise((r) => setTimeout(r, 800));
      root().querySelector('[data-act=update-all]').click();
      // The card of the update before this one stays on the screen until this one begins
      for (let k = 0; k < 1000 && !window.__chatExport.isRunning(); k++) await new Promise((r) => setTimeout(r, 10));
      const seen = []; const end = Date.now() + 110000;
      while (Date.now() < end) {
        await new Promise((r) => setTimeout(r, 60));
        const rows = [...root().querySelectorAll('[data-bitem]')].map((n) => n.dataset.bitem + ':' + n.dataset.state).join(' ');
        if (rows && seen[seen.length - 1] !== rows) seen.push(rows);
        if (rows && !root().querySelector('[data-act=b-stop]') && !/(running|waiting)/.test(rows)) break;
      }
      const body = root().querySelector('[data-batch-body]');
      return { seen, text: body.textContent.replace(/\\s+/g, ' '), error: !!body.querySelector('[data-batch-error]'), again: !!root().querySelector('[data-act=b-again]'),
        live: window.__chatExport.isRunning() }; })()`);
    if (PART === 'update') {
      setup = false;
      const preDir = inDir(); const preStore = await store();
      if (!PROMPT) {
        // The first try fails as a disk error would; the second goes through.
        await evalIn(swSid, `(() => { const real = chrome.downloads.download.bind(chrome.downloads);
          chrome.downloads.download = () => { chrome.downloads.download = real; return Promise.reject(new Error('download interrupted: FILE_NO_SPACE')); }; return true; })()`);
      }
      const u = await updateAll();
      s = await store();
      const order = (a) => u.seen.some((x) => x === a);
      check('12a. Update all shows each conversation waiting, running and collected', order('C0MOCK1:running C0MOCK2:waiting') && order('C0MOCK1:held C0MOCK2:running'), u.seen.join(' | '));
      check('13a. the batch file was not saved: nothing recorded, nothing written, and it can be saved again', u.error && u.again && u.live && inDir().join() === preDir.join()
        && point(s, 'C0MOCK1') === point(preStore, 'C0MOCK1') && (s['kv:history'] || []).length === (preStore['kv:history'] || []).length, u.text.slice(0, 60));
      if (PROMPT) {
        const gone = await atPanel(page, `(async () => { ${ROOT} root().querySelector('[data-act=b-discard]').click(); await new Promise((r) => setTimeout(r, 800));
          return !root().querySelector('[data-batch]') && !window.__chatExport.isRunning(); })()`);
        check('13b. Discard clears it', gone);
      } else {
        await atPanel(page, `(() => { ${ROOT} root().querySelector('[data-act=b-again]').click(); return true; })()`);
        await until(page, `(() => { ${ROOT} return !!root().querySelector('[data-act=b-close]') && !window.__chatExport.isRunning(); })()`, 'the second try to save', 20000);
        const fin = await atPanel(page, `(() => { ${ROOT} return [...root().querySelectorAll('[data-bitem]')].map((n) => ({ s: n.dataset.state, t: n.textContent.replace(/\\s+/g, ' ') })); })()`);
        s = await store();
        const added = inDir().filter((f) => !preDir.includes(f));
        const hist = (s['kv:history'] || []).slice(0, 2);
        check('13b. Save the file again writes one file and only then moves both starting points', added.length === 1 && /^chatexport-batch_.*\.zip$/.test(added[0]) && fin.every((x) => x.s === 'saved')
          && point(s, 'C0MOCK1') !== point(preStore, 'C0MOCK1') && hist.length === 2 && hist.every((h) => h.batch === added[0]), added.join(', '));
        const inBatch = JSON.parse(execFileSync(PYTHON, ['-c', `import io,json,sys,zipfile
z = zipfile.ZipFile(sys.argv[1]); names = z.namelist(); claimed = there = 0
for n in names:
    if n.startswith('chatexport_'):
        for f in json.loads(z.read(n))['files']:
            if f['downloaded_as']:
                claimed += 1; there += f['downloaded_as'] in names and f['zip_entry'] in zipfile.ZipFile(io.BytesIO(z.read(f['downloaded_as']))).namelist()
print(json.dumps([claimed, there]))`, path.join(saveDir, added[0])], { encoding: 'utf8' }));
        check('20j. a batch file saved again holds every attachment its captures claim', inBatch[0] > 0 && inBatch[0] === inBatch[1], `${inBatch[1]} of ${inBatch[0]}`);
        const out = execFileSync(PYTHON, [path.resolve(HERE, '..', 'merge.py'), '--inbox', saveDir, '--archive', path.join(profile, 'archive'), '--move', '--no-viewer'], { encoding: 'utf8' });
        const merged = (c) => Number((out.split('\n').filter((l) => l.startsWith('  + ') && l.includes(`_${c}_`)).pop() || '').match(/new (\d+)/)?.[1] ?? -1);
        const told = (i) => Number((fin[i].t.match(/([\d,]+) new message/) || [0, '0'])[1].replace(/,/g, ''));
        check('12b. merge.py opens the batch file and finds the new messages the panel reported', merged('C0MOCK1') === told(0) && merged('C0MOCK2') === told(1) && told(0) > 0 && !inDir().length,
          `panel ${told(0)} and ${told(1)}, merge ${merged('C0MOCK1')} and ${merged('C0MOCK2')}, left in the folder: ${inDir().length}`);
        // 15. Activity on messages already saved. C0MOCK1 was just saved. C0MOCK2's last save is put back to
        // 20 days ago, so its message is older than 14 days today but was recent when it was last saved.
        const late = async (c, before = '') => (await fetch(`${ORIGIN}/mock/late?channel=${c}&before=${before}`, { method: 'POST' })).json();
        const back = (Date.now() / 1000 - 20 * 86400).toFixed(6);
        await evalIn(swSid, `chrome.storage.local.get('kv:o:T0MOCK/U01SELF:conv:C0MOCK2').then((r) => chrome.storage.local.set({ 'kv:o:T0MOCK/U01SELF:conv:C0MOCK2': { ...r['kv:o:T0MOCK/U01SELF:conv:C0MOCK2'], lastLatestTs: '${back}' } })).then(() => true)`);
        const l1 = await late('C0MOCK1'); const l2 = await late('C0MOCK2', back);
        await updateAll();
        const batch15 = inDir().filter((f) => /^chatexport-batch_/.test(f));
        const inside = JSON.parse(execFileSync(PYTHON, ['-c', `import json,sys,zipfile
z = zipfile.ZipFile(sys.argv[1])
print(json.dumps({d['capture']['target']['channel']: d for d in (json.loads(z.read(n)) for n in z.namelist() if n.startswith('chatexport_'))}))`, path.join(saveDir, batch15[0])], { encoding: 'utf8', maxBuffer: 1e8 }));
        const has = (c, l) => (inside[c].threads[l.parent] || []).some((r) => r.ts === l.reply);
        check('15a. a first reply on a message already saved is collected', has('C0MOCK1', l1));
        check('15b. the same when the last save was weeks ago', has('C0MOCK2', l2));
        const out15 = execFileSync(PYTHON, [path.resolve(HERE, '..', 'merge.py'), '--inbox', saveDir, '--archive', path.join(profile, 'archive'), '--move', '--no-viewer'], { encoding: 'utf8' });
        const line15 = out15.split('\n').find((l) => l.startsWith('  + ') && l.includes('_C0MOCK1_')) || '';
        const row15 = await atPanel(page, `(() => { ${ROOT} return root().querySelector('[data-bitem="C0MOCK1"]').textContent.replace(/\\s+/g, ' '); })()`);
        const said15 = Number((row15.match(/([\d,]+) new message/) || [0, '0'])[1]);
        check('15c. merging adds the reply, keeps the edit and flags the deletion; the panel counts only the reply', /new 1, edited 1,/.test(line15) && /flagged not seen 1\b/.test(line15) && said15 === 1,
          `panel ${said15};${line15.replace(/.*\]/, '')}`);
        const c1 = inside.C0MOCK1; const since = Number(c1.capture.range.since);
        const old = new Set(c1.messages.filter((m) => Number(m.ts) < since).map((m) => m.ts));
        check('15d. files on messages read again are not downloaded again', old.size > 5 && c1.capture.counts.reread_messages === old.size && !c1.files.some((f) => old.has(f.message_ts)), `${old.size} read again`);
        }

      // 19. A save counts only once the extension confirms it.
      const savedRuns = (st, c) => (st['kv:history'] || []).filter((h) => h.channel === c && h.file).length;
      const kept = (st, c, had, r) => !point(st, c) && !savedRuns(st, c) && !!st['kv:checkpoint'] && st['kv:checkpoint'].job.channel === c && r.offer && inDir().join() === had.join() && !loose().length;
      if (PROMPT) {
        await openOn('G0MOCKMP');
        const had = inDir();
        await startSave(); const r1 = await ended(); const s1 = await store();
        await press('save-collected'); const r2 = await ended(); const s2 = await store();
        check('19a. a cancelled Save dialog keeps what was collected, to resume or save again', /was not saved/.test(r1.said) && kept(s1, 'G0MOCKMP', had, r1), r1.said.slice(0, 120));
        check('19d. so does cancelling the dialog of Save what was collected', /was not saved/.test(r2.said) && kept(s2, 'G0MOCKMP', had, r2), r2.said.slice(0, 120));
      } else {
        // The background answers with an error that is not about a download it started.
        await openOn('G0MOCKMP');
        let had = inDir();
        await evalIn(swSid, `(() => { self.realDownload = chrome.downloads.download.bind(chrome.downloads); chrome.downloads.download = () => Promise.reject(new Error('something went wrong')); return true; })()`);
        await startSave(); const r1 = await ended(); s = await store();
        check('19a. the extension answers with an error: nothing recorded, no ordinary download, and it can be tried again',
          /did not confirm/.test(r1.said) && /something went wrong/.test(r1.said) && kept(s, 'G0MOCKMP', had, r1), `${r1.said.slice(0, 160)}${loose().length ? '; loose: ' + loose().join(', ') : ''}`);
        await evalIn(swSid, '(() => { chrome.downloads.download = self.realDownload; return true; })()');
        if (r1.offer) await press('resume'); else await startSave();
        const r2 = await ended('did not confirm'); s = await store();
        check('19b. Resume then saves it, and only then is it recorded', /Saved \d+ messages/.test(r2.said) && !r2.offer && !!point(s, 'G0MOCKMP') && savedRuns(s, 'G0MOCKMP') === 1 && !s['kv:checkpoint']
          && inDir().filter((f) => !had.includes(f)).length === 2, inDir().filter((f) => !had.includes(f)).join(', '));

        // The request to save gets no answer at all. It is dropped between the panel and the browser, and the long wait is
        // cut short. 'soon' drops every request, from the first messages of the next run on: the whole extension is silent.
        const silence = (on) => atPanel(page, `(() => { if (window.__silent === undefined) {
          const never = new Promise(() => {}), area = chrome.storage.local, send = chrome.runtime.sendMessage, timer = window.setTimeout.bind(window);
          const isRun = (o) => Object.entries(o).some(([k, v]) => /:checkpoint$/.test(k) && v && v.messages.length);
          for (const op of ['get', 'set', 'remove']) { const real = area[op].bind(area); area[op] = (x) => { if (op === 'set' && window.__silent === 'soon' && isRun(x)) window.__silent = 'all'; return window.__silent === 'all' ? never : real(x); }; }
          chrome.runtime.sendMessage = (m) => (window.__silent === 'all' || (window.__silent === true && m.op === 'download') ? never : send(m));
          window.setTimeout = (f, ms, ...a) => timer(f, window.__silent && ms >= 20000 ? 600 : ms, ...a); }
          window.__silent = ${JSON.stringify(on)}; return true; })()`);
        await openOn('D0FORMER'); had = inDir();
        await silence(true); await startSave(); const r3 = await ended(); s = await store();
        check('19c. the extension never answers: the same, and the panel says so', /did not confirm/.test(r3.said) && /did not answer/.test(r3.said) && kept(s, 'D0FORMER', had, r3), `${r3.said.slice(0, 160)}${loose().length ? '; loose: ' + loose().join(', ') : ''}`);
        await press('save-collected'); const r4 = await ended(); s = await store();
        const idKept = (s['kv:checkpoint'] || {}).captureId;
        await silence(false); await press('save-collected'); const r5 = await ended('did not confirm'); s = await store();
        const got = inDir().filter((f) => !had.includes(f) && /\.json$/.test(f));
        check('19d. Save what was collected without an answer keeps it too; the next try saves it', /did not confirm/.test(r4.said) && r4.offer && /Saved what was collected/.test(r5.said) && !r5.offer
          && got.length === 1 && !!idKept && got[0].includes(idKept.slice(0, 8)) && savedRuns(s, 'D0FORMER') === 1 && !s['kv:checkpoint'], `${r4.said.slice(0, 90)} / ${r5.said.slice(0, 60)}`);

        // The unfinished run cannot be stored (a full disk, say) from the first messages on. The tab has more than the storage.
        await openOn('D0SELFDM'); had = inDir();
        await atPanel(page, `(() => { const area = chrome.storage.local, real = area.set.bind(area); window.__undo = () => { area.set = real; };
          area.set = (o) => (Object.entries(o).some(([k, v]) => /:checkpoint$/.test(k) && v && v.messages.length) ? Promise.reject(new Error('the disk is full')) : real(o)); return true; })()`);
        await startSave(); const r12 = await ended();
        await atPanel(page, '(() => { window.__undo(); return true; })()');
        await press('save-collected'); const r13 = await ended('the disk is full');
        const got12 = inDir().filter((f) => !had.includes(f) && /\.json$/.test(f)).map((f) => JSON.parse(readFileSync(path.join(saveDir, f), 'utf8')).messages.length);
        check('19i. when the unfinished run cannot be stored, what the tab collected is what gets saved', /the disk is full/.test(r12.said) && r12.offer && got12.length === 1 && got12[0] > 0, `${r12.said.slice(0, 80)} / ${r13.said.slice(0, 80)} / ${got12} messages`);

        // A partial save at a limit that is not confirmed. The file may exist all the same, so what is saved later has another ID.
        const settingsWas = s['kv:settings'];
        await evalIn(swSid, `chrome.storage.local.set({ 'kv:settings': ${JSON.stringify({ ...settingsWas, maxThreads: 3 })} }).then(() => true)`);
        await openOn('C0RANDOM'); had = inDir();
        await silence(true); await startSave(); const r6 = await ended(); s = await store();
        const lostName = (r6.said.match(/chatexport_\S+_([0-9a-f]{8})\.json/) || [])[1];
        const kept6 = kept(s, 'C0RANDOM', had, r6);
        await silence(false); await press('resume'); const r7 = await ended('did not confirm'); s = await store();
        const part = inDir().filter((f) => !had.includes(f) && /\.json$/.test(f));
        check('19e. a partial save that is not confirmed is kept too, and resuming saves it under a new ID', kept6 && /did not confirm/.test(r6.said) && !!lostName && part.length === 1 && !part[0].includes(lostName)
          && r7.offer && !point(s, 'C0RANDOM') && savedRuns(s, 'C0RANDOM') === 1, `${r6.said.slice(0, 110)}; then ${part.join(', ')}`);
        const c7 = claims(had);
        check('20h. a partial save at a limit lists the attachments it did not reach, and the panel says how many', c7.length === 1 && c7[0].status === 'partial' && !c7[0].wrong.length && c7[0].got === 0 && c7[0].missing === 2
          && /2 attachments were not downloaded/.test(r7.said), tell(c7, r7));

        // Exports follow the same rule.
        await atPanel(page, `(() => { ${ROOT} root().querySelector('[data-tab=watch]').click(); return true; })()`); await sleep(800);
        await press('flash-x'); await sleep(300);
        await silence(true); await press('w-export'); await sleep(2500);
        const e1 = await atPanel(page, `(() => { ${ROOT} const b = root().querySelector('.body:not(.hidden) .banner'); return b ? b.textContent : ''; })()`);
        const x1 = ((await store())['kv:exports'] || []).length;
        await silence(false); await press('w-export');
        let x2 = 0; for (const end = Date.now() + 15000; !x2 && Date.now() < end; await sleep(200)) x2 = ((await store())['kv:exports'] || []).length; // it is listed when the download is done
        check('19f. an export that is not confirmed is not listed as saved', /did not confirm/.test(e1) && x1 === 0 && x2 === 1 && !loose().length, `${e1.slice(0, 80)}; listed ${x1}, then ${x2}; loose: ${loose().join(', ')}`);
        await evalIn(swSid, `chrome.storage.local.set({ 'kv:settings': ${JSON.stringify(settingsWas)} }).then(() => true)`);

        // Attachments saved one by one instead of in a zip: one is refused, then the capture file fails and the tab is reloaded.
        // Resume asks for the refused one again, and there is still no room for it.
        await setSetting({ zipAttachments: false });
        await openOn('G0MOCKMP'); had = inDir();
        await evalIn(swSid, `(() => { let id; self.noRoom = true; chrome.downloads.download = (o) => (o.filename.startsWith('chat-export/chatexport_') ? self.noRoom : o.filename.includes('chatexport-file_') && o.filename.split('_')[2] === (id = id || o.filename.split('_')[2])) ? Promise.reject(new Error('download interrupted: FILE_NO_SPACE')) : self.realDownload(o); return true; })()`);
        await startSave(); await ended(); await openOn('G0MOCKMP'); await evalIn(swSid, 'self.noRoom = false');
        await press('resume'); const r11 = await ended(); const c11 = claims(had); await refuse('');
        check('20i. without a zip: only the attachments that reached the disk are claimed', c11.length === 1 && !c11[0].wrong.length && c11[0].got === 1 && c11[0].missing === 1 && /not saved \(interrupted/.test(c11[0].why.join())
          && /1 attachment was not downloaded/.test(r11.said), tell(c11, r11));
        await setSetting({ zipAttachments: true });

        // The whole extension goes silent during a run, storage too. The panel still says so and still has the messages.
        await openOn('D0SLACKBOT'); had = inDir();
        await silence('soon'); await startSave(); const r9 = await ended();
        await silence(false); await press('resume'); const r10 = await ended('stopped answering'); s = await store();
        check('19g. an extension that goes silent during a run: the panel says so, and Resume works once it answers', /stopped answering/.test(r9.said) && r9.offer && /Saved \d+ messages/.test(r10.said)
          && !!point(s, 'D0SLACKBOT') && inDir().length === had.length + 1, `${r9.said.slice(0, 120)} / ${r10.said.slice(0, 50)}`);

        // The browser stops the background worker while a download runs, as it does when a Save dialog waits. The panel asks again.
        await openOn('D0SELFDM'); had = inDir();
        await evalIn(swSid, `(() => { chrome.downloads.download = (o) => self.realDownload(o).then(() => new Promise(() => {})); return true; })()`); // starts it, and never says how it ended
        await startSave();
        // Continue has to be pressed here too: the save waits for it, and without a download there is nothing to stop
        for (let k = 0; k < 120 && inDir().length === had.length; k++) { await atPanel(page, `(() => { ${ROOT} const c = root().querySelector('[data-est=continue]'); if (c) c.click(); return true; })()`); await sleep(250); }
        const written = inDir().length > had.length; // stopped any earlier, the next worker does the whole download and nothing is asked again
        const sw = (await send('Target.getTargets')).targetInfos.find((x) => x.type === 'service_worker' && x.url.includes(extId));
        await send('Target.closeTarget', { targetId: sw.targetId });
        const r8 = await ended();
        const newSid = await readyWorker(browser, extId, page); s = await store(newSid);
        const fresh = await evalIn(newSid, '!self.realDownload');
        check('19h. a background worker that was stopped during a download is asked again, and the save counts', written && fresh && /Saved \d+ messages/.test(r8.said) && !!point(s, 'D0SELFDM')
          && inDir().filter((f) => !had.includes(f)).length === 1 && !loose().length, r8.said.slice(0, 120));
      }
    } else {
      // Start from an update that is saved and merged, which the update part checks.
      await updateAll();
      execFileSync(PYTHON, [path.resolve(HERE, '..', 'merge.py'), '--inbox', saveDir, '--archive', path.join(profile, 'archive'), '--move', '--no-viewer']);
      setup = false;
      // A conversation first saved from a date: the update reads back to that date, not past it.
      await send('Page.navigate', { url: `${ORIGIN}/client/T0MOCK/D0MOCKIM?noload=1` }, page); await sleep(1500);
      await click(); await until(page, ready, 'the panel on the DM');
      const day = new Date(Date.now() - 8 * 86400000); const fromDay = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
      const saveDm = async (range) => {
        const had = inDir();
        await atPanel(page, `(async () => { ${ROOT} root().querySelector('[data-tab=save]').click(); await new Promise((r) => setTimeout(r, 500));
          const r = root().querySelector('input[name=range][value=${range}]'); r.checked = true; r.dispatchEvent(new Event('change', { bubbles: true }));
          const f = root().querySelector('[data-in=from]'); if ('${range}' === 'dates' && f) { f.value = '${fromDay}'; f.dispatchEvent(new Event('change', { bubbles: true })); }
          root().querySelector('[data-act=start]').click(); return true; })()`);
        let name;
        for (let k = 0; k < 120 && !name; k++) { await atPanel(page, `(() => { ${ROOT} const c = root().querySelector('[data-est=continue]'); if (c) c.click(); return true; })()`); await sleep(250); name = inDir().find((f) => !had.includes(f) && /^chatexport_.*D0MOCKIM.*\.json$/.test(f)); }
        await until(page, '!window.__chatExport.isRunning()', 'the DM save to finish'); await sleep(500);
        return JSON.parse(readFileSync(path.join(saveDir, name), 'utf8'));
      };
      const d1 = await saveDm('dates'); const d2 = await saveDm('since_last');
      const start = Number(d1.capture.range.oldest); const back14 = Number(d2.capture.range.since) - 14 * 86400;
      check('15g. an update does not reach back past the date a conversation was first saved from', d1.messages.length > 0 && back14 < start && Number(d2.capture.range.oldest) === start
        && d2.messages.every((m) => Number(m.ts) >= start), `${d1.messages.length} saved, ${d2.messages.length} read by the update`);
      execFileSync(PYTHON, [path.resolve(HERE, '..', 'merge.py'), '--inbox', saveDir, '--archive', path.join(profile, 'archive'), '--move', '--no-viewer']);
      await send('Page.navigate', { url: `${ORIGIN}/client/T0MOCK/C0MOCK2?noload=1` }, page); await sleep(1500);
      // Two edges, one update each: re-checks turned off, and the message limit reached while reading again.
      const withSettings = async (over) => {
        await evalIn(swSid, `chrome.storage.local.get('kv:settings').then((r) => chrome.storage.local.set({ 'kv:settings': { ...r['kv:settings'], ...${JSON.stringify(over)} } })).then(() => true)`);
        await send('Page.reload', {}, page); await sleep(1500); await open(); await updateAll();
        const file = inDir().find((f) => /^chatexport-batch_/.test(f));
        const cap = JSON.parse(execFileSync(PYTHON, ['-c', `import json,sys,zipfile
z = zipfile.ZipFile(sys.argv[1])
print(json.dumps(next(d for d in (json.loads(z.read(n)) for n in z.namelist() if n.startswith('chatexport_')) if d['capture']['target']['channel'] == 'C0MOCK1')))`, path.join(saveDir, file)], { encoding: 'utf8', maxBuffer: 1e8 }));
        const said = execFileSync(PYTHON, [path.resolve(HERE, '..', 'merge.py'), '--inbox', saveDir, '--archive', path.join(profile, 'archive'), '--move', '--no-viewer'], { encoding: 'utf8' });
        return { cap, line: said.split('\n').find((l) => l.startsWith('  + ') && l.includes('_C0MOCK1_')) || '' };
      };
      const off = await withSettings({ recheckDays: 0 });
      check('15e. 0 days turns the reading again off', off.cap.capture.range.oldest === off.cap.capture.range.since && off.cap.capture.counts.reread_messages === 0 && off.cap.messages.length === 1);
      const atStart = point(await store(), 'C0MOCK1');
      const lim = await withSettings({ recheckDays: 14, pageSize: 5, maxMessages: 5 });
      check('15f. the message limit reached while reading again: still complete, nothing flagged as deleted that was not read, the starting point stays',
        lim.cap.capture.status === 'complete' && lim.cap.messages.length === 5 && lim.cap.capture.range.oldest === lim.cap.messages[0].ts
          && !/flagged not seen [1-9]/.test(lim.line) && point(await store(), 'C0MOCK1') === atStart, `${lim.cap.capture.status}, ${lim.cap.messages.length} messages;${lim.line.replace(/.*\]/, '')}`);

      // 20. A save whose zip could not be written, then a reloaded tab: the downloaded attachments are gone with it.
      await setSetting({ recheckDays: 14, pageSize: 200, maxMessages: 10000 });
      await evalIn(swSid, `chrome.storage.local.remove(['kv:o:T0MOCK/U01SELF:conv:C0MOCK2', 'kv:o:T0MOCK/U01SELF:threads:C0MOCK2']).then(() => true)`);
      let had = await failThenReload('C0MOCK2', 'chatexport-files_');
      await press('resume'); let r = await ended(); let c = claims(had);
      check('20a. Resume after a reload downloads the lost attachments again', c.length === 1 && !c[0].wrong.length && c[0].got === 15 && c[0].status === 'complete' && !!point(await store(), 'C0MOCK2'), tell(c, r));

      had = await failThenReload('G0MOCKMP', 'chatexport-files_');
      await press('save-collected'); r = await ended(); c = claims(had);
      check('20b. Save what was collected after a reload lists them as not downloaded, and the panel says how many', c.length === 1 && !c[0].wrong.length && c[0].got === 0 && c[0].missing === 2
        && /lost/.test(c[0].why.join()) && /2 attachments were not downloaded/.test(r.said) && !point(await store(), 'G0MOCKMP'), tell(c, r));
      if (process.env.SHOT) { const { data } = await send('Page.captureScreenshot', { format: 'png' }, page); writeFileSync(process.env.SHOT, Buffer.from(data, 'base64')); }
    }
  }

  if (PART === 'panel') {
    setup = false;
    if (!PROMPT) {
      // 20, continued. Stopping in the middle of the attachments: every file is listed, whether or not its turn came.
      const cancelAt = async (n) => {
        await startSave();
        await until(page, `(() => { ${ROOT} const c = root().querySelector('[data-est=continue]'); if (c) { c.click(); return null; }
          const m = root().querySelector('.body:not(.hidden)').textContent.match(/(\\d+) \\/ \\d+ files/); if (!m || Number(m[1]) < ${n}) return null;
          root().querySelector('.body:not(.hidden) [data-act=cancel]').click(); return true; })()`, 'the attachments to start');
        await until(page, `(() => { ${ROOT} return !window.__chatExport.isRunning() && !!root().querySelector('.body:not(.hidden) [data-act=save-collected]'); })()`, 'the run to stop');
      };
      await openOn('C0MOCK2'); let had = inDir();
      await cancelAt(4); await press('save-collected'); let r = await ended('Cancelled.'); let c = claims(had);
      check('20e. Cancel, then Save what was collected: every attachment is listed, and the panel says how many are missing', c.length === 1 && !c[0].wrong.length && c[0].seen === 16 && c[0].got > 0
        && c[0].got + c[0].missing === 15 && r.said.includes(`${c[0].missing} attachments were not downloaded`), tell(c, r));

      // The zip of what was collected is saved, its capture file is not, and then the run goes on: the rest needs a zip of its own.
      await openOn('C0MOCK2'); had = inDir();
      await cancelAt(4); await refuse('chatexport_'); await press('save-collected'); await ended('Cancelled.'); await refuse('');
      await press('resume'); r = await ended('was not saved'); c = claims(had);
      check('20f. resuming after half of a save adds the rest in a second zip', c.length === 1 && !c[0].wrong.length && c[0].got === 15 && c[0].zips.length === 2 && c[0].status === 'complete', tell(c, r));
      const own = path.join(profile, 'half'), arch = path.join(profile, 'half archive');
      mkdirSync(own); for (const f of inDir()) if (!had.includes(f)) cpSync(path.join(saveDir, f), path.join(own, f));
      execFileSync(PYTHON, [path.resolve(HERE, '..', 'merge.py'), '--inbox', own, '--archive', arch, '--move', '--no-viewer']);
      const arrived = readdirSync(arch, { recursive: true }).filter((f) => /attachments[\\/]./.test(f)).length;
      check('20k. merging it puts the attachments of both zips in the archive', arrived === 15 && !readdirSync(own).length, `${arrived} of 15; left in the folder: ${readdirSync(own).join(', ')}`);

      // The tab is reloaded while what was collected is being saved. The files may be there, so the run goes on under a new ID.
      await openOn('D0FORMER'); had = inDir();
      await refuse('chatexport_'); await startSave(); await ended(); await refuse('');
      await evalIn(swSid, `(() => { chrome.downloads.download = (o) => self.realDownload(o).then((id) => (o.filename.startsWith('chat-export/chatexport_') ? new Promise(() => {}) : id)); return true; })()`);
      await press('save-collected');
      for (let k = 0; k < 40 && !claims(had).length; k++) await sleep(250);
      await openOn('D0FORMER'); await refuse('');
      await press('resume'); r = await ended(); c = claims(had);
      check('20g. a tab reloaded during that save: resuming writes a capture with another ID, so merging reads both', c.length === 2 && c.every((x) => !x.wrong.length) && c[0].id !== c[1].id && c.some((x) => x.status === 'complete' && x.got === 1), tell(c, r));

      // 24. For people who use a keyboard or a screen reader, or cannot read faint text
      const faults = () => atPanel(page, `(() => { ${ROOT}
        const lum = (c) => { const v = c.map((x) => { x /= 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }); return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]; };
        const rgba = (s) => (s.match(/[\\d.]+/g) || [0, 0, 0, 0]).map(Number);
        const behind = (e) => { for (let n = e; n; n = n.parentElement) { const c = rgba(getComputedStyle(n).backgroundColor); if (c.length < 4 || c[3] === 1) return c.slice(0, 3); } return [255, 255, 255]; };
        const seen = [...root().querySelectorAll('.panel *')].filter((e) => e.getClientRects().length && !e.closest('svg'));
        const faint = seen.filter((e) => [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()) && !e.closest(':disabled, [aria-hidden=true]')).map((e) => {
          const a = lum(rgba(getComputedStyle(e).color).slice(0, 3)), b = lum(behind(e)); return [(Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05), e.textContent.trim().slice(0, 30)]; }).filter(([r]) => r < 4.5).map(([r, x]) => r.toFixed(1) + ' ' + x);
        const nameless = seen.filter((e) => e.matches('button, input, select, a[href], [tabindex="0"]') && !/[a-z0-9]/i.test(e.getAttribute('aria-label') || e.textContent || (e.closest('label') || {}).textContent || '')).map((e) => e.outerHTML.slice(0, 80));
        return { faint: [...new Set(faint)], nameless }; })()`);
      const bad = { faint: [], nameless: [] };
      for (const name of ['save', 'watch', 'convs', 'history', 'settings']) {
        await atPanel(page, `(async () => { ${ROOT} root().querySelector('[data-tab=${name}]').click(); await new Promise((r) => setTimeout(r, 700)); })()`);
        const f = await faults(); bad.faint.push(...f.faint.map((x) => `${name}: ${x}`)); bad.nameless.push(...f.nameless.map((x) => `${name}: ${x}`));
      }
      check('24a. all text is readable: at least 4.5 to 1 against what is behind it', !bad.faint.length, bad.faint.slice(0, 8).join(' | '));
      check('24b. every button and field has a name that can be read aloud', !bad.nameless.length, bad.nameless.slice(0, 5).join(' | '));
      const keys = await atPanel(page, `(async () => { ${ROOT} const tabs = () => [...root().querySelectorAll('[role=tablist] [role=tab]')], on = () => tabs().filter((x) => x.getAttribute('aria-selected') === 'true').map((x) => x.dataset.tab).join();
        if (!tabs().length) return { got: ['no tabs'] };
        const key = async (k) => { const e = new KeyboardEvent('keydown', { key: k, bubbles: true, composed: true, cancelable: true }); (root().activeElement || tabs()[0]).dispatchEvent(e); await new Promise((r) => setTimeout(r, 500)); return on(); };
        tabs()[0].click(); tabs()[0].focus(); await new Promise((r) => setTimeout(r, 500));
        const got = [on(), await key('ArrowRight'), await key('End'), await key('ArrowRight'), await key('ArrowLeft')];
        const pane = root().getElementById(tabs()[4].getAttribute('aria-controls'));
        return { got, focus: root().activeElement && root().activeElement.dataset.tab, stops: tabs().filter((x) => x.tabIndex === 0).length, pane: !!pane && pane.getAttribute('role') === 'tabpanel' && !pane.classList.contains('hidden') }; })()`);
      check('24c. the arrow keys move between the tabs', keys.got.join('>') === 'save>watch>settings>save>settings' && keys.focus === 'settings' && keys.stops === 1 && keys.pane, JSON.stringify(keys));

      const told = await atPanel(page, `(async () => { ${ROOT} const wait = (ms) => new Promise((r) => setTimeout(r, ms)); root().querySelector('[data-tab=settings]').click(); await wait(700);
        const b = root().querySelector('[data-act=s-save]'); b.focus(); b.click(); await wait(900);
        const said = root().querySelector('[role=status]'), a = root().activeElement, banner = root().querySelector('.body:not(.hidden) .banner > div');
        return { said: said ? said.textContent : 'no status', shown: banner ? banner.textContent : 'no banner', focus: a ? a.dataset.act : 'nothing', redrawn: !b.isConnected }; })()`);
      check('24d. a message is also said to a screen reader', !!told.shown && told.said === told.shown, JSON.stringify(told));
      check('24e. when the panel is drawn again, the keyboard stays on the button it was on', told.redrawn && told.focus === 's-save', JSON.stringify(told));
      // A save slow enough to watch
      await setSetting({ delayMs: 500, jitter: 0, confirmMinutes: 60 });
      await openOn('C0MOCK1'); await startSave();
      await until(page, `(() => { ${ROOT} const c = root().querySelector('[data-est=continue]'); if (c) c.click(); return !!c; })()`, 'the estimate'); await sleep(900);
      const stays = await until(page, `(async () => { ${ROOT} const c = root().querySelector('.body:not(.hidden) [data-act=cancel]'); if (!c) return null;
        const calls = () => (root().querySelector('.body:not(.hidden) .stats') || {}).textContent; c.focus(); const from = calls(), seen = new Set();
        for (let k = 0; k < 20; k++) { await new Promise((r) => setTimeout(r, 150)); seen.add(calls()); }
        return { same: c.isConnected && root().activeElement === c, moved: seen.size, from }; })()`, 'the running save');
      await press('cancel'); await ended(); await press('discard'); await sleep(500);

      // 25. Drawing a tab again while somebody types, in the panel or in Slack
      await openOn('C0MOCK1');
      const est = `(() => { ${ROOT} return !!root().querySelector('.body:not(.hidden) [data-est=continue]'); })()`;
      await atPanel(page, `(async () => { ${ROOT} root().querySelector('[data-act=find]').click(); await new Promise((r) => setTimeout(r, 1500)); return true; })()`);
      await startSave();
      await atPanel(page, `(async () => { ${ROOT} const f = root().querySelector('[data-in=find]'); f.focus(); f.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', bubbles: true })); f.value = 'zz'; f.setSelectionRange(1, 1); f.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
      const seenIt = await until(page, est, 'the estimate', 20000).catch(() => false);
      const inFind = await atPanel(page, `(() => { ${ROOT} const a = root().activeElement; return a ? [a.dataset.in, a.value, a.selectionStart].join() : 'nothing'; })()`);
      check('25a. an estimate appears while somebody types in Find, and the typing goes on where it was', seenIt && inFind === 'find,zz,1', `estimate ${!!seenIt}; ${inFind}`);
      // Slack's own message box has the keyboard, and the Save tab is drawn again
      await evalIn(page, `(() => { const i = document.createElement('input'); i.id = 'composer-test'; document.body.appendChild(i); i.focus(); return true; })()`);
      await atPanel(page, `(async () => { ${ROOT} const c = root().querySelector('[data-est=cancel], [data-act=cancel]'); c.click(); await new Promise((r) => setTimeout(r, 1500)); return true; })()`);
      const slackHas = await evalIn(page, `(() => { const a = document.activeElement; document.getElementById('composer-test').remove(); return a ? a.id : 'nothing'; })()`);
      check('25b. with Find open, drawing the Save tab again leaves the keyboard in Slack', slackHas === 'composer-test', slackHas);
      await press('discard'); await sleep(300);
      // A setting that is typed and not saved, while a save ends
      await setSetting({ delayMs: 200, jitter: 0, confirmMinutes: 60 }); await openOn('C0MOCK1'); await startSave();
      await until(page, est, 'the estimate'); await atPanel(page, `(() => { ${ROOT} root().querySelector('[data-est=continue]').click(); return true; })()`);
      const typedOver = await atPanel(page, `(async () => { ${ROOT} const wait = (ms) => new Promise((r) => setTimeout(r, ms)); root().querySelector('[data-tab=settings]').click(); await wait(500);
        const at = () => ['[data-set=maxThreads]', '[data-set-text=toolDir]', '[data-set-check=batchZip]'].map((q) => root().querySelector(q)); const [n, d, b] = at(), was = b.checked;
        n.value = '123'; b.click(); d.focus(); d.value = 'half a na'; const during = window.__chatExport.isRunning();
        for (let k = 0; k < 200 && window.__chatExport.isRunning(); k++) await wait(100); await wait(800);
        const [n2, d2, b2] = at(), got = [during, n2 !== n, n2.value, d2.value, b2.checked !== was, root().activeElement === d2].join();
        n2.value = '-5'; root().querySelector('[data-act=s-save]').click(); await wait(900); const kept = at()[1].value, back = at()[0].value;
        at()[0].value = '77'; window.confirm = () => true; root().querySelector('[data-act=s-reset]').click(); await wait(900); return { got, kept, back, reset: at()[0].value }; })()`);
      check('25c. a save that ends leaves unsaved settings on the screen, and Save settings and Restore defaults still work', typedOver.got === 'true,true,123,half a na,true,true' && typedOver.kept === 'half a na' && typedOver.back === '400' && typedOver.reset === '400', JSON.stringify(typedOver));
      // A mouse that presses a button just as the tab is drawn again
      await atPanel(page, `(async () => { ${ROOT} root().querySelector('[data-tab=save]').click(); await new Promise((r) => setTimeout(r, 700)); return true; })()`);
      const slow = await atPanel(page, `(async () => { ${ROOT} const wait = (ms) => new Promise((r) => setTimeout(r, ms)); const l = root().querySelector('[data-in=link]'), b = root().querySelector('[data-act=find]');
        b.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, composed: true })); l.value = 'x'; l.dispatchEvent(new Event('change', { bubbles: true })); await wait(400); const there = b.isConnected;
        b.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, composed: true })); await wait(500); const got = [there, b.isConnected].join();
        const l2 = root().querySelector('[data-in=link]'); l2.value = ''; l2.dispatchEvent(new Event('change', { bubbles: true })); await wait(400); return got; })()`);
      check('25d. a button is not replaced between pressing the mouse and letting it go', slow === 'true,false', slow);
      const late = await atPanel(page, `(async () => { ${ROOT} const wait = (ms) => new Promise((r) => setTimeout(r, ms)), shown = () => root().querySelector('[data-pane=save] .target').textContent, was = shown(), at = location.href;
        const l = root().querySelector('[data-in=link]'); l.focus(); l.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', bubbles: true })); l.value = 'http'; history.pushState(null, '', location.pathname.replace('C0MOCK1', 'C0RANDOM') + location.search);
        await wait(2500); const typing = [shown() === was, l.isConnected].join(); l.blur(); await wait(1200); const got = [typing, shown() !== was, root().querySelector('[data-in=link]').value].join(); history.replaceState(null, '', at); await wait(1500); return got; })()`);
      check('25e. another conversation opened while somebody types is shown as soon as they stop, and what they typed stays', late === 'true,true,true,http', late);
      // Slack that always has another page, so the list is still being read when the panel is unloaded
      const fault = (body) => fetch(`${ORIGIN}/mock/fault`, { method: 'POST', body: JSON.stringify(body) });
      await setSetting({ delayMs: 300, jitter: 0 }); await openOn('C0MOCK1'); await fault({ method: 'users.conversations', match: {}, kind: 'endless', times: -1 });
      const askedNow = async (method) => (await (await fetch(`${ORIGIN}/mock/calls`)).json()).filter((c) => !method || c.method === method).length; await askedNow(); // since the last time it was asked
      await atPanel(page, `(() => { ${ROOT} root().querySelector('[data-act=find]').click(); return true; })()`); await sleep(1300);
      await atPanel(page, 'window.__chatExport.stop(); true'); await sleep(200); const atStop = await askedNow('users.conversations'); await sleep(2000); const later = await askedNow();
      check('25f. after Unload nothing more is asked of Slack, also when the list of conversations was being read', atStop > 2 && !later, `${atStop} before, ${later} after`);
      await fault({}); await openOn('C0MOCK1');
      await setSetting({ delayMs: 5, jitter: 0, confirmMinutes: 2 });
      check('24f. during a save the numbers move on and the keyboard stays on Cancel', stays.same && stays.moved > 1, JSON.stringify(stays));

      // 20h. What the panel is told about a download that ended while the extension's worker was stopped
      await evalIn(swSid, `(() => { self.realSearch = chrome.downloads.search.bind(chrome.downloads);
        chrome.downloads.search = async () => [{ id: 1, url: 'blob:${ORIGIN}/gone', state: 'complete', exists: false }, { id: 2, url: 'blob:${ORIGIN}/there', state: 'complete', exists: true }, { id: 3, url: 'blob:${ORIGIN}/broken', state: 'interrupted', error: 'FILE_NO_SPACE' }]; return true; })()`);
      const ends = await atPanel(page, `Promise.all(['gone', 'there', 'broken', 'unknown'].map((x) => chrome.runtime.sendMessage({ op: 'downloaded', url: 'blob:${ORIGIN}/' + x }))).then((l) => l.map((r) => r.error || r.state))`);
      await evalIn(swSid, '(() => { chrome.downloads.search = self.realSearch; return true; })()');
      check('20h. a finished download counts only while its file is there', ends[1] === 'complete' && /gone/.test(ends[0]) && /NO_SPACE/.test(ends[2]) && /no record/.test(ends[3]), ends.join(' | '));

      // 23. The path and the merge command it copies work on this kind of computer
      await setSetting({ toolDir: process.platform === 'win32' ? 'C:\\my tools\\archive\\' : '~/my tools/archive/' });
      await send('Page.reload', {}, page); await sleep(1500); await open();
      const copied = await atPanel(page, `(async () => { ${ROOT} const got = []; navigator.clipboard.writeText = async (t) => { got.push(t); };
        root().querySelector('[data-tab=history]').click(); await new Promise((r) => setTimeout(r, 800));
        for (const b of [root().querySelector('[data-copy=merge]'), root().querySelector('[data-copy$=":capture"]')]) { b.click(); await new Promise((r) => setTimeout(r, 300)); }
        return got; })()`);
      const [cmd, file] = copied, win = process.platform === 'win32';
      check('23. the merge command and the path it copies suit this computer', win ? cmd === 'py "C:\\my tools\\archive/merge.py" --inbox ~/Downloads/chat-export --open' && /^%USERPROFILE%\\Downloads\\chat-export\\chatexport_[^\\/]+\.json$/.test(file)
        : cmd === "python3 ~/'my tools/archive/merge.py' --inbox ~/Downloads/chat-export --open" && /^~\/Downloads\/chat-export\/chatexport_[^/]+\.json$/.test(file), copied.join(' | '));

      const warns = [];
      for (const dir of ['C:\\my tools\\archive', 'C:\\$(x) tools\\archive', 'C:\\100%PATH%\\archive']) {
        await setSetting({ toolDir: dir }); await send('Page.reload', {}, page); await sleep(1500); await open();
        warns.push(await atPanel(page, `(async () => { ${ROOT} navigator.clipboard.writeText = async () => {}; root().querySelector('[data-tab=history]').click(); await new Promise((r) => setTimeout(r, 800));
          root().querySelector('[data-copy=merge]').click(); await new Promise((r) => setTimeout(r, 600)); return /can change the path/.test(root().textContent); })()`));
      }
      check('23b. it warns when a folder name can be changed by the Windows command line', warns.join() === (win ? 'false,true,true' : 'false,false,false'), warns.join());

      await evalIn(swSid, CLEAR);
      await send('Page.navigate', { url: `${ORIGIN}/client/T0MOCK/C0MOCK2?noload=1` }, page); await sleep(1500); await open();
    }
    await evalIn(swSid, `chrome.storage.local.set({ 'kv:o:T0MOCK/U01SELF:watch': [{ channel: 'C0MOCK1', label: '#product-launch', attachments: 'images' }, { channel: 'C0MOCK2', label: '#design-crit', attachments: 'none' }] }).then(() => true)`);
    // 7. The tab opened before the extension. The list is in the extension's storage and nowhere else.
    const old = (await send('Target.attachToTarget', { targetId: early, flatten: true })).sessionId;
    await click(old);
    await until(old, ready, 'the panel in the earlier tab to connect');
    const oldWatch = await atPanel(old, `(async () => { ${ROOT} root().querySelector('[data-tab=watch]').click(); await new Promise((r) => setTimeout(r, 800));
      return /Watch list \\(2\\)/i.test(root().textContent); })()`);
    check('7. a Slack tab opened before the extension still gets extension storage', !!oldWatch);

    // 8. Empty watch list: no restore offer without the file; with it, one click brings the list back.
    await evalIn(swSid, CLEAR);
    const watchText = () => atPanel(page, `(async () => { ${ROOT} root().querySelector('[data-tab=save]').click(); await new Promise((r) => setTimeout(r, 300));
      root().querySelector('[data-tab=watch]').click(); await new Promise((r) => setTimeout(r, 1200)); return root().textContent; })()`);
    const before = await watchText();
    writeFileSync(path.join(EXT, 'restore-watchlist.json'), JSON.stringify({ format: 'chat-export-watchlist', format_version: 1, exported_at: '2026-12-09T20:57:26+00:00', items: [
      { channel: 'C0MOCK1', label: '#first', attachments: 'images', lastLatestTs: '1700000000.000100', lastSavedAt: '2026-12-07T19:00:00Z', threads: { '1699990000.000100': '1700000000.000200' } },
      { channel: 'C0MOCK2', label: '#second', attachments: 'none', lastLatestTs: '1700000500.000100' }] }));
    let offered = ''; for (const end = Date.now() + 30000; !/Restore \d+ conversation/.test(offered) && Date.now() < end;) offered = await watchText(); // read again after five seconds at most
    const restoredMsg = await atPanel(page, `(async () => { ${ROOT} const b = root().querySelector('[data-act=w-restore]'); if (!b) return '';
      b.click(); await new Promise((r) => setTimeout(r, 1500)); return (root().textContent.match(/Restored[^.]*\./) || [''])[0]; })()`);
    s = await store();
    const listed = /Watch list \(2\)/i.test(await watchText());
    check('8a. no restore offer while extension/ has no restore file, and the panel says why', /Watch list \(0\)/i.test(before) && !/Restore \d+ conversation/.test(before)
      && /not offered, no restore file in the extension folder yet/.test(before), (before.match(/Restore from your last merge:[^.]*\./) || [''])[0]);
    check('8b. restore offer appears once merge.py has written the file', /Restore 2 conversations/.test(offered));
    check('8c. one click restores the list and where each left off', listed && (s['kv:watch'] || []).length === 2
      && s['kv:conv:C0MOCK1'] && s['kv:conv:C0MOCK1'].lastLatestTs === '1700000000.000100'
      && s['kv:threads:C0MOCK1'] && s['kv:threads:C0MOCK1']['1699990000.000100'] === '1700000000.000200', restoredMsg);

    // 14. Open viewer. The file above has no viewer address, as after a merge with an older merge.py.
    const tabs = async () => (await send('Target.getTargets')).targetInfos.filter((t) => t.type === 'page');
    // Presses Open viewer and gives what the panel says then: once that changes, or after 6 seconds, as the answer can be the
    // same. The waiting is done here: the browser slows the clock of a tab that the viewer has covered.
    const pressViewer = async (sid = page) => {
      const said = (first = '') => atPanel(sid, `(() => { ${ROOT} const b = root().querySelector('.body:not(.hidden) .banner'), text = b ? b.textContent : ''; ${first} return text; })()`);
      const was = await said(`root().querySelector('[data-act=viewer]').click();`);
      for (const end = Date.now() + 6000; Date.now() < end && await said() === was;) await sleep(100);
      await sleep(500); return said();
    };
    const noViewer = await pressViewer();
    check('14a. no viewer yet: the panel says it appears after the next merge', /no viewer to open yet/.test(noViewer) && !(await tabs()).some((t) => t.url.startsWith('file:')), noViewer.slice(0, 80));
    const viewerDir = path.join(profile, 'my archive'); // a space, as folders often have
    mkdirSync(viewerDir);
    writeFileSync(path.join(viewerDir, 'viewer.html'), '<!DOCTYPE html><title>The viewer</title>');
    const viewerUrl = pathToFileURL(path.join(viewerDir, 'viewer.html')).href;
    const setViewer = (url) => { const f = path.join(EXT, 'restore-watchlist.json'); writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, 'utf8')), viewer: url })); };
    setViewer('https://example.com/viewer.html');
    await pressViewer();
    const refused = !(await tabs()).some((t) => t.url.includes('example.com'));
    setViewer(viewerUrl);
    // The page listens in on everything that is said in it.
    await evalIn(page, `(() => { window.__heard = ''; window.addEventListener('message', (e) => { window.__heard += JSON.stringify(e.data); }); return true; })()`);
    const opened = await pressViewer();
    let tab; // on a busy computer the page can take a moment to load
    for (let k = 0; k < 40 && !(tab && tab.title === 'The viewer'); k++) { tab = (await tabs()).find((t) => t.url.startsWith('file:')); await sleep(250); }
    check('14b. Open viewer opens viewer.html in a new tab, and only a local viewer.html', !!tab && tab.title === 'The viewer' && !opened && refused,
      tab ? `${tab.url.split('/').slice(-2).join('/')}, title "${tab.title}", other address refused: ${refused}, the panel says "${opened.slice(0, 160)}"` : 'no tab');
    const told = JSON.stringify(await atPanel(page, `chrome.runtime.sendMessage({ op: 'restore' })`)); // the one answer read from the same file
    const heard = await evalIn(page, 'window.__heard');
    check('14c. the page hears nothing, and the panel is never told where the viewer is', heard === '' && /chat-export-watchlist/.test(told) && !/file:|viewer\.html/.test(told), heard.slice(0, 100));

    // 10. Docked with Slack made narrower: nothing of the page reaches under the panel, even parts sized
    // to the window (width:100vw), which narrowing the page body alone does not fit.
    const dock = await atPanel(page, `(async () => { ${ROOT} root().querySelector('[data-act=dock]').click(); await new Promise((r) => setTimeout(r, 2500));
      const panelLeft = root().querySelector('.panel').getBoundingClientRect().left;
      const right = (id) => Math.round(document.getElementById(id).getBoundingClientRect().right);
      const out = { panelLeft: Math.round(panelLeft), vwroot: right('vwroot'), vwright: right('vwright'), fixedright: right('fixedright') };
      root().querySelector('[data-act=dock]').click(); await new Promise((r) => setTimeout(r, 800));
      out.afterFloat = right('vwroot'); out.full = innerWidth; return out; })()`);
    check('10. docked beside the page: nothing reaches under the panel, and floating puts it back', dock.vwroot <= dock.panelLeft + 1 && dock.vwright <= dock.panelLeft + 1
      && dock.fixedright <= dock.panelLeft + 1 && dock.afterFloat === dock.full, JSON.stringify(dock));

    // 9. The list draws at once even if the extension never answers about a restore file.
    await evalIn(swSid, CLEAR);
    await atPanel(page, `(() => { const send = chrome.runtime.sendMessage;
      chrome.runtime.sendMessage = (m) => (m.op === 'restore' ? new Promise(() => {}) : send(m)); return true; })()`);
    const hung = await watchText();
    check('9. the watch list draws at once when the restore check never answers', /Watch list \(0\)/i.test(hung), hung.slice(0, 80));

    // 11. Files updated on disk but the extension not reloaded: the browser runs the new panel with the
    // old background. The panel must say so. (The panel's title shows the new version either way.)
    const stale = () => atPanel(page, `(() => { ${ROOT} const n = root().querySelector('[data-id=stale]'); return n ? n.textContent : ''; })()`);
    const noNote = await stale();
    const loaded = JSON.parse(readFileSync(path.join(EXT, 'manifest.json'), 'utf8')).version;
    const snip = path.join(EXT, 'panel.js');
    writeFileSync(snip, readFileSync(snip, 'utf8').replace(`const TOOL_VERSION = '${loaded}';`, "const TOOL_VERSION = '9.9.9';"));
    await send('Page.reload', {}, page);
    await sleep(2500);
    await open();
    const note = await stale();
    check('11. updated files without reloading the extension: the panel says which version is still running', !noNote && note.includes(`still running version ${loaded}`) && note.includes('9.9.9'), note.slice(0, 120));
    const staleViewer = await pressViewer();
    check('14d. Open viewer with an extension that needs reloading says to reload it', /Reload the extension first/.test(staleViewer), staleViewer.slice(0, 60));

    // 14e. "Allow access to file URLs" off (some browsers start that way). Switching it reloads the extension.
    writeFileSync(snip, readFileSync(snip, 'utf8').replace("const TOOL_VERSION = '9.9.9';", `const TOOL_VERSION = '${loaded}';`));
    // Now and then the browser then says that the extension is on and never starts its background worker, so that the button
    // does nothing. It does that to any extension, and loading it again helps, so the switch is turned once more.
    for (let k = 1; ; k++) {
      const ep = (await send('Target.createTarget', { url: 'chrome://extensions' })).targetId;
      const epSid = (await send('Target.attachToTarget', { targetId: ep, flatten: true })).sessionId;
      const fileAccess = (on) => evalIn(epSid, `chrome.developerPrivate.updateExtensionConfiguration({ extensionId: '${extId}', fileAccess: ${on} }).then(() => true)`);
      await sleep(1500);
      // As in a real browser that loaded an unpacked extension; without it the browser disables the extension here.
      await evalIn(epSid, 'chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }).then(() => true)');
      if (k > 1) { await fileAccess(true); await sleep(1500); }
      await fileAccess(false);
      await sleep(1500);
      await send('Target.closeTarget', { targetId: ep });
      await send('Page.reload', {}, page);
      await sleep(2000);
      await click();
      if (await until(page, ready, 'the panel to connect again', k < 4 ? 30000 : 120000).catch((e) => { if (k === 4) throw e; })) break;
      console.log(`note: the button does nothing after the extension was loaded again, turning the switch once more (${k})`);
    }
    const files1 = (await tabs()).filter((t) => t.url.startsWith('file:')).length;
    const denied = await pressViewer();
    const files2 = (await tabs()).filter((t) => t.url.startsWith('file:')).length;
    await atPanel(page, `(async () => { ${ROOT} root().querySelector('.body:not(.hidden) [data-act=flash-act]').click(); await new Promise((r) => setTimeout(r, 2000)); return true; })()`);
    check('14e. file access off: the panel says what to turn on, and its button opens that page', /Allow access to file URLs/.test(denied) && files1 === files2
      && (await tabs()).some((t) => t.url.startsWith(`chrome://extensions/?id=${extId}`)), denied.slice(0, 80));
  }
} catch (e) {
  if (e.message !== 'stop') { console.log('FAILED:', e.message); results.push(false); }
} finally {
  mock.kill();
  await closeBrowser(chrome, profile);
}
const failed = results.filter((r) => !r).length;
console.log(failed ? `${failed} check(s) failed` : `All ${results.length} checks passed`);
process.exitCode = failed ? 1 : 0;
