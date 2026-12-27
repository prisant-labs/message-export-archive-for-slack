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
// worlds holds, for each page, the places code runs in that belong to an extension, oldest first (see inPanel).
export const startBrowser = async (profile, flags = [], onEvent = () => {}) => {
  for (let attempt = 1; ; attempt++) {
    const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-pipe', ...flags, `--user-data-dir=${profile}`,
      '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
    const waiting = new Map(), worlds = new Map();
    const onWorld = ({ method, params, sessionId }) => {
      const list = worlds.get(sessionId) || [];
      if (method === 'Runtime.executionContextCreated' && params.context.auxData.type === 'isolated') worlds.set(sessionId, [...list, { id: params.context.uniqueId, origin: params.context.origin }]);
      if (method === 'Runtime.executionContextDestroyed') worlds.set(sessionId, list.filter((w) => w.id !== params.executionContextUniqueId));
      if (method === 'Runtime.executionContextsCleared') worlds.delete(sessionId);
    };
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
        if (msg.id) waiting.get(msg.id)?.(msg); else { onWorld(msg); onEvent(msg, send); }
      }
    });
    try {
      await send('Browser.getVersion', {}, undefined, 60000); // 30 s has been seen while another program kept the disk busy
      return { chrome, send, worlds };
    } catch (e) {
      chrome.kill();
      if (attempt === 3) throw e;
      console.log(`note: the browser did not answer, starting it again (${attempt})`);
      await sleep(1000);
    }
  }
};

// Runs code in a page as the page's own scripts do, or in another world of it when one is named.
export const evaluate = async (send, sid, expression, uniqueContextId) => {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, ...(uniqueContextId ? { uniqueContextId } : {}) }, sid);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception ? r.exceptionDetails.exception.description : r.exceptionDetails.text);
  return r.result.value;
};

// The panel runs in the extension's own world of the page: the elements are the page's, the variables are not. A world
// gets a new ID with every page load and every load of the extension. Newest first.
export const extensionWorlds = async ({ send, worlds }, extId, sid) => {
  await send('Runtime.enable', {}, sid); // from here on the browser reports them
  return (worlds.get(sid) || []).filter((w) => w.origin === `chrome-extension://${extId}`).map((w) => w.id).reverse();
};
// Those that hold a panel. There can be two: one left behind when the extension was loaded again, and the new one.
export const panelWorlds = async (browser, extId, sid) => {
  const found = [];
  for (const id of await extensionWorlds(browser, extId, sid)) {
    if (await evaluate(browser.send, sid, '!!window.__chatExport', id).catch(() => false)) found.push(id);
  }
  return found;
};
// Runs code where the newest panel is. Versions up to 1.5.4 kept it among the page's own scripts, so that is the last
// place to look: EXT_DIR can then point a test at an older version.
export const inPanel = async (browser, extId, sid, expression) => {
  const [newest] = await panelWorlds(browser, extId, sid);
  if (!newest && !await evaluate(browser.send, sid, '!!window.__chatExport')) throw new Error('there is no panel in this page');
  return evaluate(browser.send, sid, expression, newest);
};
// For code that runs where the panel is: what is inside it. Its root is closed, and only an extension may open one.
export const ROOT = `const rootOf = (host) => host && (host.shadowRoot || chrome.dom.openOrClosedShadowRoot(host)); const root = () => rootOf(document.getElementById('chat-export-host'));`;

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
    if (await fetch(`${origin}/mock/truth?channel=C0MOCK1`, { signal: AbortSignal.timeout(5000) }).then((r) => r.json()).then((j) => j.messages.length > 0, () => false)) return;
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
// listed, so what the extension has in this page (once its button was pressed) asks it something until it shows up.
// Attaching keeps it awake.
// again: loads the extension once more. Now and then a new browser never starts the worker, and nothing else wakes it.
// Only for the start of a test: it cuts off a panel that is already open.
export const attachWorker = async (browser, extId, page, again = null) => {
  const { send } = browser;
  for (let k = 0; k < 120; k++) {
    const sw = (await send('Target.getTargets')).targetInfos.find((x) => x.type === 'service_worker' && x.url.includes(extId));
    if (sw) return (await send('Target.attachToTarget', { targetId: sw.targetId, flatten: true })).sessionId;
    if (k % 4 === 3) for (const w of await extensionWorlds(browser, extId, page)) await send('Runtime.evaluate', { expression: `chrome.runtime.sendMessage({ op: 'restore' }).then(() => true)`, awaitPromise: true, uniqueContextId: w }, page, 5000).catch(() => {});
    if (again && k % 40 === 39) { console.log('note: the extension background worker did not start, loading the extension again'); await again(); }
    await sleep(250);
  }
  const seen = (await send('Target.getTargets')).targetInfos.map((x) => `${x.type} ${x.url.slice(0, 70)}`).join('; ');
  throw new Error(`the extension background worker (${extId}) never started. The browser has: ${seen}`);
};

// The same, and waits until the worker can be used. One that has only just started has no chrome.* yet. One that does not
// answer at all is asked again from the start: until then, a press of the button can do nothing either.
export const readyWorker = async (browser, extId, page, again = null) => {
  for (let k = 0, silent = 0, w = await attachWorker(browser, extId, page, again); ; k++) {
    const r = await browser.send('Runtime.evaluate', { expression: `typeof chrome !== 'undefined' && !!chrome.storage`, returnByValue: true }, w, 5000).catch((e) => ({ why: e.message }));
    if (r.result && r.result.value) return w;
    if (k === 100 || silent === 5) throw new Error(`the extension background worker started but never became ready${r.why ? `: ${r.why}` : ''}`);
    if (r.why) { console.log(`note: the extension background worker did not answer, attaching again (${++silent})`); w = await attachWorker(browser, extId, page, again); }
    await sleep(100);
  }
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
