// Runs the folder checks extension (tests/folder-checks/) as far as a browser with no window can.
//
//   node tests/test_folder_checks.mjs      (from the tool folder; needs Node 18+, Google Chrome and Python 3; under a minute)
//
// A headless browser cannot show the folder window, so the browser's private folder (navigator.storage.getDirectory)
// stands in for a picked one. A private folder is not a picked folder: it needs no permission, the browser never takes
// it away, and nothing of it is a file the person can see. So a pass here is only half a proof. The other half is the
// sitting a person does with tests/folder-checks/CHECKLIST.md.
// EXT_DIR=<folder> checks another copy of the extension.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PYTHON, closeBrowser, evaluate, openTab, startBrowser } from './browser_tools.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`); };

const profile = mkdtempSync(path.join(tmpdir(), 'folder-'));
const EXT = path.join(profile, 'extension'), downloads = path.join(profile, 'Downloads'), PREFS = path.join(profile, 'Default', 'Preferences');
mkdirSync(path.join(profile, 'Default'), { recursive: true });
mkdirSync(downloads);
cpSync(process.env.EXT_DIR || path.join(HERE, 'folder-checks'), EXT, { recursive: true });
writeFileSync(PREFS, JSON.stringify({ download: { default_directory: downloads, prompt_for_download: false, directory_upgrade: true } }));

// A web page of another site, to see that "clear site data when the browser closes" really cleared something.
const site = http.createServer((q, r) => { r.writeHead(200, { 'Content-Type': 'text/html' }); r.end('<!DOCTYPE html><title>a site</title>'); });
await new Promise((r) => site.listen(0, '127.0.0.1', r));
const SITE = `http://127.0.0.1:${site.address().port}/`;

const errors = [];
let browser, extId, page;
const start = async () => {
  browser = await startBrowser(profile, ['--enable-unsafe-extension-debugging'], (msg) => {
    if (msg.method === 'Runtime.exceptionThrown') { const d = msg.params.exceptionDetails; errors.push(String(d.exception?.description || d.text).split('\n')[0]); }
  });
  ({ id: extId } = await browser.send('Extensions.loadUnpacked', { path: EXT }));
};
// Closes the browser the way a person quits it, so that it writes what it keeps, and starts it again.
const restart = async () => {
  const gone = new Promise((r) => browser.chrome.once('exit', r));
  browser.send('Browser.close').catch(() => {});
  if (await Promise.race([gone.then(() => true), sleep(15000)]) !== true) throw new Error('the browser did not close');
  await start();
};

const js = (expression, sid = page) => evaluate(browser.send, sid, expression);
const until = async (expression, what, sid = page, ms = 15000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) { const v = await js(expression, sid).catch(() => null); if (v) return v; }
  throw new Error(`timed out waiting for ${what}`);
};
// The private folder stands in for the folder window. LAPSED makes the browser answer that it would have to ask again.
const PICK = `window.showDirectoryPicker = async () => (await navigator.storage.getDirectory()).getDirectoryHandle('stand-in', { create: true });`;
const LAPSED = `FileSystemHandle.prototype.queryPermission = async () => 'prompt';`;
const open = async (query = '', before = '') => {
  const tab = await openTab(browser.send, 'about:blank#blank');
  await browser.send('Runtime.enable', {}, tab.sid);
  await browser.send('Page.addScriptToEvaluateOnNewDocument', { source: PICK + before }, tab.sid);
  await browser.send('Page.navigate', { url: `chrome-extension://${extId}/page.html${query}` }, tab.sid);
  await until(`document.body.dataset.ready === '1'`, 'the checks page', tab.sid);
  return tab;
};
// Presses a button of a card, as a person does, and waits until the card is done with it.
const press = async (id, act, sid = page) => {
  const found = await browser.send('Runtime.evaluate', { userGesture: true, returnByValue: true,
    expression: `(() => { const b = document.querySelector('#${id} [data-act="${act}"]'); if (b) b.click(); return !!b; })()` }, sid);
  if (!found.result.value) throw new Error(`card ${id} has no button ${act}`);
  await until(`!document.querySelector('#${id}').dataset.busy`, `${id} ${act}`, sid, 40000);
};
const card = (id, sid = page) => js(`(() => { const c = document.getElementById('${id}'); return c ? { mark: c.dataset.mark, found: c.querySelector('.found').textContent } : { mark: 'no card', found: '' }; })()`, sid);
const said = (c) => `${c.mark}: ${c.found.slice(0, 160)}`;
// Presses Copy all results and gives the text. The page says that it is done only once the box is filled.
const copyResults = async () => {
  await js(`document.querySelector('#results .said').textContent = ''; true`);
  await press('results', 'copy');
  await until(`document.querySelector('#results .said').textContent`, 'the copied results');
  return js(`document.querySelector('#results textarea').value`);
};
// What the private folder holds, so that a card's own word is not the only proof.
const inFolder = () => js(`(async () => { const d = await (await navigator.storage.getDirectory()).getDirectoryHandle('stand-in', { create: true });
  const out = []; for await (const [name, h] of d.entries()) out.push({ name, text: h.kind === 'file' && name.endsWith('.txt') ? await (await h.getFile()).text() : '' }); return out; })()`);

// Each group of checks goes on when an earlier one has failed.
const group = async (name, run) => { try { await run(); } catch (e) { check(name, false, String(e.message || e).split('\n')[0]); } };

try {
  await start();
  ({ sid: page } = await open());

  await group('T1 pick a folder', async () => {
    await js(`window.showDirectoryPicker = async () => { throw new DOMException('no window here', 'AbortError'); }; true`);
    await press('t1', 'pick');
    let c = await card('t1');
    check('T1: a folder window that gives no folder is a cross that says why', c.mark === 'fail' && /no window here/.test(c.found), said(c));
    await js(PICK + ' true');
    await press('t1', 'pick');
    c = await card('t1');
    check('T1: the page alone is half of the check', c.mark === 'open' && (await inFolder()).some((f) => f.name === 'folder-checks-t1-page.txt'), said(c));
    await press('t1', 'side'); // opening the real side panel
    c = await card('t1');
    let opened = false;
    for (let k = 0; k < 30 && !opened; k++, await sleep(100)) opened = (await browser.send('Target.getTargets')).targetInfos.some((t) => t.url.endsWith('/page.html?side'));
    check('T1: the button opens the side panel', opened && c.mark === 'open' && /side panel: not tried/.test(c.found), said(c));
    const panel = await open('?side');
    await press('t1', 'pick', panel.sid);
    await until(`document.getElementById('t1').dataset.mark === 'pass'`, 'the tick on the page').catch(() => {});
    c = await card('t1');
    check('T1: it passes once the page and the side panel have both picked', c.mark === 'pass' && (await inFolder()).some((f) => f.name === 'folder-checks-t1-side.txt'), said(c));
  });

  await group('T5 save twice', async () => {
    await press('t5', 'save');
    const c = await card('t5'), kept = (await inFolder()).filter((f) => f.name.startsWith('folder-checks-t5'));
    check('T5: saving twice leaves one file that holds the second save', c.mark === 'pass' && kept.length === 1 && /second save/.test(kept[0].text) && !/first save/.test(kept[0].text), `${said(c)}; ${JSON.stringify(kept)}`);
  });

  await group('a refused write', async () => {
    await js(`window.__write = FileSystemFileHandle.prototype.createWritable; FileSystemFileHandle.prototype.createWritable = async () => { throw new DOMException('the disk said no', 'NotAllowedError'); }; true`);
    await press('t5', 'save');
    await js(`FileSystemFileHandle.prototype.createWritable = window.__write; true`);
    await press('t4', 'write'); // another card, which draws every card again
    // storage made slow, as on a busy computer: the results have to be read only once Copy has finished
    await js(`window.__get = chrome.storage.local.get.bind(chrome.storage.local); chrome.storage.local.get = async (k) => { await new Promise((r) => setTimeout(r, 300)); return window.__get(k); }; true`);
    const text = await copyResults(), c = await card('t5');
    await js(`chrome.storage.local.get = window.__get; true`);
    check('a refused write stays on its card as a cross, with the reason, and is copied', c.mark === 'fail' && /the disk said no/.test(c.found) && /^T5 .*FAILED$/m.test(text) && text.includes('NotAllowedError: the disk said no'), said(c));
    await press('t5', 'save');
    check('a second try that works replaces the cross', (await card('t5')).mark === 'pass');
  });

  await group('T7 large file', async () => {
    const began = Date.now();
    await press('t7', 'send');
    let c = await card('t7');
    check('T7: the extension says that the pieces and the file in the folder match, and waits for the person', c.mark === 'open' && /matched/.test(c.found) && /in the folder is the same/.test(c.found), `${said(c)}; ${Math.round((Date.now() - began) / 1000)} s`);
    // The zip as the background worker wrote it, opened by Python, against the same bytes made here
    const size = await js(`(async () => { window.__zip = new Uint8Array(await (await (await (await (await navigator.storage.getDirectory()).getDirectoryHandle('stand-in')).getFileHandle('folder-checks-t7.zip')).getFile()).arrayBuffer()); return window.__zip.length; })()`);
    const parts = [];
    for (let at = 0; at < size; at += 6 << 20) parts.push(Buffer.from(await js(`new Promise((res) => { const r = new FileReader(); r.onload = () => res(r.result.split(',')[1]); r.readAsDataURL(new Blob([window.__zip.subarray(${at}, ${at + (6 << 20)})])); })`), 'base64'));
    const file = path.join(profile, 't7.zip');
    writeFileSync(file, Buffer.concat(parts));
    const inside = execFileSync(PYTHON, ['-c', 'import sys, zipfile, hashlib\nz = zipfile.ZipFile(sys.argv[1])\nassert z.testzip() is None and z.namelist() == ["big.bin"]\nd = z.read("big.bin")\nprint(len(d), hashlib.sha256(d).hexdigest())', file], { encoding: 'utf8' }).trim();
    const words = new Uint32Array((70 << 20) / 4);
    for (let i = 0; i < words.length; i++) words[i] = Math.imul(i, 2654435761);
    const expected = `${words.byteLength} ${createHash('sha256').update(words).digest('hex')}`;
    check('T7: the zip over 64 MiB arrived whole and opens', size > 64 << 20 && inside === expected, inside === expected ? `${size} bytes` : `got ${inside}, expected ${expected}`);
    const one = await js(`(async () => { try { await chrome.runtime.sendMessage({ op: 'piece', i: 0, data: 'x'.repeat(65 << 20) }); return 'accepted'; } catch (e) { return e.message; } })()`);
    check('T7: one message of that size is refused, so it has to go in pieces', /64MiB|maximum allowed size/i.test(one), one);
    await press('t7', 'opened:yes');
    c = await card('t7');
    check('T7: it passes when the person says the zip opens', c.mark === 'pass', said(c));
    // A browser may refuse the background worker the write. Then the page, which holds the access, writes the zip.
    await js(`chrome.runtime.sendMessage({ op: 'wake' }).then(() => true, () => true)`);
    const worker = (await browser.send('Target.getTargets')).targetInfos.find((t) => t.type === 'service_worker' && t.url.includes(extId));
    const sw = (await browser.send('Target.attachToTarget', { targetId: worker.targetId, flatten: true })).sessionId;
    await js(`self.__write = FileSystemFileHandle.prototype.createWritable; FileSystemFileHandle.prototype.createWritable = async () => { throw new DOMException('not from the background', 'NotAllowedError'); }; true`, sw);
    await js(`(async () => { await (await (await navigator.storage.getDirectory()).getDirectoryHandle('stand-in')).removeEntry('folder-checks-t7.zip'); return true; })()`);
    await press('t7', 'send');
    await press('t7', 'opened:yes');
    c = await card('t7');
    const written = await js(`(async () => { try { return (await (await (await (await navigator.storage.getDirectory()).getDirectoryHandle('stand-in')).getFileHandle('folder-checks-t7.zip')).getFile()).size; } catch (e) { return 0; } })()`);
    check('T7: when the background worker may not write, the page writes the zip and says so', c.mark === 'pass' && written === size && /not from the background/.test(c.found) && /this page wrote it/.test(c.found) && /in the folder is the same/.test(c.found), `${said(c)}; ${written} bytes; ${c.found.slice(160)}`);
    await js(`FileSystemFileHandle.prototype.createWritable = self.__write; true`, sw);
    await browser.send('Target.detachFromTarget', { sessionId: sw });
  });

  await group('T4 ask where to save', async () => {
    await press('t4', 'write');
    await press('t4', 'download');
    for (let k = 0; k < 50 && !readdirSync(downloads).includes('folder-checks-download.txt'); k++) await sleep(100);
    check('T4: the normal download runs', readdirSync(downloads).includes('folder-checks-download.txt'), readdirSync(downloads).join(', '));
    await press('t4', 'asked:yes');
    await press('t4', 'silent:yes');
    const c = await card('t4');
    check('T4: the file is written and the answers make the tick', c.mark === 'pass' && (await inFolder()).some((f) => f.name === 'folder-checks-t4.txt'), said(c));
    await press('t4', 'silent:no');
    check('T4: a Save window for the folder is a cross', (await card('t4')).mark === 'fail');
    await press('t4', 'silent:yes');
    await press('t4', 'asked:no');
    check('T4: a download setting that was not on leaves the check not done', (await card('t4')).mark === 'open');
    await press('t4', 'asked:yes');
  });

  await group('T2 and T3 before a restart', async () => {
    await press('t2', 'check');
    await press('t3', 'check');
    const two = await card('t2'), three = await card('t3');
    check('T2 and T3 ask for a restart first, with no tick', two.mark === 'open' && /Quit the browser/.test(two.found) && three.mark === 'open' && /Quit the browser/.test(three.found), `${said(two)} | ${said(three)}`);
  });

  await group('T2 restart', async () => {
    await restart();
    ({ sid: page } = await open('', LAPSED));
    check('T2: what was found before is still there after a restart', (await card('t5')).mark === 'pass' && (await card('t7')).mark === 'pass');
    await press('t2', 'check');
    let c = await card('t2');
    check('T2: a browser that would ask again is a cross that says what to do', c.mark === 'fail' && /Allow on every visit/.test(c.found), said(c));
    // The browser started without access here, so nothing has been taken away and T6 has nothing to notice
    await press('t6', 'check');
    await press('t6', 'allow');
    c = await card('t6');
    check('T6: access that was never there in this run is not a tick', c.mark === 'open' && !/noticed/.test(c.found), said(c));
    await press('t6', 'check');
    c = await card('t6');
    check('T6: once access was allowed, taking it away counts', c.mark === 'open' && /noticed/.test(c.found), said(c));
    await press('t2', 'allow');
    await press('t2', 'check');
    c = await card('t2');
    check('T2: after Allow access it asks for another restart', c.mark === 'open' && /Quit the browser/.test(c.found), said(c));
    await restart();
    ({ sid: page } = await open());
    await press('t2', 'check');
    c = await card('t2');
    check('T2: after a restart with access kept it saves and passes', c.mark === 'pass' && (await inFolder()).some((f) => f.name === 'folder-checks-t2.txt'), said(c));
  });

  await group('T3 clear site data', async () => {
    // The setting "delete site data when all windows close", switched on for the next run of the browser
    const gone = new Promise((r) => browser.chrome.once('exit', r));
    browser.send('Browser.close').catch(() => {});
    await Promise.race([gone, sleep(15000)]);
    const prefs = JSON.parse(readFileSync(PREFS, 'utf8'));
    prefs.profile = { ...prefs.profile, default_content_setting_values: { ...prefs.profile?.default_content_setting_values, cookies: 4 } };
    writeFileSync(PREFS, JSON.stringify(prefs));
    await start();
    const web = await openTab(browser.send, SITE);
    await js(`localStorage.setItem('canary', 'here'); document.cookie = 'canary=here; max-age=3600'; true`, web.sid);
    await restart();
    const again = await openTab(browser.send, SITE);
    const left = await js(`[localStorage.getItem('canary'), document.cookie]`, again.sid);
    check('T3: the setting really cleared what a web page had kept', !left[0] && !left[1], JSON.stringify(left));
    ({ sid: page } = await open());
    await press('t3', 'check');
    await press('t3', 'cleared:no');
    check('T3: a setting that was not on leaves the check not done', (await card('t3')).mark === 'open');
    await press('t3', 'cleared:yes');
    const c = await card('t3');
    check('T3: the folder is still remembered', c.mark === 'pass' && /still remembered/.test(c.found), said(c));
  });

  await group('T6 take the permission away', async () => {
    await press('t6', 'check');
    let c = await card('t6');
    check('T6: with the permission still there it says to take it away first', c.mark === 'open' && /still allowed/.test(c.found), said(c));
    await js(`window.__query = FileSystemHandle.prototype.queryPermission; ${LAPSED} true`);
    await press('t6', 'check');
    c = await card('t6');
    check('T6: it says so when the permission is gone', c.mark === 'open' && /noticed/.test(c.found), said(c));
    // the file from the earlier round goes, so that this one has to write it
    await js(`(async () => { FileSystemHandle.prototype.queryPermission = window.__query; await (await (await navigator.storage.getDirectory()).getDirectoryHandle('stand-in')).removeEntry('folder-checks-t6.txt').catch(() => {}); return true; })()`);
    await press('t6', 'allow');
    c = await card('t6');
    check('T6: Allow access brings saving back', c.mark === 'pass' && (await inFolder()).some((f) => f.name === 'folder-checks-t6.txt'), said(c));
    await press('t6', 'check');
    c = await card('t6');
    check('T6: checking access again keeps the tick', c.mark === 'pass', said(c));
  });

  await group('copied results', async () => {
    const text = await copyResults();
    const version = (await browser.send('Browser.getVersion')).product.split('/')[1];
    const lines = ['T1', 'T5', 'T7', 'T4', 'T2', 'T3', 'T6'].map((t) => new RegExp(`^${t} .*: passed$`, 'm').test(text));
    check('the copied results name the browser and its version', /^Browser: .*\d/m.test(text) && text.includes(version), text.split('\n').find((l) => l.startsWith('Browser:')));
    check('the copied results hold all seven checks as they stand', lines.every(Boolean), lines.join(' '));
    check('the copied results do not name the folder', !text.includes('stand-in'));
    // A time zone whose day is not the UTC day at this moment: UTC-12 before noon UTC, UTC+14 from noon on
    const early = new Date().getUTCHours() < 12;
    await browser.send('Emulation.setTimezoneOverride', { timezoneId: early ? 'Etc/GMT+12' : 'Pacific/Kiritimati' }, page);
    const local = new Date(Date.now() + (early ? -12 : 14) * 3600000).toISOString().slice(0, 10);
    const dated = (await copyResults()).split('\n').find((l) => l.startsWith('Date:'));
    await browser.send('Emulation.setTimezoneOverride', { timezoneId: '' }, page);
    check('the copied results give the day where the person is', local !== new Date().toISOString().slice(0, 10) && dated === `Date: ${local}`, `${dated}, local day ${local}`);
  });

  check('no checks page threw an error', errors.length === 0, errors.slice(0, 3).join(' | '));
} catch (e) {
  check('the run finished', false, String(e.message || e).split('\n')[0]);
} finally {
  site.close();
  await closeBrowser(browser.chrome, profile);
}

const bad = results.filter((ok) => !ok).length;
console.log(bad ? `${bad} of ${results.length} checks failed` : `All ${results.length} checks passed`);
process.exit(bad ? 1 : 0);
