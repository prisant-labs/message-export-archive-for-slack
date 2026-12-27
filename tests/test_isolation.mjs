// Checks the wall between the panel and the other code in the Slack tab, and what happens to a panel whose extension
// is loaded again or updated while it works.
//
//   node tests/test_isolation.mjs        (from the tool folder; needs Node 18+, Python 3 and Google Chrome)
//
// The parts run side by side on PORT and the ports after it. BROWSERS=1 runs one at a time, PART=page runs one part.
// EXT_DIR=<folder> checks another copy of the extension. tests/fixtures/extension-1.5.4 is the last one whose panel
// ran among the page's own scripts: most of the page part fails there, which shows that those checks can fail.
import { cpSync, mkdirSync, readdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runParts } from './browser_tools.mjs';
import { runChecks, sleep, startRig } from './panel_rig.mjs';

const PORT = Number(process.env.PORT || 8765);
const OLD = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'extension-1.5.4');
const NEW = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'extension');
const SAM = 'o:T0MOCK/U01SELF:', C = 'C0MOCK1';
const SLOW = { settings: { delayMs: 300, jitter: 0 } }; // slow enough to be caught in the middle
const repliesOf = (caps) => new Set(caps.flatMap((c) => Object.values(c.threads).flat().map((m) => m.ts)));
const topsOf = (caps) => new Set(caps.flatMap((c) => c.messages.map((m) => m.ts)));
// Every message and reply in Slack that none of these captures holds
const lostFrom = (caps, truth) => [...truth.messages.filter((ts) => !topsOf(caps).has(ts)),
  ...Object.entries(truth.replies).filter(([p]) => truth.messages.includes(p)).flatMap(([, r]) => r.filter((ts) => !repliesOf(caps).has(ts)))];
const loose = (rig) => readdirSync(rig.downloads).filter((f) => f !== 'chat-export');
// Waits until the old panel's file is all there. Until then the browser writes to a file with another name
const arrived = (rig, what) => waitFor(async () => loose(rig).some((f) => /^chatexport-batch_.*\.zip$/.test(f)) && !await rig.inWorker(`chrome.downloads.search({ state: 'in_progress' }).then((l) => l.length)`), what, 20000).catch(() => {});
// What the person is told to do with a file saved from a panel that lost its extension
const moveIn = (rig) => { mkdirSync(rig.folder, { recursive: true }); loose(rig).forEach((f) => renameSync(path.join(rig.downloads, f), path.join(rig.folder, f))); };
const waitFor = async (get, what, ms = 45000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) { const v = await get(); if (v) return v; } throw new Error(`timed out waiting for ${what}`); };
// Starts a save of everything and waits until it has the replies of some threads
const halfway = async (tab) => {
  await tab.save({ range: 'all', attachments: 'all', finish: false });
  await tab.run(`$('[data-est=continue]').click(); return true;`);
  return tab.until(`(() => { const m = text().match(/(\\d+) \\/ (\\d+) threads/); return m && Number(m[1]) >= 2 && Number(m[1]) < Number(m[2]) && Number(m[1]); })()`, 'some threads');
};
// Presses the old panel's button with the mouse: the browser allows a second download from a page only when a person asked for it
const keep = async (tab) => tab.mouse(...await tab.inOld(`const b = $('[data-act=lost-save]'); b.scrollIntoView({ block: 'center' }); const r = b.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2];`));
// Presses the button on a tab with an old panel, and waits until the new one has taken its place
const replaced = async (tab) => { await tab.press(); await waitFor(async () => !await tab.pageSays('!!window.__chatExport'), 'the old panel to go'); await tab.panel(); };
// Presses the button, waits for the message that must come of it, and gives what was said
const pressAndHear = async (rig, tab) => {
  const n = rig.dialogs.length;
  await tab.press(); await waitFor(() => rig.dialogs.length > n, 'a message', 15000).catch(() => {});
  await sleep(500); // a second one would be a fault
  return rig.dialogs.slice(n);
};
const hosts = `[...document.documentElement.children].filter((n) => /^chat-export-host/.test(n.id)).length`;

const PARTS = {
  // ------------------------------------------------------------ the extension is loaded again in the middle of a save
  async reload(check) {
    const rig = await startRig(PORT, SLOW);
    try {
      const truth = await rig.mock(`/mock/truth?channel=${C}`), store = async () => { const s = await rig.store(); return { point: s[`${SAM}conv:${C}`], runs: (s[`${SAM}history`] || []).filter((h) => h.file).length, left: s[`${SAM}checkpoint`] }; };
      let tab = await rig.open(`/client/T0MOCK/${C}`);
      const had = await halfway(tab);
      await tab.reloadExtension();
      const said = await waitFor(() => tab.inOld(`return /extension was reloaded/.test(root().textContent) && !!$('[data-act=lost-save]') && $('[data-lost]').textContent.replace(/\\s+/g, ' ');`), 'the old panel to notice', 15000).catch((e) => e.message);
      check('1. a panel whose extension was loaded again says so, and offers what it holds', /still holds/.test(said) && new RegExp(`${truth.messages.length} messages`).test(said), said);
      await tab.panel();
      await tab.until(`!!$('.body:not(.hidden) [data-act=resume]')`, 'the unfinished save').catch(() => {});
      const both = await tab.pageSays(hosts), offer = await tab.show('save');
      check('2. a new panel opens beside it, without removing it, and offers what was stored', both === 2 && !!await tab.inOld(`return root().host.isConnected && !!$('[data-act=lost-save]');`) && /Unfinished capture/.test(offer), { both, offer: offer.slice(0, 200) });
      const apart = await tab.run(`const a = window.__chatExport && root().querySelector('.panel').getBoundingClientRect(); return a && a.left;`), oldRight = await tab.inOld(`return $('.panel').getBoundingClientRect().right;`);
      check('3. the two do not cover each other', oldRight !== null && oldRight <= apart, { oldRight, apart });

      const before = await store();
      await keep(tab);
      await arrived(rig, 'the file from the old panel');
      const files = loose(rig), after = await store();
      check('4. what the old panel saves is one ordinary file, and counts as nothing: no starting point, no saved run', files.length === 1 && !after.point && !after.runs && !!after.left && JSON.stringify(after) === JSON.stringify(before), { files, after: { ...after, left: !!after.left } });
      if (files.length) moveIn(rig);
      const kept = rig.captures();
      check('5. that file holds every message and thread that was collected, and does not claim to be complete', kept.length === 1 && topsOf(kept).size === truth.messages.length && Object.keys(kept[0].threads).length >= had && kept[0].capture.status !== 'complete' && kept[0].capture.saved === null,
        kept.map((c) => [c.capture.status, c.messages.length, Object.keys(c.threads).length, had]));

      await tab.run(`$('.body:not(.hidden) [data-act=resume]').click(); return begun();`);
      const done = await tab.settle(); const all = rig.captures(), whole = all.filter((c) => c.capture.status === 'complete');
      check('6. Resume in the new panel finishes the save, and nothing is missing', /Saved \d+ messages/.test(done) && whole.length === 1 && !lostFrom(whole, truth).length && !!(await store()).point, { done, lost: lostFrom(whole, truth).slice(0, 4) });
      const { restore } = rig.merge();
      check('7. merging takes both files, the fuller one too', new Set(all.map((c) => c.capture.id)).size === all.length && restore.items.some((i) => i.channel === C && i.saved.length === 1 && i.saved[0][0] === '0'), all.map((c) => c.capture.id.slice(0, 8)));

      // Closing the old panel is the person's choice, and it asks
      const close = (answer) => tab.inOld(`let asked = ''; window.confirm = (q) => { asked = q; return ${answer}; }; $('[data-act=lost-close]').click(); return asked;`);
      const no = await close(false), stays = await tab.pageSays(hosts), yes = await close(true);
      check('8. closing the old panel asks first, and the new one stays', /What it holds is lost/.test(no) && stays === 2 && no === yes && await tab.pageSays(hosts) === 1 && /Signed in/.test(await tab.who()), { no, stays, yes });

      // Nothing going on: the old panel makes room by itself
      await tab.reloadExtension(); await tab.panel();
      check('9. an idle panel makes room for the new one', await tab.pageSays(hosts) === 1 && /Signed in/.test(await tab.who()));
      await tab.close();

      // An update of the watch list that was collected and could not be saved is in the tab only: no unfinished save holds it
      await rig.inWorker(`chrome.storage.local.clear().then(() => true)`);
      await rig.put({ settings: { delayMs: 5, jitter: 0 }, agreed: { text: 1, at: '2026-01-01T00:00:00Z' }, [`${SAM}watch`]: [{ channel: C, label: '#product-launch', attachments: 'none' }, { channel: 'C0MOCK2', label: '#design-crit', attachments: 'all' }] });
      tab = await rig.open(`/client/T0MOCK/${C}`);
      await rig.inWorker(`(() => { chrome.downloads.download = () => Promise.reject(new Error('download interrupted: FILE_NO_SPACE')); return true; })()`);
      await tab.show('watch'); await tab.run(`$('[data-act=update-all]').click(); return begun();`);
      await tab.until(`(() => { const c = $('[data-est=continue]'); if (c) c.click(); return /Save the file again/.test(text()); })()`, 'the update to fail to save', 60000);
      const u = { text: await tab.run('return text();') };
      const nFiles = rig.captures().length;
      await tab.reloadExtension(); await sleep(1500); await tab.panel();
      await keep(tab);
      await arrived(rig, 'the file with the update');
      const seen = { files: loose(rig), panel: await tab.inOld(`return $('[data-lost]').textContent.slice(-160);`) }; moveIn(rig);
      const s = await rig.store(), more = rig.captures().slice(nFiles), truth2 = await rig.mock('/mock/truth?channel=C0MOCK2');
      check('10. an update that was collected but not saved is kept the same way, attachments too', /was not saved/.test(u.text) && more.length === 2 && !lostFrom(more, truth).length && !lostFrom(more, truth2).length && more.some((c) => c.files.some((f) => f.status === 'downloaded'))
        && !s[`${SAM}conv:${C}`] && !(s[`${SAM}history`] || []).some((h) => h.file), { said: u.text.slice(0, 200), n: more.length, seen });
      const said2 = rig.merge(path.join(rig.profile, 'second')).said;
      check('11. merge.py opens it', /batch chatexport-batch_\S+: 2 captures/.test(said2), said2.slice(0, 400));
    } finally { await rig.stop(); }
  },

  // ------------------------------------------------------------ the API has another address than the page, as at Slack
  // The panel itself sends its token to slack.com or the page's own address only, so these requests are made beside it,
  // with the options it uses. The second address is the same computer on another port: another origin, but the same site.
  async api(check) {
    const apiPort = PORT + 40, rig = await startRig(PORT, { apiPort });
    try {
      const tab = await rig.open('/client/T0MOCK/C0RANDOM');
      const call = (path, options = `credentials: 'include', redirect: 'error'`) => `(async () => { const body = new FormData(); body.append('token', JSON.parse(localStorage.getItem('localConfig_v2')).teams.T0MOCK.token);
        return fetch('http://127.0.0.1:${apiPort}${path}', { method: 'POST', body, ${options} }).then((r) => r.json()).then((j) => j.user_id || j.error, (e) => e.message); })()`;
      const ask = async (run, ...a) => { await rig.mock('/mock/calls'); const said = await run(call(...a)); return { said, by: (await rig.mock('/mock/calls')).map((c) => c.asked_by).filter((x) => x.port === apiPort) }; }; // the panel's own sign-in, to the page's address, can come in between
      const page = (code) => tab.pageSays(code), panel = (code) => tab.run(`return ${code};`);
      const theirs = await ask(page, '/api/auth.test'), ours = await ask(panel, '/api/auth.test');
      const want = JSON.stringify([{ origin: rig.origin, cookie: true, site: 'same-site', port: apiPort }]);
      check('1. from the panel, a call to another address carries the page’s origin and the cookie, as the page’s own calls do', theirs.said === 'U01SELF' && ours.said === 'U01SELF' && JSON.stringify(theirs.by) === want && JSON.stringify(ours.by) === want, { theirs, ours });
      const bare = await ask(panel, '/api/auth.test', `credentials: 'omit'`);
      check('2. without cookies there is none, so the check above can tell', bare.by.length === 1 && bare.by[0].cookie === false, bare);
      const shut = [await ask(page, '/mock/ratelimit'), await ask(panel, '/mock/ratelimit')].map((x) => x.said);
      check('3. the panel gets no more than the page: an address that does not let the page in refuses it too', shut.every((x) => /Failed to fetch/.test(x)), shut);
    } finally { await rig.stop(); }
  },

  // ------------------------------------------------------------ what the page's own code can do. All of it runs as the page's scripts do
  async page(check) {
    const rig = await startRig(PORT, { stored: { 'conv:C0GENERAL': { lastLatestTs: '1700000000.000100' } } });
    try {
      const tab = await rig.open('/client/T0MOCK/C0MOCK2', { panel: false });
      // Before the panel is there, as Slack's code is: keep every shadow root and message, answer in the extension's place
      // that all went well, and look at everything that passes through what the page can replace.
      await tab.pageSays(`(() => {
        window.__roots = []; const attach = Element.prototype.attachShadow; Element.prototype.attachShadow = function (o) { const r = attach.call(this, { ...o, mode: 'open' }); __roots.push(r); return r; };
        window.__answers = {}; window.__passed = [];
        window.addEventListener('message', (e) => { const d = e.data || {}; if (d.chatExportBridge === 'res2') __answers[d.id] = d;
          if (d.chatExportBridge === 'req2' && d.op === 'download' && !d.mine) window.postMessage({ chatExportBridge: 'res2', id: d.id, value: true }, location.origin); });
        for (const [o, k] of [[window, 'fetch'], [window, 'confirm'], [JSON, 'parse'], [JSON, 'stringify'], [URL, 'createObjectURL'], [Storage.prototype, 'getItem'], [FormData.prototype, 'append'], [Map.prototype, 'set']]) {
          const real = o[k]; o[k] = function (...a) { __passed.push(k); return real.apply(this, a); }; }
        window.__inside = new Set(); const look = (n, how) => { const e = n && (n.nodeType === 3 ? n.parentNode : n); if (e && e.getRootNode && e.getRootNode() !== document) __inside.add(how); }; window.__look = look;
        for (const t of ['pointerdown', 'mousedown', 'click', 'focusin', 'focusout', 'keydown', 'beforeinput', 'input', 'change', 'selectionchange'])
          window.addEventListener(t, (e) => { look(e.target, t); look(e.relatedTarget, t); e.composedPath().forEach((n) => look(n, t)); if (e.getTargetRanges) e.getTargetRanges().forEach((r) => look(r.startContainer, t)); }, true);
        for (const type of ['event', 'first-input', 'layout-shift', 'largest-contentful-paint']) new PerformanceObserver((l) => l.getEntries().forEach((e) => { look(e.target, type); look(e.element, type); (e.sources || []).forEach((s) => look(s.node, type)); })).observe({ type, buffered: true });
        return true; })()`);
      await tab.panel();
      await tab.save({ range: 'all' });
      const files = () => rig.inWorker(`chrome.downloads.search({}).then((l) => l.length)`), tabs = () => rig.inWorker('chrome.tabs.query({}).then((l) => l.length)');
      const had = { stored: JSON.stringify(await rig.store()), files: await files(), tabs: await tabs() };
      const passed = await tab.pageSays('[...new Set(__passed)]');
      check('1. what the panel reads, sends and keeps does not pass through anything the page can replace', !passed.length, passed);

      // Every request the link of 1.5.4 answered, and the ways a page has to reach an extension
      const told = await tab.pageSays(`(async () => {
        const ops = [['get', { key: 'settings' }], ['keys'], ['set', { key: 'settings', value: { stolen: 1 } }], ['setMany', { items: [['conv:C0GENERAL', { lastLatestTs: '1900000000.000100' }]] }], ['del', { key: 'settings' }],
          ['restore'], ['viewer', { settings: true }], ['download', { name: 'planted.txt', blob: new Blob(['planted']) }], ['wipe']];
        for (const [op, a] of ops) { window.postMessage({ chatExportBridge: 'req2', id: 'me-' + op, op, mine: true, ...a }, location.origin); await new Promise((r) => setTimeout(r, 250)); }
        await new Promise((r) => setTimeout(r, 1500));
        const api = typeof chrome === 'undefined' ? [] : ['storage', 'downloads', 'dom', 'scripting'].filter((k) => chrome[k]);
        return { answered: Object.keys(__answers).filter((k) => k.startsWith('me-')), api, panel: !!window.__chatExport }; })()`);
      check('2. the page gets no answer, and has nothing of the extension or the panel in its own world', !told.answered.length && !told.api.length && !told.panel, told);
      const now = JSON.stringify(await rig.store());
      check('3. the page changed nothing that is stored', now === had.stored, now.slice(0, 200));
      check('4. the page made the extension save no file and open no tab', await files() === had.files && await tabs() === had.tabs && !rig.files().includes('planted.txt'), { files: await files(), tabs: await tabs(), had: [had.files, had.tabs] });

      // A download that fails, with the page saying that it went well
      await rig.inWorker(`(() => { chrome.downloads.download = () => Promise.reject(new Error('download interrupted: FILE_NO_SPACE')); return true; })()`);
      await tab.pageSays(`history.pushState(null, '', '/client/T0MOCK/C0RANDOM'), true`); await sleep(1500);
      const said = await tab.save({ range: 'all' }), s = await rig.store();
      check('5. a save that was not written does not count, whatever the page answers', /was not saved/.test(said) && !s[`${SAM}conv:C0RANDOM`] && !s[`${SAM}history`].some((h) => h.channel === 'C0RANDOM' && h.file), said.slice(0, 160));

      // The controls. A person clicks and types in the panel while the page watches
      await tab.show('save');
      const at = await tab.run(`const f = $('[data-in=link]'); f.scrollIntoView({ block: 'center' }); const a = f.getBoundingClientRect(), b = $('[data-tab=save]').getBoundingClientRect(); return [[b.x + 9, b.y + 9], [a.x + 9, a.y + 9]];`);
      for (const [x, y] of at) await tab.mouse(x, y);
      await tab.type('q'); await sleep(600);
      const typed = await tab.run(`return $('[data-in=link]').value;`);
      const found = await tab.pageSays(`(() => { const h = document.getElementById('chat-export-host'), [x, y] = ${JSON.stringify(at[1])};
        __look(document.activeElement, 'active element'); document.elementsFromPoint(x, y).forEach((n) => __look(n, 'elements at a point'));
        const r = document.caretRangeFromPoint && document.caretRangeFromPoint(x, y); if (r) __look(r.startContainer, 'caret range'); const p = document.caretPositionFromPoint && document.caretPositionFromPoint(x, y); if (p) __look(p.offsetNode, 'caret position');
        const sel = getSelection(); __look(sel.anchorNode, 'selection'); if (sel.getComposedRanges) sel.getComposedRanges().forEach((x) => __look(x.startContainer, 'composed ranges'));
        document.getAnimations().concat(h.getAnimations({ subtree: true })).forEach((a) => __look(a.effect.target, 'animations'));
        if (h.shadowRoot) __inside.add('shadowRoot'); if (__roots.length) __inside.add('attachShadow'); return [...__inside]; })()`);
      check('6. the page cannot get at a button or field of the panel, also while somebody uses it', typed === 'q' && !found.length, { typed, found });

      // The signal that asks a panel without its extension for room does nothing to a working one
      await tab.pageSays(`(() => { const h = document.getElementById('chat-export-host'); h.dispatchEvent(new Event('chat-export-make-room')); h.click(); return true; })()`); await sleep(400);
      check('7. the page cannot close a working panel with the signal between panels', await tab.pageSays(hosts) === 1 && /Signed in/.test(await tab.who().catch(() => '')));
    } finally { await rig.stop(); }
  },

  // ------------------------------------------------------------ the tab still has the panel of version 1.5.4, which ran among the page's scripts
  async older(check) {
    const rig = await startRig(PORT, { ...SLOW, from: OLD });
    try {
      const truth = await rig.mock(`/mock/truth?channel=${C}`);
      const theirs = () => tab.pageSays(`(() => { const p = window.__chatExport; return p && { version: p.version, running: p.isRunning() }; })()`);
      let tab = await rig.open(`/client/T0MOCK/${C}`);
      await halfway(tab);
      await tab.pageSays(`(() => { const real = window.setTimeout.bind(window); window.setTimeout = (f, ms, ...a) => (ms < 20000 ? real(f, ms, ...a) : real(function go() { if (window.__enough) f(...a); else real(go, 100); }, 100)); return true; })()`); // its long waits end when the test says so
      await tab.reloadExtension({ from: NEW });
      let said = await pressAndHear(rig, tab);
      const during = await theirs();
      check('1. an old panel that is working stays, no second one opens, and the message says what to do', during && during.running && await tab.pageSays(hosts) === 1 && said.length === 1 && /1\.5\.4/.test(said[0]) && /Finish or cancel/.test(said[0]) && /reload this tab/.test(said[0]), { during, said });
      // Its link to the extension has ended, so it stops by itself after a while
      await tab.pageSays('window.__enough = true');
      await waitFor(async () => { const x = await theirs(); return x && !x.running; }, 'the old panel to give up', 60000);
      rig.answers.push(false); said = await pressAndHear(rig, tab);
      const kept = await theirs();
      check('2. one with an unfinished save is replaced only after a yes', !!kept && said.length === 1 && /unfinished save/.test(said[0]), { kept, said });
      await replaced(tab);
      const offer = await tab.show('save');
      check('3. after a yes the new panel takes over, and offers the unfinished save', !await theirs() && await tab.pageSays(hosts) === 1 && /Unfinished capture/.test(offer), offer.slice(0, 200));
      await tab.run(`$('.body:not(.hidden) [data-act=resume]').click(); return begun();`); await tab.settle();
      const caps = rig.captures();
      check('4. Resume finishes what the old version began, with nothing missing', caps.length === 1 && caps[0].capture.status === 'complete' && !lostFrom(caps, truth).length, lostFrom(caps, truth).slice(0, 4));
      const s = await rig.store();
      check('5. what the old version stored is read as it was', !!s[`${SAM}conv:${C}`] && s.settings.delayMs === 300 && s.agreed.text === 1, Object.keys(s).join(' '));
      await tab.close();
    } finally { await rig.stop(); }

    // An idle old panel, and files replaced without loading the extension again
    const two = await startRig(PORT, { from: OLD });
    try {
      let tab = await two.open('/client/T0MOCK/C0RANDOM');
      cpSync(NEW, two.ext, { recursive: true, filter: (f) => !/background\.js$/.test(f) }); // the browser still runs the old background.js
      await tab.pageSays('location.reload(), true'); await sleep(1500);
      const said = await pressAndHear(two, tab);
      check('6. new files under the old extension: the panel does not start in the page, and says to reload the extension', await tab.pageSays(hosts) === 0 && said.some((d) => /reload the extension to finish updating/i.test(d) && /1\.5\.4/.test(d)), said);
      await tab.close();
    } finally { await two.stop(); }
    const three = await startRig(PORT, { from: OLD });
    try {
      const tab = await three.open('/client/T0MOCK/C0RANDOM');
      await tab.reloadExtension({ from: NEW });
      const n = three.dialogs.length; await replaced(tab);
      check('7. an idle old panel is replaced without a question', !await tab.pageSays('!!window.__chatExport') && await tab.pageSays(hosts) === 1 && three.dialogs.length === n, three.dialogs.slice(n));
    } finally { await three.stop(); }
    // One that was cancelled and still offers what it collected, after the stored copy was cleared
    const four = await startRig(PORT, { ...SLOW, from: OLD });
    try {
      const tab = await four.open(`/client/T0MOCK/${C}`);
      await halfway(tab);
      await tab.run(`$('.body:not(.hidden) [data-act=cancel]').click(); return true;`);
      await tab.until(`!!$('.body:not(.hidden) [data-act=save-collected]')`, 'the old panel to offer what it has');
      await four.inWorker('chrome.storage.local.clear().then(() => true)');
      await tab.reloadExtension({ from: NEW });
      four.answers.push(false); const said = await pressAndHear(four, tab);
      check('8. an old panel that holds a cancelled save is replaced only after a yes, also when nothing is stored', !!await tab.pageSays('!!window.__chatExport') && said.length === 1 && /unfinished save/.test(said[0]), said);
    } finally { await four.stop(); }
  },
};

if (!process.env.PART) process.exit(await runParts(fileURLToPath(import.meta.url), Object.keys(PARTS), PORT));
process.exit(await runChecks(PARTS[process.env.PART]));
