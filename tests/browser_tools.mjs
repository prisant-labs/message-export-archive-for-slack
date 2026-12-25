// What the browser tests share: finding Chrome and Python on macOS, Windows and Linux, closing the browser,
// and running the parts of a suite side by side.
// Set CHROME or PYTHON to use a particular one. Chrome for Testing and Chromium work too.
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const PLACES = {
  darwin: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium'],
  win32: [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean)
    .map((dir) => path.join(dir, 'Google', 'Chrome', 'Application', 'chrome.exe')),
  linux: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'],
};

const findChrome = () => {
  const tried = process.env.CHROME ? [process.env.CHROME] : PLACES[process.platform] || [];
  const found = tried.find((p) => existsSync(p));
  if (!found) { console.error(`Google Chrome not found; set CHROME to its path. Looked for: ${tried.join(', ')}`); process.exit(1); }
  return found;
};

// On Windows, python3 can be a shortcut to the Microsoft Store that runs nothing, so try each one.
const findPython = () => {
  const tried = process.env.PYTHON ? [process.env.PYTHON] : process.platform === 'win32' ? ['python', 'python3', 'py'] : ['python3', 'python'];
  for (const cmd of tried) {
    try {
      execFileSync(cmd, ['-c', 'import sys; sys.exit(sys.version_info < (3, 8))'], { stdio: 'ignore' });
      return cmd;
    } catch { /* try the next one */ }
  }
  console.error(`Python 3 not found; set PYTHON to its path. Tried: ${tried.join(', ')}`);
  process.exit(1);
};

export const CHROME = findChrome();
export const PYTHON = findPython();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Starts a headless Chrome on this profile and talks to it over the DevTools pipe. A busy computer can leave a
// new browser that never answers, so it is asked a question first and started again if it stays silent.
// Every call has a time limit, so a stuck browser fails the test by name instead of holding it for ever.
export const startBrowser = async (profile, flags = [], onEvent = () => {}) => {
  for (let attempt = 1; ; attempt++) {
    const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-pipe', ...flags, `--user-data-dir=${profile}`,
      '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
    const waiting = new Map();
    let id = 0, buf = '';
    const send = (method, params = {}, sessionId, ms = method === 'Runtime.evaluate' ? 150000 : 30000) => new Promise((res, rej) => {
      const n = ++id;
      const settle = (f, v) => { clearTimeout(timer); waiting.delete(n); f(v); };
      const timer = setTimeout(() => settle(rej, new Error(`${method}: no answer from the browser in ${ms / 1000} s${params.expression ? ` (${params.expression.replace(/\s+/g, ' ').slice(0, 90)})` : ''}`)), ms);
      waiting.set(n, (m) => (m.error ? settle(rej, new Error(`${method}: ${m.error.message}`)) : settle(res, m.result)));
      chrome.stdio[3].write(JSON.stringify({ id: n, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0');
    });
    chrome.stdio[3].on('error', () => {}); // the browser has gone; the call waiting on it says so
    chrome.stdio[4].setEncoding('utf8');
    chrome.stdio[4].on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\0')) >= 0) {
        const msg = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
        if (msg.id) waiting.get(msg.id)?.(msg); else onEvent(msg, send);
      }
    });
    try {
      await send('Browser.getVersion', {}, undefined, 60000); // 30 s has been seen while another program kept the disk busy
      return { chrome, send };
    } catch (e) {
      chrome.kill();
      if (attempt === 3) throw e;
      console.log(`note: the browser did not answer, starting it again (${attempt})`);
      await sleep(1000);
    }
  }
};

// A copy of the extension that takes the fake Slack at this address for the real one. Only this one line differs from
// what people install, so everything else is tested as it ships.
export const copyExtension = (from, to, origin) => {
  cpSync(from, to, { recursive: true });
  rmSync(path.join(to, 'restore-watchlist.json'), { force: true });
  const file = path.join(to, 'background.js'), text = readFileSync(file, 'utf8'), real = "const SLACK = 'https://app.slack.com';";
  if (text.split(real).length !== 2) throw new Error(`background.js no longer holds the line ${real}`);
  writeFileSync(file, text.replace(real, `const SLACK = '${origin}';`));
};

// Waits for the fake Slack. Another program on the same port may answer too, so ask something only the mock knows.
export const mockReady = async (origin) => {
  for (let k = 0; k < 60; k++) {
    if (await fetch(`${origin}/mock/truth?channel=C0MOCK1`).then((r) => r.json()).then((j) => j.messages.length > 0, () => false)) return;
    await sleep(250);
  }
  throw new Error(`the fake Slack does not answer at ${origin}. Another program may use that port; set PORT to a free one`);
};

// Presses the extension's toolbar button on this tab, as a person does, which also lends it the tab. A person can only
// press it on the tab in front, so that comes first. The browser wants the tab's own ID, which it links to the page only by title, so the page gets a title of its own for a moment.
export const pressButton = async (send, extId, page) => {
  const js = (expression) => send('Runtime.evaluate', { expression, returnByValue: true }, page).then((r) => r.result.value);
  await send('Target.activateTarget', { targetId: (await send('Target.getTargetInfo', {}, page)).targetInfo.targetId });
  const mark = `press-${Date.now()}-${Math.random()}`, was = await js(`(() => { const t = document.title; document.title = '${mark}'; return t; })()`);
  try {
    for (let k = 0; k < 40; k++) {
      const tab = (await send('Target.getTargets', { filter: [{ type: 'tab', exclude: false }] })).targetInfos.find((t) => t.title === mark);
      if (tab) { await send('Extensions.triggerAction', { id: extId, targetId: tab.targetId }); return; }
      await sleep(100);
    }
    throw new Error('the browser does not list the tab to press the button on');
  } finally { await js(`document.title = ${JSON.stringify(was)}; true`).catch(() => {}); }
};

// For the tests that are not about the first question: agrees to it, as a person would, whenever it is on the screen.
// To go inside a check of the panel that is repeated until it is true. root() is the panel.
export const AGREE = `{ const yes = root().querySelector('[data-act=agree]'); if (yes) { yes.click(); return false; } }`;

// Attaches to an extension's background worker. Chrome puts an idle worker to sleep, and a sleeping worker is not
// listed, so a page with the extension's bridge (there is one once the button was pressed) asks it something until it shows up.
// Attaching keeps it awake.
export const attachWorker = async (send, extId, page, mark = 'chatExportBridge') => {
  const ask = `window.postMessage({ ${mark}: 'req2', id: 'wake', op: 'restore' }, location.origin); true`;
  for (let k = 0; k < 120; k++) {
    const sw = (await send('Target.getTargets')).targetInfos.find((x) => x.type === 'service_worker' && x.url.includes(extId));
    if (sw) return (await send('Target.attachToTarget', { targetId: sw.targetId, flatten: true })).sessionId;
    if (k % 4 === 3) await send('Runtime.evaluate', { expression: ask }, page).catch(() => {});
    await sleep(250);
  }
  const seen = (await send('Target.getTargets')).targetInfos.map((x) => `${x.type} ${x.url.slice(0, 70)}`).join('; ');
  throw new Error(`the extension background worker (${extId}) never started. The browser has: ${seen}`);
};

// Opens a tab. Now and then the browser opens one that never answers, and a test that keeps asking it seems to hang
// for hours. So each new tab has to show its page soon, or another one takes its place. The blank page that a tab
// starts with counts as loaded too, and the button pressed there does nothing.
export const openTab = async (send, url) => {
  for (let attempt = 1; ; attempt++) {
    const { targetId } = await send('Target.createTarget', { url });
    try {
      const sid = (await send('Target.attachToTarget', { targetId, flatten: true }, undefined, 10000)).sessionId;
      await send('Page.enable', {}, sid, 10000);
      const loaded = `location.href !== 'about:blank' && document.readyState === 'complete'`;
      for (const end = Date.now() + 30000; !(await send('Runtime.evaluate', { expression: loaded }, sid, 20000)).result.value;) {
        if (Date.now() > end) throw new Error(`the tab did not load ${url}`);
        await sleep(100);
      }
      return { targetId, sid };
    } catch (e) {
      send('Target.closeTarget', { targetId }).catch(() => {});
      if (attempt === 4) throw e;
      console.log(`note: a new tab did not answer, opening another (${attempt})`);
    }
  }
};

// Windows keeps a profile's files locked until every browser process has gone, so wait and try again.
export const closeBrowser = async (chrome, profile) => {
  const gone = chrome.exitCode !== null ? null : new Promise((r) => chrome.once('exit', r));
  chrome.kill();
  await Promise.race([gone, new Promise((r) => setTimeout(r, 5000))]);
  try { rmSync(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); } catch (e) { console.log(`note: left ${profile} behind (${e.code})`); }
};

// Runs a suite once for each part, each on its own port, and prints the results in order. At most four browsers run
// at once (BROWSERS sets another number): with more, some never answer.
// The result of each is said on the way, and one that takes longer than 15 minutes is stopped.
export const runParts = async (file, parts, port) => {
  const most = Math.max(1, Number(process.env.BROWSERS) || 4);
  const runs = [];
  let next = 0;
  const one = (part, i) => new Promise((done) => {
    const p = spawn(process.execPath, [file], { env: { ...process.env, PART: part, PORT: String(port + i) }, stdio: ['ignore', 'pipe', 'pipe'] });
    let text = '';
    p.stdout.on('data', (d) => { text += d; }); p.stderr.on('data', (d) => { text += d; });
    const began = Date.now(), limit = setTimeout(() => { text += `\nFAIL  part ${part} was stopped: it took longer than 15 minutes`; p.kill(); }, 15 * 60000);
    p.on('close', (code) => {
      clearTimeout(limit);
      console.log(`(${part}: ${code === 0 ? 'passed' : 'failed'} after ${Math.round((Date.now() - began) / 1000)} s)`);
      done({ part, code, text });
    });
  });
  await Promise.all(Array.from({ length: Math.min(most, parts.length) }, async (_, k) => {
    await sleep(k * 1500);
    while (next < parts.length) { const i = next++; runs[i] = await one(parts[i], i); }
  }));
  for (const r of runs) console.log(r.text.trimEnd());
  const passed = runs.reduce((n, r) => n + (r.text.match(/^PASS /gm) || []).length, 0);
  const bad = runs.filter((r) => r.code !== 0).map((r) => r.part);
  console.log(bad.length ? `Failed in: ${bad.join(', ')} (${passed} checks passed)` : `All ${passed} checks passed`);
  return bad.length ? 1 : 0;
};
