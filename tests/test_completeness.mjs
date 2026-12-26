// Checks that nothing is skipped quietly, and that stored data stays with the person and workspace it belongs to.
//
//   node tests/test_completeness.mjs     (from the tool folder; needs Node 18+, Python 3 and Google Chrome)
//
// The parts run side by side, each with its own browser and fake Slack, on PORT and the ports after it. At most
// four run at once; BROWSERS=2 is kinder to a busy computer.
// PART=accounts runs one.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PYTHON, runParts } from './browser_tools.mjs';
import { runChecks, sleep, startRig } from './panel_rig.mjs';

const PORT = Number(process.env.PORT || 8765);
const SAM = 'o:T0MOCK/U01SELF:', BEA = 'o:T0MOCK/U01BBB:', TOMAS = 'o:T0TIDE/U0TTOMAS:';
// The browser gives stored records back with their fields in another order
const plain = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));
const same = (a, b) => plain(a) === plain(b);
const two = (n) => String(n).padStart(2, '0');
const day = (sec) => { const d = new Date(sec * 1000); return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`; };
const local = (date, plus) => { const d = new Date(`${date}T00:00:00`); d.setDate(d.getDate() + plus); return d.getTime() / 1000; };
// What the saved captures of a conversation hold together
const found = (rig, channel) => {
  const mine = rig.captures().filter((c) => c.capture.target.channel === channel);
  return { tops: new Set(mine.flatMap((c) => c.messages.map((m) => m.ts))), replies: new Set(mine.flatMap((c) => Object.values(c.threads).flat().map((m) => m.ts))) };
};
// Every message, and every reply to one, since a moment that is in Slack and in no capture
const lost = (rig, channel, truth, since) => {
  const have = found(rig, channel);
  return [...truth.messages.filter((ts) => Number(ts) >= since && !have.tops.has(ts)),
    ...Object.entries(truth.replies).filter(([p]) => Number(p) >= since && truth.messages.includes(p)).flatMap(([, r]) => r.filter((ts) => !have.replies.has(ts)))];
};
// Holes between the first moment asked for and the last saved, worked out apart from the panel
const gaps = (rec) => {
  let end = [...rec.saved, ...rec.asked].reduce((a, [x]) => (a === null || Number(x) < Number(a) ? x : a), null);
  const out = [];
  for (const [a, b] of rec.saved) { if (Number(a) - Number(end) > 0.000002) out.push([end, a]); end = b; }
  return out;
};
// Messages the panel would never fetch: in no capture and in no gap, although the next update starts after them
const skipped = (rig, channel, truth, rec) => {
  const have = found(rig, channel), first = Math.min(...[...rec.saved, ...(rec.asked || [])].map(([a]) => Number(a)));
  const inGap = (t) => gaps({ saved: rec.saved, asked: rec.asked || [] }).some(([a, b]) => Number(a) <= t && t <= Number(b));
  return truth.messages.filter((ts) => !have.tops.has(ts) && Number(ts) >= first && Number(ts) < Number(rec.lastLatestTs) && !inGap(Number(ts)));
};
const W = (c) => ({ channel: c, label: `#${c}`, attachments: 'none' });
// Nothing stored but these records. The answer to the first question stays, or an open panel would ask it again
const afresh = async (rig, items = {}) => { await rig.inWorker("chrome.storage.local.get(null).then((s) => chrome.storage.local.remove(Object.keys(s).filter((k) => k !== 'kv:agreed'))).then(() => true)"); await rig.put({ settings: { delayMs: 5, jitter: 0 }, ...items }); };
// Checks that go on after one that stops: body gives [ok, detail]
const stepper = (check) => async (name, body) => { try { const [ok, detail] = await body(); check(name, ok, detail); } catch (e) { check(name, false, e.message); } };
const channels = (list) => (list || []).map((w) => w.channel).sort().join(',');

const PARTS = {
  // ------------------------------------------------------------ whose data it is
  async accounts(check) {
    const old = { // what version 1.5.3 stored: nothing says whose it is
      watch: [{ channel: 'C0MOCK1', label: '#product-launch', attachments: 'images', runs: 3 }, { channel: 'C0EXTMAPS', label: '#ext-tidewater-maps', attachments: 'none', runs: 1 }],
      history: [{ id: 'h2', at: '2026-11-02T00:00:00Z', channel: 'C0EXTMAPS', label: '#ext-tidewater-maps', kind: 'conversation', status: 'complete', range: { mode: 'all' }, counts: { messages: 2 } },
        { id: 'h1', at: '2026-11-01T00:00:00Z', channel: 'C0MOCK1', label: '#product-launch', kind: 'conversation', status: 'complete', range: { mode: 'all' }, counts: { messages: 9 } }],
      'conv:C0MOCK1': { lastLatestTs: '1700000000.000100', lastSavedAt: '2026-11-01T00:00:00Z' }, 'conv:C0EXTMAPS': { lastLatestTs: '1700000500.000100', lastSavedAt: '2026-11-02T00:00:00Z' },
      'threads:C0MOCK1': { '1699990000.000100': '1700000000.000200' }, 'user:U01BBB': { name: 'bea', looked_up_at: '2026-11-01T00:00:00Z' },
    };
    const rig = await startRig(PORT, { stored: old });
    try {
      let tab = await rig.open('/client/T0MOCK/C0MOCK1?teams=both');
      let s = await rig.store();
      check('1. old data is shown for the person to claim, and nothing is stored as theirs before they do', /Whose are these/.test(await tab.show('watch')) && !s[`${SAM}watch`], Object.keys(s).join(' '));
      await tab.show('save'); // it draws a card of its own
      await tab.run(`$('.body:not(.hidden) [data-legacy-pick=C0MOCK1]').click(); return true;`);
      await tab.show('settings'); await tab.show('watch'); // the choice made on one tab holds on the other
      const held = await tab.run(`return $$('.body:not(.hidden) [data-legacy-pick]').filter((x) => x.checked).map((x) => x.dataset.legacyPick).join();`);
      // ... also when the button is pressed before the other tab is drawn again: it still shows the choice from before
      await tab.run(`for (const c of ['C0MOCK1', 'C0EXTMAPS']) $('.body:not(.hidden) [data-legacy-pick=' + c + ']').click();
        $('[data-tab=save]').click(); $('.body:not(.hidden) [data-act=legacy-mine]').click(); await wait(500); return true;`);
      s = await rig.store();
      check('2. the ticked conversation is theirs, with its starting point, threads and history', held === 'C0EXTMAPS' && channels(s[`${SAM}watch`]) === 'C0MOCK1' && same(s[`${SAM}conv:C0MOCK1`], old['conv:C0MOCK1'])
        && same(s[`${SAM}threads:C0MOCK1`], old['threads:C0MOCK1']) && s[`${SAM}history`].map((h) => h.id).join() === 'h1' && !s[`${SAM}conv:C0EXTMAPS`], { held, watch: s[`${SAM}watch`] });
      check('3. the old data is still there, unchanged, for an older version', Object.entries(old).every(([k, v]) => same(s[k], v)));
      check('4. the card is gone', !/Whose are these/.test(await tab.show('watch')));

      const other = await rig.open('/client/T0TIDE/C0EXTMAPS?teams=both');
      const text = await other.show('watch');
      check('5. in another workspace only what is left is offered', /Whose are these/.test(text) && /#ext-tidewater-maps/.test(text) && !/#product-launch/.test(text), text.slice(0, 300));
      await other.run(`$('[data-act=legacy-mine]').click(); await wait(500); return true;`);
      s = await rig.store();
      check('6. each workspace has its own list', channels(s[`${SAM}watch`]) === 'C0MOCK1' && channels(s[`${TOMAS}watch`]) === 'C0EXTMAPS');

      // The channel both companies share has one ID
      await tab.run(`history.pushState(null, '', '/client/T0MOCK/C0EXTMAPS'); return true;`);
      await tab.until(`/C0EXTMAPS/.test($('[data-pane=save]').textContent) || !!$('[data-tab=save]').click()`, 'the shared channel');
      await tab.save({ range: 'all' });
      s = await rig.store();
      check('7. saving the shared channel in one workspace leaves the other one’s starting point alone', s[`${SAM}conv:C0EXTMAPS`] && same(s[`${TOMAS}conv:C0EXTMAPS`], old['conv:C0EXTMAPS']) && s[`${TOMAS}history`].length === 1,
        [s[`${SAM}conv:C0EXTMAPS`], s[`${TOMAS}conv:C0EXTMAPS`]]);
      // Signed out of the first workspace elsewhere, with this tab still showing it
      await tab.pageSays(`(() => { const c = JSON.parse(localStorage.getItem('localConfig_v2')); delete c.teams.T0MOCK; c.lastActiveTeamId = 'T0TIDE'; localStorage.setItem('localConfig_v2', JSON.stringify(c)); return true; })()`);
      const n = rig.files().length;
      const no = await tab.save({ range: 'all' });
      check('7b. signed out of the workspace on screen: refused, not saved as someone from another one', /not signed in to the workspace/.test(no) && rig.files().length === n && same((await rig.store())[`${TOMAS}conv:C0EXTMAPS`], old['conv:C0EXTMAPS']), no);
      await other.close(); await tab.close();

      // Slack changes workspace in the same tab
      tab = await rig.open('/client/T0MOCK/C0MOCK1?teams=both');
      await tab.run(`history.pushState(null, '', '/client/T0TIDE/C0TIDEHQ'); return true;`);
      await tab.until(`/tomas/.test($('[data-id=who]').textContent)`, 'the panel to follow to the other workspace', 8000).catch(() => {});
      check('8. the panel follows when the tab moves to another workspace', /tomas/.test(await tab.who()) && /#ext-tidewater-maps/.test(await tab.show('watch')) && !/#product-launch/.test(await tab.show('watch')), await tab.who());
      await tab.save({ range: 'all' });
      let c = rig.captures().at(-1).capture;
      check('9. a save there is that workspace’s, in the file and in the history', c.workspace.team_id === 'T0TIDE' && c.captured_by.user_id === 'U0TTOMAS' && (await rig.store())[`${TOMAS}history`][0].id === c.id, c.workspace);
      await tab.close();

      // Someone else signs in between opening the panel and pressing Save
      tab = await rig.open('/client/T0MOCK/C0MOCK2');
      const before = (await rig.store())[`${SAM}history`].length;
      await tab.signIn('bea');
      await tab.save({ range: 'all' });
      s = await rig.store(); c = rig.captures().at(-1).capture;
      check('10. a save after someone else signed in is credited to them', c.captured_by.user_id === 'U01BBB' && s[`${BEA}history`][0].id === c.id && s[`${SAM}history`].length === before, c.captured_by);
      await tab.close();

      // ... and in the middle of a save
      tab = await rig.open('/client/T0MOCK/C0MOCK2');
      await tab.save({ range: 'all', finish: false });
      await tab.signIn('bea');
      await tab.settle();
      s = await rig.store(); c = rig.captures().at(-1).capture;
      check('11. a save that was already running stays with the person who started it', c.captured_by.user_id === 'U01SELF' && s[`${SAM}history`][0].id === c.id, c.captured_by);
      await tab.close();

      // An unfinished save
      tab = await rig.open('/client/T0MOCK/C0SUPPORT');
      await tab.save({ range: 'all', finish: false });
      await tab.close();
      tab = await rig.open('/client/T0MOCK/C0SUPPORT?as=bea');
      const hers = await tab.show('save');
      await tab.close();
      tab = await rig.open('/client/T0MOCK/C0SUPPORT');
      check('12. an unfinished save is offered to its owner only', !/Unfinished capture/.test(hers) && /Unfinished capture/.test(await tab.show('save')), hers.slice(0, 200));

      // Everything, out and in
      const full = await rig.store();
      await tab.show('settings');
      await tab.run(`$('[data-act=s-backup]').click(); return true;`);
      await tab.until(`/records to/.test(said())`, 'the export');
      const file = JSON.parse(readFileSync(path.join(rig.folder, rig.files().find((f) => f.startsWith('chatexport-everything_'))), 'utf8'));
      const skip = (o) => Object.fromEntries(Object.entries(o).filter(([k]) => !/^(exports|calls:|agreed$)/.test(k)).sort());
      check('13. Export everything holds every record of everyone, but not the answer to the first question', same(skip(Object.fromEntries(file.items)), skip(full)) && !file.items.some(([k]) => k === 'agreed'), `${file.items.length} records, ${Object.keys(full).length} stored`);
      await tab.run(`window.confirm = () => true; $('[data-act=s-wipe]').click(); await wait(700); return true;`);
      check('14. Forget all local data clears everyone', !Object.keys(await rig.store()).some((k) => k !== 'owners' && !k.startsWith('calls:')), Object.keys(await rig.store()).join(' '));
      // The first question is asked again. Agreeing connects as at the start
      const agree = async (t) => { await t.run(`const yes = $('[data-act=agree]'); if (yes) yes.click(); return true;`); await t.until(`/Signed in/.test($('[data-id=who]').textContent)`, 'the panel to connect again'); await sleep(300); };
      await agree(tab);
      await tab.show('settings');
      const said = await tab.importJson('s-restore', file);
      const bare = (o) => Object.fromEntries(Object.entries(skip(o)).map(([k, v]) => [k, /:conv:/.test(k) ? { ...v, fingerprint: undefined } : v])); // part unchanged says why
      check('15. Import everything puts it all back, except the fingerprints of the last saves', same(bare(await rig.store()), bare(full)) && !same(skip(await rig.store()), skip(full)) && /Put back/.test(said), said);
      const refused = await tab.importJson('s-restore', { format: 'chat-export-everything', format_version: 1, items: [['surprise', 1]] });
      check('16. a file that is not one is refused, and stores nothing', /Could not import/.test(refused) && !('surprise' in await rig.store()), refused);

      await tab.show('watch');
      const list = await tab.importJson('w-import', { items: [{ channel: 'C0GENERAL', label: '#general', accounts: ['T0MOCK/U01SELF'] }, { channel: 'C0TIDEHQ', label: '#harbour-office', accounts: ['T0TIDE/U0TTOMAS'] }, { channel: 'C0RANDOM', label: '#random' }] });
      check('17. a list with someone else’s conversations leaves those out, and says so', /Left out 1/.test(list) && channels((await rig.store())[`${SAM}watch`]) === 'C0GENERAL,C0MOCK1,C0RANDOM', list);
      await tab.close();

      // ---- Forget all local data, while things are going on
      const step = stepper(check);
      const forget = async (t, answer = true) => {
        await t.show('settings');
        await t.run(`await hush(); window.__asked = ''; window.confirm = (q) => { window.__asked = q; return ${answer}; }; $('[data-act=s-wipe]').click(); await wait(700); return true;`);
        return t.run(`return { asked: window.__asked, said: said(), first: !!$('[data-act=agree]') };`);
      };
      const records = async () => Object.keys(await rig.store()).filter((k) => !/^calls:/.test(k)).sort();
      const nothingLeft = async () => !(await records()).length;
      const refusedNow = async (t, why) => {
        const had = await records(), r = await forget(t);
        return [why.test(r.said) && !r.asked && !r.first && had.length > 0 && same(await records(), had), { r, had, now: await records() }];
      };
      const list0 = { [`${SAM}watch`]: [W('C0GENERAL')], [`${SAM}history`]: [{ id: 'h9', at: '2026-11-01T00:00:00Z', channel: 'C0GENERAL', label: '#general', kind: 'conversation', status: 'complete', range: { mode: 'all' }, counts: { messages: 1 } }] };
      await afresh(rig, list0);
      tab = await rig.open('/client/T0MOCK/C0SUPPORT');
      let tab2;
      await step('18. while a save runs, nothing is forgotten, and the panel says why', async () => {
        await tab.save({ range: 'all', finish: false });
        const out = await refusedNow(tab, /A capture is running/);
        await tab.show('save');
        await tab.run(`$('[data-est=cancel]').click(); await wait(500); return true;`);
        return out;
      });
      await step('19. nor while a save runs in another Slack tab', async () => {
        tab2 = await rig.open('/client/T0MOCK/C0RANDOM');
        await tab2.save({ range: 'all', finish: false });
        const out = await refusedNow(tab, /another Slack tab/);
        await tab2.run(`$('[data-est=cancel]').click(); await wait(500); return true;`);
        await tab2.close();
        return out;
      });
      await step('20. nor while an update is collected and not saved yet', async () => {
        await rig.inWorker(`(() => { self.realDownload = chrome.downloads.download.bind(chrome.downloads);
          chrome.downloads.download = (o) => (o.filename.startsWith('chat-export/chatexport-batch') ? Promise.reject(new Error('download interrupted: FILE_NO_SPACE')) : self.realDownload(o)); return true; })()`);
        await tab.show('watch');
        await tab.run(`window.confirm = () => true; $('[data-act=update-all]').click(); return begun();`);
        const held = await tab.until(`(() => { const c = $('[data-est=continue]'); if (c) { c.click(); return null; } return !!$('[data-act=b-again]'); })()`, 'the update to be collected');
        const [ok, detail] = await refusedNow(tab, /collected but not saved/);
        await rig.inWorker('(() => { chrome.downloads.download = self.realDownload; return true; })()');
        await tab.show('watch');
        await tab.run(`window.confirm = () => true; const x = $('[data-act=b-discard]'); if (x) x.click(); await wait(500); return true;`);
        return [held && ok, { held, ...detail }];
      });

      // Forgetting for real. Before that: an old copy in the page's own storage, things on the screen, another open tab
      const pageCopy = (op) => tab.pageSays(`new Promise((res, rej) => { const r = indexedDB.open('chat-export', 1); r.onupgradeneeded = () => r.result.createObjectStore('kv');
        r.onerror = () => rej(r.error); r.onsuccess = () => { const db = r.result, t = db.transaction('kv', 'readwrite'), s = t.objectStore('kv'); const q = ${op}; t.oncomplete = () => { db.close(); res(q.result); }; t.onerror = () => rej(t.error); }; })`);
      await step('21. the question says what goes and what stays, and answering no forgets nothing', async () => {
        await pageCopy(`s.put(${JSON.stringify([W('C0RANDOM')])}, 'watch')`);
        await tab.show('save');
        await tab.run(`const l = $('[data-in=link]'); l.value = 'https://fernwood.slack.com/archives/C0GENERAL'; l.dispatchEvent(new Event('change', { bubbles: true })); await wait(400); return true;`);
        const had = await records(), r = await forget(tab, false);
        const says = [/history/, /watch list/, /unfinished/, /first question/, /Files you have saved stay/, /count of requests/, /another Slack tab/].filter((x) => !x.test(r.asked));
        return [!says.length && !r.first && had.length > 0 && same(await records(), had), { asked: r.asked, says: says.map(String), had }];
      });
      tab2 = await rig.open('/client/T0MOCK/C0RANDOM');
      await tab2.show('watch');
      const todays = async () => Object.entries(await rig.store()).find(([k]) => /^calls:/.test(k)) || [];
      let had = [], kept = [], r = {};
      await step('22. forgetting asks the first question again, and keeps only today’s count of requests', async () => {
        had = await todays();
        r = await forget(tab);
        await sleep(500);
        kept = await todays();
        return [r.first && had[1] > 0 && same(kept, had) && await nothingLeft(), { r, had, kept, left: await records() }];
      });
      await step('23. the old copy in the page’s own storage is cleared too', async () => {
        const keys = await pageCopy('s.getAllKeys()');
        return [Array.isArray(keys) && !keys.length, keys];
      });
      await step('24. another open tab asks the first question too, and shows nothing that was forgotten', async () => {
        const said = await tab2.run(`return { first: !!$('[data-act=agree]'), shown: [...root().querySelectorAll('[data-pane]')].map((p) => p.textContent).join(' ').replace(/\\s+/g, ' ') };`);
        return [said.first && !/#general/.test(said.shown) && await nothingLeft(), said];
      });
      await tab2.close();
      await step('25. after agreeing, nothing from before is on the screen', async () => {
        await agree(tab);
        const save = await tab.show('save');
        const link = await tab.run(`return $('[data-in=link]').value;`);
        const watch = await tab.show('watch'), hist = await tab.show('history');
        return [!/Cancelled|Unfinished capture/.test(save) && link === '' && !/#general/.test(watch) && !/#general/.test(hist), { link, save: save.slice(0, 200), watch: watch.slice(0, 200), hist: hist.slice(0, 200) }];
      });
      await step('26. and a reload of the tab does not bring the old copy back', async () => {
        await tab.close(); tab = await rig.open('/client/T0MOCK/C0RANDOM');
        const s = await rig.store();
        return [!('watch' in s) && !s[`${SAM}watch`], Object.keys(s)];
      });
      await step('27. a take-over of old data that is still under way writes nothing back', async () => {
        await tab.close(); await afresh(rig, { watch: [W('C0MOCK1')] });
        tab = await rig.open('/client/T0MOCK/C0RANDOM');
        await tab.show('watch');
        await tab.hold('/^history$/', `$('[data-act=legacy-mine]').click()`);
        const f = await forget(tab);
        await tab.release(); await sleep(700);
        return [f.first && await nothingLeft(), { f, left: await records() }];
      });
      await step('28. and a look-up that waits for Slack asks nothing more', async () => {
        await tab.close(); await afresh(rig);
        tab = await rig.open('/client/T0MOCK/C0RANDOM');
        await tab.show('save'); await sleep(500);
        await rig.mock('/mock/calls'); await rig.mock('/mock/ratelimit', {});
        await tab.run(`const l = $('[data-in=link]'); l.value = 'https://fernwood.slack.com/archives/C0MOCK2'; l.dispatchEvent(new Event('change', { bubbles: true })); return true;`);
        await sleep(300);
        const f = await forget(tab);
        await sleep(3500);
        const asked = (await rig.mock('/mock/calls')).filter((c) => c.method === 'conversations.info').length;
        return [f.first && asked === 1 && await nothingLeft(), { asked, left: await records() }];
      });
      await step('29. nor does a connection test still under way sign the panel in again, and the news is read out', async () => {
        await tab.close(); await afresh(rig);
        tab = await rig.open('/client/T0MOCK/C0RANDOM');
        await tab.run(`const real = window.fetch; window.__go = null; window.fetch = async (url, o) => { const r = await real(url, o); if (/auth\\.test/.test(url)) await new Promise((go) => { window.__go = go; }); return r; };
          $('[data-act=connect]').click(); return true;`);
        await tab.until('!!window.__go', 'the connection test to wait');
        const f = await forget(tab);
        await tab.run('window.__go(); await wait(700); return true;');
        const who = await tab.who(), read = await tab.run(`return $('.said').textContent;`);
        return [f.first && who === 'Not connected' && /was forgotten/.test(read) && await nothingLeft(), { who, read, left: await records() }];
      });

      // ---- and while another tab is writing the file of an update
      const watched = { ...list0, [`${SAM}watch`]: [W('C0GENERAL'), W('C0RANDOM')] };
      const batchDownloads = (then) => rig.inWorker(`(() => { self.realDownload = self.realDownload || chrome.downloads.download.bind(chrome.downloads); self.go = null;
        chrome.downloads.download = (o) => (o.filename.startsWith('chat-export/chatexport-batch') ? ${then} : self.realDownload(o)); return true; })()`);
      const waits = `new Promise((res, rej) => { self.go = () => self.realDownload(o).then(res, rej); })`;
      const realDownloads = () => rig.inWorker('(() => { chrome.downloads.download = self.realDownload || chrome.downloads.download; return true; })()');
      const writing = async () => { for (let k = 0; k < 500 && !await rig.inWorker('!!self.go'); k++) await sleep(50); };
      const locked = () => tab.pageSays(`localStorage.getItem('chatexport:lock')`);
      const updating = async (then, more = {}) => {
        await tab.close(); if (tab2) await tab2.close().catch(() => {});
        await afresh(rig, { ...watched, ...more });
        tab = await rig.open('/client/T0MOCK/C0SUPPORT'); tab2 = await rig.open('/client/T0MOCK/C0SUPPORT');
        await batchDownloads(then);
        await tab2.show('watch');
        await tab2.run(`window.confirm = () => true; $('[data-act=update-all]').click(); return begun();`);
      };
      const collected = (what) => tab2.until(`(() => { const c = $('[data-est=continue]'); if (c) { c.click(); return null; } return ${what}; })()`, 'the update to get to its file');
      const refusedWhileWriting = async () => {
        await writing();
        const [ok, detail] = await refusedNow(tab, /another Slack tab/);
        await rig.inWorker('(() => { self.go(); return true; })()');
        await tab2.until(`!window.__chatExport.isRunning() && !$('[data-act=b-again]')`, 'the file to be saved');
        await sleep(4500); // longer than one heartbeat, so that a timer left running shows
        const lock = await locked();
        return [ok && lock === null, { ...detail, lock }];
      };
      await step('30. nor while another Slack tab writes the file of an update, and afterwards nothing is held back', async () => {
        try {
          await updating(waits);
          await collected(`/Saving the file/.test(text())`);
          return await refusedWhileWriting();
        } finally { await realDownloads(); }
      });
      await step('31. nor while it writes that file again after a failure', async () => {
        try {
          await updating(`Promise.reject(new Error('download interrupted: FILE_NO_SPACE'))`);
          await collected(`!!$('[data-act=b-again]')`);
          await batchDownloads(waits);
          await tab2.run(`$('[data-act=b-again]').click(); return true;`);
          return await refusedWhileWriting();
        } finally { await realDownloads(); }
      });

      // ---- and what is written while the storage is being emptied
      const fresh = async (where = '/client/T0MOCK/C0RANDOM') => {
        await tab.close(); if (tab2) await tab2.close().catch(() => {});
        await afresh(rig);
        tab = await rig.open(where);
      };
      await step('32. a name that arrives while the storage is being emptied is not written', async () => {
        await fresh(); await tab.show('save'); await sleep(500);
        await tab.run(`const real = window.fetch; window.__go = null; window.fetch = async (url, o) => { const r = await real(url, o); if (/conversations\\.info/.test(url)) await new Promise((go) => { window.__go = go; }); return r; };
          const l = $('[data-in=link]'); l.value = 'https://fernwood.slack.com/archives/C0MOCK2'; l.dispatchEvent(new Event('change', { bubbles: true })); return true;`);
        await tab.until('!!window.__go', 'the name to be looked up');
        // What there is to remove is listed at once, and the answer to that comes later
        await tab.run(`const area = chrome.storage.local, get = area.get.bind(area); window.__free = null;
          area.get = (x) => { if (x !== null) return get(x); const now = get(x); return new Promise((res, rej) => { window.__free = () => { area.get = get; now.then(res, rej); }; }); }; return true;`);
        await tab.show('settings');
        await tab.run(`window.confirm = () => true; $('[data-act=s-wipe]').click(); return true;`);
        await tab.until('!!window.__free', 'the storage to be listed');
        await tab.run('window.__go(); await wait(700); window.__free(); await wait(700); return true;');
        return [await tab.run(`return !!$('[data-act=agree]');`) && await nothingLeft(), await records()];
      });
      await step('33. nor which account was last on a workspace, when that was still being written down', async () => {
        await fresh();
        try {
          await tab.signIn('bea');
          await tab.hold('/^owners$/', `$('[data-act=connect]').click()`);
          const f = await forget(tab);
          await tab.release(); await sleep(700);
          const who = await tab.who();
          return [f.first && who === 'Not connected' && await nothingLeft(), { f, who, left: await records() }];
        } finally { await tab.signIn('sam'); }
      });
      await step('34. the sign-in to Slack is forgotten too: after moving to another workspace, only that one’s is used', async () => {
        await fresh('/client/T0MOCK/C0RANDOM?teams=both'); await sleep(500);
        const f = await forget(tab);
        await tab.run(`history.pushState(null, '', '/client/T0TIDE/C0TIDEHQ'); await wait(300);
          const real = window.fetch; window.__tokens = []; window.fetch = (url, o) => { const t = o && o.body && o.body.get && o.body.get('token'); if (t) window.__tokens.push(t.slice(10, 14) + ' ' + url.split('/api/')[1]); return real(url, o); }; return true;`);
        await agree(tab); await sleep(2500);
        const sent = await tab.run('return window.__tokens;');
        return [f.first && sent.some((x) => x.startsWith('2222')) && !sent.some((x) => x.startsWith('0000')), sent];
      });
      await step('35. and a look-up that waits its turn between two calls asks Slack nothing more', async () => {
        await tab.close(); if (tab2) await tab2.close().catch(() => {});
        await afresh(rig, { settings: { delayMs: 3000, jitter: 0 } });
        tab = await rig.open('/client/T0MOCK/C0RANDOM'); await sleep(3500);
        await rig.mock('/mock/calls');
        await tab.run(`$('[data-act=find]').click(); return true;`); await tab.until(`!!$('[data-act=find-refresh]')`, 'the list');
        await tab.run(`const i = $('[data-in=find]'); i.value = 'dm'; i.dispatchEvent(new Event('input', { bubbles: true })); return true;`);
        const asked = []; for (let k = 0; k < 300 && !asked.some((c) => c.method === 'users.info'); k++) { asked.push(...await rig.mock('/mock/calls')); await sleep(50); }
        const f = await forget(tab);
        await sleep(7000);
        const after = (await rig.mock('/mock/calls')).map((c) => c.method);
        return [f.first && asked.filter((c) => c.method === 'users.info').length === 1 && !after.length, { asked: asked.map((c) => c.method), after }];
      });
      await step('36. a file saved again while what a cancel left is being saved does not leave the tab saying it is busy', async () => {
        try {
          // The second conversation is cancelled at its estimate, and the file with the first one fails
          await updating(`Promise.reject(new Error('download interrupted: FILE_NO_SPACE'))`, { settings: { delayMs: 5, jitter: 0, confirmMinutes: -1 } });
          await tab2.until(`(() => { const second = $$('[data-bitem]')[1].dataset.state === 'running', c = $(second ? '[data-est=cancel]' : '[data-est=continue]'); if (c) { c.click(); return null; } return !!$('[data-act=b-again]'); })()`, 'the file to fail');
          await rig.inWorker(`(() => { self.go = null; chrome.downloads.download = (o) => (o.filename.startsWith('chat-export/chatexport_') ? ${waits} : self.realDownload(o)); return true; })()`);
          await tab2.show('save');
          await tab2.run(`$('.body:not(.hidden) [data-act=save-collected]').click(); return true;`);
          await writing();
          await tab2.show('watch');
          await tab2.run(`$('.body:not(.hidden) [data-act=b-again]').click(); return true;`);
          await tab2.until(`!$('.body:not(.hidden) [data-act=b-again]')`, 'the file to be saved');
          await rig.inWorker('(() => { self.go(); return true; })()');
          await tab2.until('!window.__chatExport.isRunning()', 'what was collected to be saved');
          await sleep(4500);
          const lock = await locked();
          return [lock === null, lock];
        } finally { await realDownloads(); }
      });
    } finally { await rig.stop(); }
  },

  // ------------------------------------------------------------ which periods were saved
  async periods(check) {
    const rig = await startRig(PORT);
    try {
      const C = 'C0MOCK1';
      const truth = await rig.mock(`/mock/truth?channel=${C}`);
      const times = truth.messages.map(Number).sort((a, b) => a - b);
      const at = (x) => day(times[Math.floor(times.length * x)]);
      const cut = { a: at(0.25), b: at(0.5), c: at(0.75) };
      const conv = async () => (await rig.store())[`${SAM}conv:${C}`];
      const tab = await rig.open(`/client/T0MOCK/${C}`);

      await tab.save({ range: 'dates', from: cut.c, to: day(Date.now() / 1000) });
      let r = await conv();
      check('1. a recent range is one saved period, up to its newest message', r.saved.length === 1 && !gaps(r).length && Number(r.saved[0][1]) === times.at(-1), r);
      await tab.save({ range: 'dates', from: day(times[0]), to: cut.a });
      r = await conv();
      const text = await tab.show('save');
      check('2. an older range after it: two periods, and the Save tab names the gap', r.saved.length === 2 && gaps(r).length === 1 && /Not saved yet/.test(text), r);
      check('3. a chosen day is saved to its last moment', Number(r.saved[0][1]) === local(cut.a, 1) - 0.000001, r.saved[0]);

      await tab.run(`$('[data-act=watch-add]').click(); await wait(400); return true;`);
      let u = await tab.update([false]);
      r = await conv();
      check('4. an update asks once about the gap, and leaves it out when told to', u.asked.length === 1 && /never saved/.test(u.asked[0]) && r.leftOut.length === 1 && /left out/.test(await tab.show('watch')), u.asked);
      u = await tab.update([false]);
      check('5. it does not ask again', !u.asked.length, u.asked);
      const have = found(rig, C);
      check('6. nothing in the gap was fetched', truth.messages.some((ts) => Number(ts) > Number(r.saved[0][1]) && Number(ts) < Number(r.saved[1][0]) && !have.tops.has(ts)));

      await rig.mock('/mock/post', { channel: C, ts: `${Math.floor(times.at(-1)) + 5}.000100`, text: 'something new' });
      await tab.show('watch');
      await tab.run(`$('[data-wget=${C}]').click(); return begun();`);
      await tab.until(`!window.__chatExport.isRunning() && !$('[data-act=b-stop]') && !$('[data-wget=${C}]')`, 'the gap to be saved');
      r = await conv();
      const miss = lost(rig, C, await rig.mock(`/mock/truth?channel=${C}`), Number(r.saved[0][0]));
      check('7. Get them fills the gap: one period, and every message and reply since the first day is saved', r.saved.length === 1 && !gaps(r).length && !miss.length, { r, miss: miss.slice(0, 5) });
    } finally { await rig.stop(); }
  },

  // ------------------------------------------------------------ the message limit, on a first save and on the updates after it
  async limits(check) {
    const rig = await startRig(PORT);
    try {
      const D = 'C0RANDOM', all = await rig.mock(`/mock/truth?channel=${D}`);
      const tab = await rig.open(`/client/T0MOCK/${D}`);
      await rig.put({ settings: { delayMs: 5, jitter: 0, maxMessages: Math.max(3, Math.ceil(all.messages.length / 3)), pageSize: 2 } });
      await tab.pageSays('location.reload(), true'); await sleep(1500); await tab.panel();
      await tab.save({ range: 'all' });
      let r = (await rig.store())[`${SAM}conv:${D}`];
      check('1. a save that reaches the message limit records only what it reached', r && r.saved.length === 1 && Number(r.saved[0][0]) > Number(all.messages.map(Number).sort((a, b) => a - b)[0]) && gaps(r).length === 1 && gaps(r)[0][0] === '0', r);
      await tab.run(`$('[data-act=watch-add]').click(); await wait(400); return true;`);
      let rounds = 0, asked = 0;
      while (rounds++ < 8) { const u = await tab.update(); asked += u.asked.length; r = (await rig.store())[`${SAM}conv:${D}`]; if (!gaps(r).length) break; }
      const miss = lost(rig, D, all, 0);
      check('2. updates finish the job without asking, and nothing is missing', !gaps(r).length && r.saved[0][0] === '0' && !asked && !miss.length, { rounds, asked, r, miss: miss.slice(0, 5) });
      await tab.close();

      // The daily limit counts every request to Slack, and stops a save that has got as far as its attachments
      const G = 'C0MOCK2', today = async () => Object.entries(await rig.store()).filter(([k]) => k.startsWith('calls:')).reduce((a, [, n]) => a + n, 0);
      await rig.put({ settings: { delayMs: 5, jitter: 0 } });
      const t2 = await rig.open(`/client/T0MOCK/${G}`);
      await t2.run(`window.__sent = 0; const real = window.fetch; window.fetch = (...a) => { window.__sent++; return real(...a); }; return true;`);
      const before = await today(); await t2.save({ range: 'all', attachments: 'all' });
      const used = await today() - before, sent = await t2.run('return window.__sent;'), all1 = rig.captures().at(-1);
      const files = all1.files.filter((f) => f.status === 'downloaded').length;
      check('3. every request to Slack is counted, attachments too', used === sent && files > 5 && used > files, { used, sent, files });
      await t2.close();
      await rig.put({ settings: { delayMs: 5, jitter: 0, maxCallsDay: await today() + used - 3 } });
      const t3 = await rig.open(`/client/T0MOCK/${G}`); // one request to sign in, so four are missing
      const said = await t3.save({ range: 'all', attachments: 'all' }), part = rig.captures().at(-1);
      const got = part.files.filter((f) => f.status === 'downloaded').length;
      check('4. the daily limit stops at the attachments, and the save says what is missing', /per day limit/.test(said) && part.capture.status === 'partial' && got > 0 && got < files, { said, got, files });
      await rig.put({ settings: { delayMs: 5, jitter: 0 } });
      await t3.close(); const t4 = await rig.open(`/client/T0MOCK/${G}`);
      await t4.run(`$('.body:not(.hidden) [data-act=resume]').click(); return begun();`); await t4.settle();
      const last = rig.captures().at(-1);
      check('5. Resume gets the rest', last.capture.status === 'complete' && last.files.filter((f) => f.status === 'downloaded').length === files, { got: last.files.map((f) => f.status) });
      await t4.close();

      // One save and one file have a size limit of their own, and a zip that would not hold together is not written
      const step = stepper(check), sizes = (x = {}) => [x.maxFileMB, x.maxRunMB];
      let t5;
      await step('6. a size above 1,000 MB typed in Settings is stored as 1,000, and the fields say so', async () => {
        await afresh(rig); t5 = await rig.open(`/client/T0MOCK/${G}`);
        await t5.show('settings');
        const typed = async (file, run) => {
          await t5.run(`await hush(); $('[data-set=maxFileMB]').value = '${file}'; $('[data-set=maxRunMB]').value = '${run}'; $('[data-act=s-save]').click(); await wait(600); return true;`);
          return { stored: sizes((await rig.store()).settings), shown: await t5.run(`return ['maxFileMB', 'maxRunMB'].map((k) => Number($('[data-set=' + k + ']').value));`),
            hint: await t5.run(`return ['maxFileMB', 'maxRunMB'].map((k) => $('[data-set=' + k + ']').closest('label').title);`) };
        };
        const under = await typed(30, 999), over = await typed(5000, 100000);
        return [same(under.stored, [30, 999]) && same(over.stored, [1000, 1000]) && same(over.shown, [1000, 1000]) && over.hint.every((h) => /1,000/.test(h)), { under, over }];
      });
      await step('7. and so is one that was stored by an earlier version', async () => {
        await t5.close(); await afresh(rig, { settings: { delayMs: 5, jitter: 0, maxFileMB: 4000, maxRunMB: 100000 } });
        t5 = await rig.open(`/client/T0MOCK/${G}`);
        await t5.save({ range: 'all' });
        const o = rig.captures().at(-1).capture.limits;
        return [o.max_file_mb === 1000 && o.max_run_mb === 1000, o];
      });
      await step('8. and one from an imported file', async () => {
        await t5.show('settings');
        const said = await t5.importJson('s-restore', { format: 'chat-export-everything', format_version: 1, exported_at: new Date().toISOString(), items: [['settings', { delayMs: 5, jitter: 0, maxFileMB: 'lots', maxRunMB: 100000 }]] });
        const stored = sizes((await rig.store()).settings);
        return [/Put back 1/.test(said) && same(stored, [25, 1000]), { said, stored }];
      });
      await step('9. a zip that would not fit the format is refused: nothing is written, and nothing counts as saved', async () => {
        await t5.close(); await afresh(rig);
        t5 = await rig.open(`/client/T0MOCK/${G}`);
        const had = rig.files().length;
        // Every attachment then says it holds 5 GB. A real one that size is not something a test can make
        await t5.run(`const Real = window.__bytes = Uint8Array; window.Uint8Array = function (...a) {
          if (!(a[0] instanceof ArrayBuffer)) return new Real(...a);
          let asked = 0; return Object.defineProperty(new Real(0), 'length', { get: () => (asked++ ? 5e9 : 0) }); }; return true;`);
        const said = await t5.save({ range: 'all', attachments: 'all' });
        await t5.run('window.Uint8Array = window.__bytes; return true;');
        const store = await rig.store(), hist = store[`${SAM}history`] || [];
        return [/too much for one zip/.test(said) && rig.files().length === had && !store[`${SAM}conv:${G}`] && !!store[`${SAM}checkpoint`] && hist.every((h) => h.status === 'failed'), { said, wrote: rig.files().slice(had), hist: hist.map((h) => h.status) }];
      });
      await step('10. the unfinished save is kept, and gets every attachment afterwards', async () => {
        await t5.close(); t5 = await rig.open(`/client/T0MOCK/${G}`);
        await t5.run(`$('.body:not(.hidden) [data-act=resume]').click(); return begun();`); await t5.settle();
        const got = rig.captures().at(-1);
        return [got.capture.status === 'complete' && got.files.filter((x) => x.status === 'downloaded').length === files, got.files.map((x) => x.status)];
      });
      await step('11. an update saves what it holds after any save that takes it past the batch limit', async () => {
        await t5.close(); await afresh(rig);
        const C = 'C0MOCK1', times = (await rig.mock(`/mock/truth?channel=${C}`)).messages.map(Number).sort((a, b) => a - b), at = (x) => day(times[Math.floor(times.length * x)]);
        t5 = await rig.open(`/client/T0MOCK/${C}`);
        await t5.save({ range: 'dates', from: at(0.75), to: day(Date.now() / 1000) });
        await t5.save({ range: 'dates', from: day(times[0]), to: at(0.25) });
        await t5.run(`$('[data-act=watch-add]').click(); await wait(400); return true;`);
        const batches = () => rig.files().filter((x) => x.startsWith('chatexport-batch_')).length, had = batches();
        // One conversation, saved in two goes: what is new, then the gap. Each file held says it is 600 MB
        await t5.run(`window.__size = Object.getOwnPropertyDescriptor(Blob.prototype, 'size'); Object.defineProperty(Blob.prototype, 'size', { configurable: true, get: () => 6e8 }); return true;`);
        const u = await t5.update([true]);
        await t5.run(`Object.defineProperty(Blob.prototype, 'size', window.__size); return true;`);
        const r = (await rig.store())[`${SAM}conv:${C}`];
        return [batches() - had === 2 && !gaps(r).length && u.rows.join() === `${C}:saved`, { files: batches() - had, rows: u.rows, r }];
      });

      // A save that the message limit stopped offers the rest of it on its result
      const C1 = 'C0MOCK1';
      const offer = () => t5.run(`const b = $('.body:not(.hidden) [data-act=flash-act]'); return b ? b.textContent : '';`);
      const press = async () => { await t5.run(`window.confirm = () => true; $('.body:not(.hidden) [data-act=flash-act]').click(); return begun();`); return t5.settle(); };
      const form = (link, threads, attachments) => t5.run(`const set = (q, v, k = 'value') => { const el = $(q); el[k] = v; el.dispatchEvent(new Event('change', { bubbles: true })); };
        set('[data-in=link]', ${JSON.stringify(link)}); await wait(400); set('[data-in=threads]', ${threads}, 'checked'); set('[data-in=attachments]', '${attachments}'); return true;`);
      const short = async () => {
        if (t5) await t5.close();
        const n = (await rig.mock(`/mock/truth?channel=${C1}`)).messages.length;
        await afresh(rig, { settings: { delayMs: 5, jitter: 0, maxMessages: Math.ceil(n / 3), pageSize: 2 } });
        t5 = await rig.open(`/client/T0MOCK/${C1}`);
        await t5.save({ range: 'all', threads: false, attachments: 'images' });
      };
      await step('12. Get the rest saves what the limit left, again until nothing is left, as the first save chose, with another conversation open', async () => {
        const had = rig.captures().length;
        await short();
        const first = await offer();
        await form('https://fernwood-labs.slack.com/archives/C0MOCK2', true, 'none');
        let presses = 0;
        while (presses < 8 && await offer() === 'Get the rest') { await press(); presses++; }
        const mine = rig.captures().slice(had), r = (await rig.store())[`${SAM}conv:${C1}`], left = await offer();
        const tops = new Set(mine.flatMap((c) => c.messages.map((m) => m.ts))), miss = (await rig.mock(`/mock/truth?channel=${C1}`)).messages.filter((ts) => !tops.has(ts));
        return [first === 'Get the rest' && presses > 1 && !left && !miss.length && r && !gaps(r).length && r.saved[0][0] === '0'
          && mine.every((c) => c.capture.target.channel === C1 && !c.capture.options.threads && c.capture.options.attachments === 'images'),
        { first, presses, left, miss: miss.slice(0, 5), r, mine: mine.map((c) => [c.capture.target.channel, c.capture.options]) }];
      });
      await step('13. pressed after the tab signed in as someone else, it saves nothing', async () => {
        await short();
        const had = rig.captures().length, first = await offer();
        await sleep(1500);
        await t5.signIn('bea');
        await t5.run(`window.confirm = () => true; $('.body:not(.hidden) [data-act=flash-act]').click(); await wait(1500); return true;`);
        const theirs = Object.keys(await rig.store()).filter((k) => k.startsWith(BEA) && /conv:|history|checkpoint/.test(k));
        const said = await t5.run('return said();'), left = await offer();
        return [first === 'Get the rest' && rig.captures().length === had && !theirs.length && /another workspace or account/.test(said) && !left, { first, theirs, said, left }];
      });
      await step('14. and after a change of account it is not on the screen', async () => {
        await t5.signIn('sam'); await short();
        const first = await offer();
        await t5.becomes('bea');
        const left = await offer();
        await t5.signIn('sam');
        return [first === 'Get the rest' && !left, { first, left }];
      });
      await step('15. the rest is that of the save it stands on, not a period missing after it', async () => {
        await t5.close(); await afresh(rig);
        const times = (await rig.mock(`/mock/truth?channel=${C1}`)).messages.map(Number).sort((a, b) => a - b), at = (x) => day(times[Math.floor(times.length * x)]);
        await rig.put({ settings: { delayMs: 5, jitter: 0, maxMessages: 3, pageSize: 2 } });
        t5 = await rig.open(`/client/T0MOCK/${C1}`);
        await t5.save({ range: 'dates', from: at(0.6), to: day(Date.now() / 1000) });
        await t5.save({ range: 'dates', from: day(times[0]), to: at(0.3) });
        const had = rig.captures().length, stopped = rig.captures().at(-1), upTo = Math.min(...stopped.messages.map((m) => Number(m.ts)));
        const first = await offer();
        if (first) await press();
        const rest = rig.captures().slice(had).map((c) => Number(c.capture.range.latest));
        return [stopped.capture.status === 'partial' && first === 'Get the rest' && rest.length === 1 && rest[0] <= upTo, { first, upTo, rest }];
      });
      await step('16. threads left out at the estimate stay left out of the rest', async () => {
        await t5.close(); await afresh(rig, { settings: { delayMs: 5, jitter: 0, maxMessages: 6, pageSize: 2 } });
        t5 = await rig.open(`/client/T0MOCK/${C1}`);
        const had = rig.captures().length;
        await t5.save({ range: 'all', answer: 'skip_threads' });
        const first = await offer();
        if (first) await press();
        const mine = rig.captures().slice(had).map((c) => c.capture.options.threads);
        return [first === 'Get the rest' && same(mine, [false, false]), { first, mine }];
      });
      await step('17. a conversation whose file fails to save halfway through is shown as not finished once the file is saved', async () => {
        await t5.close(); await afresh(rig);
        const times = (await rig.mock(`/mock/truth?channel=${C1}`)).messages.map(Number).sort((a, b) => a - b), at = (x) => day(times[Math.floor(times.length * x)]);
        t5 = await rig.open(`/client/T0MOCK/${C1}`);
        await t5.save({ range: 'dates', from: at(0.75), to: day(Date.now() / 1000) });
        await t5.save({ range: 'dates', from: day(times[0]), to: at(0.25) });
        await t5.run(`$('[data-act=watch-add]').click(); await wait(400); return true;`);
        await rig.inWorker(`(() => { self.realDownload = chrome.downloads.download.bind(chrome.downloads);
          chrome.downloads.download = (o) => (o.filename.startsWith('chat-export/chatexport-batch') ? Promise.reject(new Error('download interrupted: FILE_NO_SPACE')) : self.realDownload(o)); return true; })()`);
        try {
          await t5.run(`window.__size = Object.getOwnPropertyDescriptor(Blob.prototype, 'size'); Object.defineProperty(Blob.prototype, 'size', { configurable: true, get: () => 6e8 }); return true;`);
          await t5.show('watch');
          await t5.run(`window.confirm = () => true; $('[data-act=update-all]').click(); return begun();`);
          await t5.until(`(() => { const c = $('[data-est=continue]'); if (c) { c.click(); return null; } return !!$('[data-act=b-again]'); })()`, 'the update to be collected');
        } finally {
          await t5.run(`if (window.__size) Object.defineProperty(Blob.prototype, 'size', window.__size); return true;`);
          await rig.inWorker('(() => { chrome.downloads.download = self.realDownload; return true; })()');
        }
        await t5.run(`$('[data-act=b-again]').click(); await wait(300); return true;`);
        await t5.until(`!$('[data-act=b-again]')`, 'the file to be saved');
        const row = await t5.run(`const n = $('[data-bitem]'); return { state: n.dataset.state, text: n.textContent.replace(/\\s+/g, ' ') };`);
        const r = (await rig.store())[`${SAM}conv:${C1}`];
        return [row.state === 'partial' && /missing periods/.test(row.text) && gaps(r).length > 0, { row, gaps: gaps(r) }];
      });
    } finally { await rig.stop(); }
  },

  // ------------------------------------------------------------ files just inside a gap, single threads, and Find
  async edges(check) {
    const rig = await startRig(PORT);
    try {
      const E = 'C0MOCK2', real = await rig.mock(`/mock/truth?channel=${E}`), ts2 = real.messages.map(Number).sort((a, b) => a - b);
      const mid = day(ts2[Math.floor(ts2.length / 2)]);
      const late = local(mid, 1) + 60; // two minutes into the day after
      await rig.mock('/mock/post', { channel: E, ts: `${late}.000100`, text: 'a file just before the later period', file: 'what the file holds' });
      let tab = await rig.open(`/client/T0MOCK/${E}`);
      await tab.save({ range: 'dates', from: day(ts2[0]), to: mid, attachments: 'all' });
      await tab.save({ range: 'dates', from: day(local(mid, 2) + 10), to: day(Date.now() / 1000), attachments: 'all' });
      const r = (await rig.store())[`${SAM}conv:${E}`];
      const had = rig.captures().length;
      await tab.save({ range: 'since_last', attachments: 'all' });
      const c = rig.captures().slice(had)[0];
      check('1. an update never reads back into a gap', c.capture.range.mode === 'since_last' && Number(c.capture.range.oldest) >= Number(r.saved[1][0]), c.capture.range);
      await tab.run(`await hush(); $('[data-gap="0"]').click(); return begun();`); await tab.settle();
      const last = rig.captures().at(-1);
      check('2. Save this on the Save tab saves the gap, with its file', !gaps((await rig.store())[`${SAM}conv:${E}`]).length && last.files.some((f) => /^f0post/.test(f.name) && f.status === 'downloaded'), last.files.map((f) => [f.name, f.status]));

      // One thread is not a conversation
      const F = 'C0SUPPORT', parent = Object.keys((await rig.mock(`/mock/truth?channel=${F}`)).replies)[0];
      await tab.close(); tab = await rig.open(`/client/T0MOCK/${F}/thread/${F}-${parent}`);
      await tab.run(`const r = $('input[name=scope][value=thread]'); r.checked = true; r.dispatchEvent(new Event('change', { bubbles: true })); await wait(300); $('[data-act=start]').click(); return true;`);
      await tab.settle();
      check('3. saving one thread sets no starting point', !((await rig.store())[`${SAM}conv:${F}`] || {}).lastLatestTs && rig.captures().at(-1).capture.saved === null);

      // Find, when Slack cannot name somebody, or gives the same page of the list again and again
      const asked = async (method, key) => { const n = {}; for (const c of await rig.mock('/mock/calls')) if (c.method === method) n[c[key] || ''] = (n[c[key] || ''] || 0) + 1; return n; };
      const type = (...words) => tab.run(`const q = $('[data-in=find]'); for (const w of ${JSON.stringify(words)}) { q.value = w; q.dispatchEvent(new Event('input', { bubbles: true })); } return true;`);
      const shown = () => tab.run(`return $$('[data-pick]').map((b) => b.textContent.replace(/\\s+/g, ' ').trim());`);
      const results = () => tab.run(`return $('[data-id=finder-results]').textContent.replace(/\\s+/g, ' ');`);
      const reload = async () => { await tab.run(`$('[data-act=find-refresh]').click(); return true;`); await sleep(1500); };
      await tab.close(); tab = await rig.open('/client/T0MOCK/C0RANDOM');
      await rig.mock('/mock/fault', { method: 'users.info', match: {}, kind: 'error', code: 'user_not_found', times: -1 });
      await tab.run(`$('[data-act=find]').click(); return true;`); await tab.until(`!!$('[data-act=find-refresh]')`, 'the list');
      await asked(); await type('dm', 'dm w', 'dm wi', 'dm with'); await sleep(2000);
      const first = await asked('users.info', 'user'), ids = Object.keys(first), dms = (await shown()).filter((x) => /^DM with U/.test(x)).length;
      check('4. Find asks once for a person Slack cannot name, however often the results are drawn', ids.length > 1 && dms === ids.length && Object.values(first).every((n) => n === 1), { first, dms });
      await reload(); const again = await asked('users.info', 'user');
      check('5. after Reload it asks once more', same(again, first), { first, again });
      await rig.mock('/mock/fault', {}); await reload();
      check('6. and then it shows the names', (await shown()).length > 1 && !(await shown()).some((x) => /^DM with U/.test(x)), await shown());

      await rig.mock('/mock/fault', { method: 'users.conversations', match: {}, kind: 'same_cursor', times: -1 });
      await asked(); await reload();
      const pages = Object.values(await asked('users.conversations', 'cursor')).reduce((a, b) => a + b, 0), cut = await results(), list = await shown();
      check('7. a list whose next page is the same page again ends there, and Find says that it may be incomplete', pages === 2 && /may be incomplete/.test(cut) && list.length > 1 && new Set(list).size === list.length, { pages, cut: cut.slice(0, 300) });
      await rig.mock('/mock/fault', {}); await reload();
      check('8. a list that was read to its end says nothing of the kind', !/may be incomplete/.test(await results()) && same(await shown(), list), await results());

      // A name Slack is slow to give: the look-up that waits for it must not hold up the next list, or the next person
      const slow = async (then) => {
        await tab.close(); await afresh(rig); tab = await rig.open('/client/T0MOCK/C0RANDOM'); // no names known yet
        await rig.mock('/mock/fault', { method: 'users.info', match: {}, kind: 'error', code: 'ratelimited', times: 1 });
        await tab.run(`$('[data-act=find]').click(); return true;`); await tab.until(`!!$('[data-act=find-refresh]')`, 'the list');
        await asked(); await type('dm'); await sleep(1000);
        const held = Object.keys(await asked('users.info', 'user'));
        await then();
        const named = await tab.until(`$$('[data-pick]').length > 1 && !$$('[data-pick]').some((b) => /DM with [UW][A-Z0-9]+ /.test(b.textContent))`, 'the names', 5000).catch(() => false);
        return [held.length === 1 && !!named, { held, asked: await asked('users.info', 'user'), shown: await shown() }];
      };
      check('9. after Reload names are looked up, also while an earlier look-up still waits for Slack', ...await slow(() => tab.run(`$('[data-act=find-refresh]').click(); return true;`)));
      check('10. and so they are for somebody else who signs in meanwhile', ...await slow(async () => {
        await tab.becomes('bea');
        await tab.run(`$('[data-act=find]').click(); await wait(300); if (!/Close/.test($('[data-act=find]').textContent)) $('[data-act=find]').click(); return true;`);
        await tab.until(`!!$('[data-act=find-refresh]')`, 'her list'); await type('dm');
      }));

      // Reload when the day's requests are used up, and Find opened again once there are some
      await tab.close(); await afresh(rig); tab = await rig.open('/client/T0MOCK/C0RANDOM');
      const toggle = () => tab.run(`$('[data-act=find]').click(); return true;`);
      await toggle(); await tab.until(`!!$('[data-act=find-refresh]')`, 'the list');
      const [today, used] = Object.entries(await rig.store()).find(([k]) => k.startsWith('calls:'));
      await rig.put({ [today]: 2000 }); await reload();
      const refused = await results();
      await rig.put({ [today]: used }); await toggle(); await sleep(300); await asked(); await toggle(); await sleep(1500);
      const reads = Object.values(await asked('users.conversations', 'cursor')).reduce((a, b) => a + b, 0), after = await results();
      check('11. after a Reload that failed, Find reads the list again when it is opened again', /per day limit/.test(refused) && reads === 1 && !/Could not load/.test(after) && !!await tab.run(`return !!$('[data-act=find-refresh]');`), { refused, reads, after: after.slice(0, 300) });

      // A link in the box that is not one to Slack: nothing else is saved in its place
      await tab.close(); await afresh(rig); tab = await rig.open('/client/T0MOCK/C0RANDOM');
      const link = async (value) => { await tab.run(`const l = $('[data-in=link]'); l.value = ${JSON.stringify(value)}; l.dispatchEvent(new Event('change', { bubbles: true })); await wait(400); return true;`); return chosen(); };
      const chosen = () => tab.run(`const t = $('.body:not(.hidden) .target'); return { to: t ? t.nextElementSibling.textContent.trim() : '', off: $('[data-act=start]').disabled, said: /not a link to a Slack message or conversation/.test(text()) };`);
      const M = '/archives/C0MOCK1/p1700000000000100', refusedLinks = {};
      for (const v of ['not a link', `https://example.com${M}`, `https://fernwood-labs.slack.com.example.com${M}`, 'https://fernwood-labs.slack.com/files/U01SELF/F0AAAAAAA',
        // Half a link to a thread is not a link to the whole conversation
        ...['', '/C0MOCK1-broken', '/C0MOCK1-1700000000'].map((x) => `https://app.slack.com/client/T0MOCK/C0MOCK1/thread${x}`)]) refusedLinks[v] = await link(v);
      check('12. a link that is not one to a Slack message or conversation is said to be wrong, and nothing can be started', Object.values(refusedLinks).every((x) => !x.to && x.off && x.said), refusedLinks);
      const taken = {};
      for (const v of [rig.origin + M, `https://fernwood-labs.slack.com${M}`, `https://fernwood.enterprise.slack.com${M}`, 'https://fernwood-labs.slack.com/archives/C0MOCK1',
        'https://app.slack.com/client/T0MOCK/C0MOCK1/thread/C0MOCK1-1700000000.000100']) taken[v] = await link(v);
      check('13. links to a message or a conversation at a Slack address are taken', Object.values(taken).every((x) => x.to.startsWith('C0MOCK1') && !x.off && !x.said), taken);
      await link('not a link'); await tab.run(`$('[data-act=clear-link]').click(); await wait(400); return true;`);
      const cleared = await chosen(), emptied = (await link('not a link'), await link(''));
      check('14. Clear, or an emptied box, goes back to the open conversation', [cleared, emptied].every((x) => x.to === 'C0RANDOM' && !x.off && !x.said), { cleared, emptied });
      await link('not a link'); await tab.run(`$('[data-act=find]').click(); return true;`); await tab.until(`!!$('[data-act=find-refresh]')`, 'the list');
      await type('general'); await tab.run(`$('[data-pick=C0GENERAL]').click(); await wait(400); return true;`);
      const picked = await chosen();
      check('15. and choosing with Find replaces the link', picked.to === 'C0GENERAL' && !picked.off && !picked.said && await tab.run(`return $('[data-in=link]').value === '';`), picked);

      // The attachments zip and the capture of one save carry the same name for the conversation
      const R = 'C0MOCK2';
      const named = async () => {
        await tab.save({ range: 'all', attachments: 'all' });
        const id = rig.captures().at(-1).capture.id.slice(0, 8), mine = rig.files().filter((f) => f.includes(id));
        const slugOf = (re) => mine.map((f) => (f.match(re) || [])[1]).filter(Boolean).join();
        return { zip: slugOf(/^chatexport-files_(.*)_C0MOCK2_/), capture: slugOf(/^chatexport_(.*)_C0MOCK2_.*\.json$/) };
      };
      // Slack does not answer the first look-up, so no name is known when this first save begins
      await tab.close(); await afresh(rig); await rig.mock('/mock/fault', { method: 'conversations.info', match: { channel: R }, kind: 'error', code: 'fatal_error' });
      tab = await rig.open(`/client/T0MOCK/${R}`); await sleep(800);
      const before = await named();
      check('16. the first save of a conversation names its zip as it names the capture, also before its name was known', before.zip === 'design-crit' && before.capture === 'design-crit', before);
      await rig.mock('/mock/rename', { channel: R, name: 'design-review' });
      const renamed = await named();
      check('17. after a rename, the zip and the capture both take the new name', renamed.zip === 'design-review' && renamed.capture === 'design-review', renamed);

      // Find still lists the old name, and somebody chooses from it while the attachments are downloading
      await tab.close(); await afresh(rig, { settings: { delayMs: 300, jitter: 0 } }); tab = await rig.open(`/client/T0MOCK/${R}`);
      await tab.run(`$('[data-act=find]').click(); return true;`); await tab.until(`!!$('[data-act=find-refresh]')`, 'the list');
      await rig.mock('/mock/rename', { channel: R, name: 'crit-notes' });
      await tab.save({ range: 'all', attachments: 'all', finish: false });
      await tab.run(`$('[data-est=continue]').click(); return true;`);
      await tab.until(`/Attachments/.test(($('[data-progress]') || {}).textContent || '')`, 'the attachments');
      await type('design'); await tab.run(`$('[data-pick=${R}]').click(); return window.__chatExport.isRunning();`);
      await tab.settle();
      const id = rig.captures().at(-1).capture.id.slice(0, 8), both = rig.files().filter((f) => f.includes(id));
      check('18. and a name from an older list, put in place during the save, does not split them', both.length === 2 && both.every((f) => f.includes('_crit-notes_')), both);
      await rig.mock('/mock/rename', { channel: R, name: 'design-crit' });
    } finally { await rig.stop(); }
  },

  // ------------------------------------------------------------ threads without their replies, paging, and attachments that failed
  async threads(check) {
    const rig = await startRig(PORT);
    try {
      const C = 'C0MOCK1', truth = await rig.mock(`/mock/truth?channel=${C}`);
      const parents = Object.keys(truth.replies).filter((p) => truth.replies[p].length && truth.messages.includes(p)).sort();
      const [bad, never] = [parents.at(-1), parents[0]]; // the newest and the oldest thread
      const missing = async () => (await rig.store())[`${SAM}missing:${C}`] || {};
      const tab = await rig.open(`/client/T0MOCK/${C}`);
      await rig.mock('/mock/fault', { method: 'conversations.replies', match: { ts: bad }, kind: 'error', code: 'internal_error', times: 1 });
      await rig.mock('/mock/fault', { method: 'conversations.replies', match: { ts: never }, kind: 'error', code: 'thread_not_found', times: -1 });
      const said = await tab.save({ range: 'all' });
      let m = await missing(), c = rig.captures().at(-1).capture;
      check('1. threads that fail are listed with the reason, in the file too, and the panel says so', same(Object.keys(m).sort(), [never, bad].sort()) && /^failed/.test(m[bad].why) && same(Object.keys(c.threads_missing).sort(), [never, bad].sort()) && /2 threads could not be fetched/.test(said), { m, said });
      await tab.run(`$('[data-act=watch-add]').click(); await wait(400); return true;`);
      await tab.update();
      m = await missing();
      check('2. the next update gets the one that works again', !m[bad] && m[never] && m[never].tries === 2 && truth.replies[bad].every((ts) => found(rig, C).replies.has(ts)), m);
      await tab.update(); await rig.mock('/mock/calls'); await tab.update();
      const calls = (await rig.mock('/mock/calls')).filter((x) => x.method === 'conversations.replies' && x.ts === never);
      m = await missing();
      check('3. one that keeps failing is tried three times, then stays listed', m[never].tries === 3 && !calls.length && /Without their replies: 1 thread/.test(await tab.show('watch')), { m, calls });
      await tab.close();

      // Left out on purpose
      const D = 'C0MOCK2', real = await rig.mock(`/mock/truth?channel=${D}`);
      const tab2 = await rig.open(`/client/T0MOCK/${D}`);
      await tab2.save({ range: 'all', threads: false });
      const list = async () => Object.values((await rig.store())[`${SAM}missing:${D}`] || {});
      const n = (await list()).length;
      check('4. threads left out are listed as left out', n > 0 && (await list()).every((x) => x.why === 'left out'), await list());
      await tab2.run(`$('[data-act=watch-add]').click(); await wait(400); return true;`);
      await tab2.update();
      check('5. an update does not fetch them by itself', (await list()).length === n && ![...found(rig, D).replies].length, (await list()).length);
      await tab2.show('watch'); await tab2.run(`$('[data-wget=${D}]').click(); return begun();`);
      await tab2.until(`!window.__chatExport.isRunning() && !$('[data-act=b-stop]') && !$('[data-wget=${D}]')`, 'the threads to be saved');
      check('6. Get them fetches every one', !(await list()).length && !lost(rig, D, real, 0).length, lost(rig, D, real, 0).slice(0, 5));
      await tab2.close();

      // Only the chosen dates
      const E = 'C0SUPPORT', ts3 = (await rig.mock(`/mock/truth?channel=${E}`)).messages.map(Number).sort((a, b) => a - b);
      let tab3 = await rig.open(`/client/T0MOCK/${E}`);
      await tab3.save({ range: 'all' }); await rig.mock('/mock/calls');
      await tab3.save({ range: 'dates', from: day(ts3.at(-1)), to: day(Date.now() / 1000) });
      const outside = (await rig.mock('/mock/calls')).filter((x) => x.method === 'conversations.replies' && Number(x.ts) < local(day(ts3.at(-1)), 0));
      check('7. a date range does not check threads outside its dates', !outside.length, outside);

      // Slack says there is more, and not where
      const F = 'C0RANDOM', all = await rig.mock(`/mock/truth?channel=${F}`);
      await tab3.close(); await rig.put({ settings: { delayMs: 5, jitter: 0, pageSize: 3 } });
      tab3 = await rig.open(`/client/T0MOCK/${F}`);
      for (const [i, fault] of ['no_cursor', 'same_cursor'].entries()) {
        await rig.inWorker(`chrome.storage.local.remove('kv:${SAM}conv:${F}').then(() => true)`);
        await rig.mock('/mock/fault', { method: 'conversations.history', match: {}, kind: fault, times: -1 });
        await tab3.save({ range: 'all' });
        await rig.mock('/mock/fault', {});
        const r = (await rig.store())[`${SAM}conv:${F}`], cap = rig.captures().at(-1).capture;
        check(`8${'ab'[i]}. ${fault.replace('_', ' ')}: the save says it is partial, and the rest is a gap`, cap.status === 'partial' && /not where they continue/.test(cap.partial_reason) && r && gaps(r).length === 1, { s: cap.status, why: cap.partial_reason, r });
      }
      await tab3.run(`$('[data-act=watch-add]').click(); await wait(400); return true;`);
      await tab3.update();
      check('9. the next update gets the rest', !gaps((await rig.store())[`${SAM}conv:${F}`]).length && !lost(rig, F, all, 0).length, lost(rig, F, all, 0).slice(0, 5));
      await tab3.close();

      // Attachments that failed. Their messages are older than the days an update reads again
      const step = stepper(check), A = 'C0ENGBE', archive = path.join(rig.profile, 'archive'), now = Math.floor(Date.now() / 1000);
      const post = (body) => rig.mock('/mock/post', { channel: A, ...body });
      const lacking = async () => (await rig.store())[`${SAM}files-missing:${A}`] || {};
      const refuse = (id, more = {}) => rig.mock('/mock/fault', { method: 'files', match: { id }, kind: 'error', times: -1, ...more });
      const heal = () => rig.mock('/mock/fault', {});
      const requests = async (id) => (await rig.mock('/mock/calls')).filter((x) => x.method === 'files' && x.id === id).length; // since the last time
      const status = (c, id) => (c.files.find((f) => f.file_id === id) || {}).status;
      const today = async () => Object.entries(await rig.store()).find(([k]) => k.startsWith('calls:'));
      let tab4, at = now - 40 * 86400;
      const open = async (settings = {}, c = A) => { if (tab4) await tab4.close(); await rig.put({ settings: { delayMs: 5, jitter: 0, ...settings } }); tab4 = await rig.open(`/client/T0MOCK/${c}`); };
      const card = async () => { await tab4.show('watch'); return tab4.run(`const l = $('[data-nofiles=${A}]'); return { text: l ? l.textContent.replace(/\\s+/g, ' ') : '', get: !!$('[data-wget=${A}]') };`); };
      const row = () => tab4.run(`return $('[data-bitem=${A}]').textContent.replace(/\\s+/g, ' ');`);
      const update = async () => { await tab4.update(); return row(); };
      const newestRun = async () => { await tab4.show('history'); return tab4.run(`return $('.run').textContent.replace(/\\s+/g, ' ');`); };
      await post({ ts: `${now - 900}.000100`, text: 'the newest message' });
      // A new file on an old message, and a save of everything during which Slack does not give it
      const failOnce = async (fault, { watch = 'all', ...body } = {}) => {
        rmSync(rig.folder, { recursive: true, force: true }); await heal();
        await afresh(rig, { [`${SAM}watch`]: watch ? [{ ...W(A), attachments: watch }] : [] });
        const ts = `${at += 60}.000100`, { file: id } = await post({ ts, text: 'a file', file: `what ${at} holds`, ...body });
        await refuse(id, fault); await open();
        return { id, ts: body.ts || ts, said: await tab4.save({ range: 'all', attachments: 'all' }) };
      };
      await step('10. an attachment that failed is saved by the next update, on a message or on a reply: the capture lists it without its message, and the archive links it from every message that has it', async () => {
        const parent = `${at += 60}.000100`, out = []; await post({ ts: parent, text: 'an old question' });
        for (const body of [{}, { thread_ts: parent }]) {
          const { id, ts, said } = await failOnce({ times: 1 }, body);
          const again = `${at += 60}.000100`; await post({ ts: again, text: 'the same file', same_file: id });
          await tab4.save({ range: 'dates', from: day(at), to: day(at), attachments: 'none' });
          const listed = (await lacking())[id], first = status(rig.captures()[0], id);
          const links = () => {
            const all = path.join(archive, 'conversations'), m = JSON.parse(readFileSync(path.join(all, readdirSync(all).find((x) => x.endsWith(`_${A}`)), 'messages.json'), 'utf8')).messages;
            return [ts, again].map((x) => m[x].local_files[id] || '');
          };
          rig.merge(archive, '--move');
          const before = links(), left = rig.files(), told = await update(), c = rig.captures().at(-1), n = c.files.filter((f) => f.status === 'downloaded').length;
          rig.merge(archive, '--move');
          const after = links(), held = after[0] && readFileSync(path.join(archive, after[0]), 'utf8'), f = c.files.find((x) => x.file_id === id) || {};
          const right = /1 attachment was not downloaded; the next update tries again/.test(said) && first === 'failed: HTTP 500' && listed && listed.tries === 1 && !left.length && before.every((x) => !x)
            && f.status === 'downloaded' && f.message_ts === ts && ![...c.messages, ...Object.values(c.threads).flat()].some((m) => m.ts === ts) && c.capture.status === 'complete' && c.format_version === 1
            && c.capture.counts.files_seen === c.files.length && c.capture.counts.files_downloaded === n && told.includes(`No new messages, ${n} file`) && !(await lacking())[id]
            && after[0] && after[0] === after[1] && /^what \d+ holds$/.test(held) && !rig.files().length;
          out.push({ right: !!right, said, first, listed, left, before, after, held, got: c.files.map((x) => [x.file_id, x.status]), counts: c.capture.counts, told });
        }
        return [out.every((x) => x.right), out];
      });
      await step('11. one that keeps failing is asked for three times in all: the update, the watch list and the history say which time was the last, and then it is left alone', async () => {
        const { id, said } = await failOnce({ kind: 'web_page' });
        const [u2, c2, h2] = [await update(), await card(), await newestRun()], [u3, c3, h3] = [await update(), await card(), await newestRun()], m = (await lacking())[id];
        await requests(id);
        const u4 = await update(), after = await requests(id);
        return [/tries again/.test(said) && /1 attachment was not downloaded; the next update tries again/.test(u2) && c2.text === 'Not downloaded: 1 attachment (the next update tries 1 again)' && !c2.get && /1 attachments not downloaded/.test(h2) && !/not tried again/.test(h2)
          && /1 attachment was not downloaded\. That was the last try/.test(u3) && !/tries again/.test(u3) && c3.text === 'Not downloaded: 1 attachment' && c3.get && /1 attachments not downloaded1 not tried again/.test(h3)
          && m.tries === 3 && /got a web page/.test(m.why) && !after && !status(rig.captures().at(-1), id) && /No new messages/.test(u4) && !/not downloaded/.test(u4),
        { said, u2, c2, h2: h2.slice(0, 300), u3, c3, h3: h3.slice(0, 300), m, after, u4 }];
      });
      await step('12. also when it is on the newest message, or on a reply in a thread that every update reads again, older or newer than that message', async () => {
        const parent = `${now - 3 * 86400}.000100`, out = []; await post({ ts: parent, text: 'a question' });
        for (const body of [{ ts: `${now - 3 * 86400 + 60}.000100`, thread_ts: parent }, { ts: `${now - 600}.000100` }, { ts: `${now - 300}.000100`, thread_ts: parent }]) {
          const { id, ts } = await failOnce({}, body);
          await update(); await update();
          const tries = ((await lacking())[id] || {}).tries; await requests(id); const told = await update();
          const c = rig.captures().at(-1), read = [...c.messages, ...Object.values(c.threads).flat()].some((m) => m.ts === ts);
          out.push({ tries, read, asked: await requests(id), status: status(c, id), told });
        }
        return [out.every((x) => x.tries === 3 && x.read && !x.asked && !x.status && !/not downloaded/.test(x.told)), out];
      });
      await step('13. updates that save details only leave it alone and promise nothing. Get them asks for it all the same', async () => {
        const { id, said } = await failOnce({}, { watch: 'none' }), offered = await card();
        await requests(id); await update();
        const quiet = await requests(id), still = (await lacking())[id];
        await heal(); await tab4.show('watch');
        await tab4.run(`const b = $('[data-wget=${A}]'); if (b) b.click(); return b && begun();`);
        await tab4.until(`!window.__chatExport.isRunning() && !$('[data-act=b-stop]') && !$('[data-nofiles=${A}]')`, 'the attachment to be saved');
        return [/1 attachment was not downloaded; the capture file says why/.test(said) && offered.text === 'Not downloaded: 1 attachment' && offered.get && !quiet && still && still.tries === 1
          && status(rig.captures().at(-1), id) === 'downloaded' && !(await lacking())[id], { said, offered, quiet, still }];
      });
      await step('14. a save by hand that downloads it takes it off the list. Without a watch list, the promise is about the next update that saves attachments', async () => {
        const { id, ts, said } = await failOnce({ times: 1 }, { watch: '' }), had = (await lacking())[id];
        await tab4.save({ range: 'dates', from: day(Number(ts)), to: day(Number(ts)), attachments: 'all' });
        return [had && /the next update with attachments tries again/.test(said) && status(rig.captures().at(-1), id) === 'downloaded' && !(await lacking())[id], { said, had, now: await lacking() }];
      });
      await step('15. what was not asked for, is over a limit, or is not in Slack is no failure and is not listed', async () => {
        await afresh(rig);
        const seen = {}, said = [];
        for (const [c, attachments] of [['C0MOCK2', 'none'], ['C0MOCK1', 'images'], ['C0MOCK2', 'all'], ['C0MOCK1', 'all'], ['C0SUPPORT', 'all'], ['C0EXTMAPS', 'all']]) {
          await open({}, c); said.push(await tab4.save({ range: 'all', attachments }));
          for (const f of rig.captures().at(-1).files) seen[f.status] = 1;
        }
        const keys = Object.keys(await rig.store()).filter((k) => /files-missing/.test(k));
        return [!keys.length && !said.some((x) => /not downloaded/.test(x)) && ['details_only', 'skipped_type', 'skipped_size', 'linked_only', 'unavailable: hidden_by_limit', 'unavailable: tombstone'].every((x) => seen[x]), { seen, keys, said }];
      });
      await step('16. the size limits hold for it, and nothing over them is promised', async () => {
        const { id } = await failOnce({ times: 1 }), out = [];
        for (const limit of [{ maxFileMB: 0 }, { maxRunMB: 0 }]) { await open(limit); await requests(id); out.push([(await card()).text, await update(), await requests(id), ((await lacking())[id] || {}).tries]); }
        await open(); await update();
        return [out.every(([text, told, asked, tries]) => !text && !/not downloaded/.test(told) && !asked && tries === 1) && status(rig.captures().at(-1), id) === 'downloaded', out];
      });
      await step('17. so does the daily limit: the update stops there, no try is counted, and the next one gets it', async () => {
        const { id } = await failOnce({ times: 2 });
        const before = (await today())[1]; await update();
        const [key, used] = await today(); // the file is the last thing an update asks for. Signing in again takes one more
        await requests(id); await open({ maxCallsDay: used + used - before });
        const told = await update(), asked = await requests(id), m = (await lacking())[id];
        await rig.put({ [key]: used }); await open(); await update();
        return [m && m.tries === 2 && !asked && /partial/.test(told) && /per day limit/.test(told) && /1 attachment was not downloaded; the next update tries again/.test(told) && status(rig.captures().at(-1), id) === 'downloaded', { told, asked, m }];
      });
      await step('18. a save that a limit stopped lists the attachments it did not reach, until Resume gets them, also one that had failed by then. One that the person cancelled does not', async () => {
        const c = 'C0MOCK2', list = async () => Object.values((await rig.store())[`${SAM}files-missing:${c}`] || {});
        await heal(); await afresh(rig); await open({}, c); await tab4.save({ range: 'all' }); // names are looked up once
        const before = (await today())[1]; await tab4.save({ range: 'all', attachments: 'all' });
        const [key, used] = await today(), there = rig.captures().at(-1).files.filter((f) => f.status === 'downloaded'), all = there.length;
        await refuse(there[0].file_id, { times: 1 });
        await open({ maxCallsDay: used + used - before - 3 }, c); // four are missing
        await tab4.save({ range: 'all', attachments: 'all' });
        const cut = await list(), got = rig.captures().at(-1).files.filter((f) => f.status === 'downloaded').length;
        await rig.put({ [key]: used }); await open({}, c);
        await tab4.run(`$('.body:not(.hidden) [data-act=resume]').click(); return begun();`); await tab4.settle();
        const resumed = await list();
        await tab4.run(`const real = window.fetch; window.fetch = (u, o) => { if (/\\/files\\//.test(String(u))) $('[data-act=cancel]').click(); return real(u, o); }; return true;`);
        await tab4.save({ range: 'all', attachments: 'all' });
        await tab4.run(`$('.body:not(.hidden) [data-act=save-collected]').click(); return true;`);
        const said = await tab4.until(`/Saved what was collected/.test(said()) && said()`, 'the cancelled save to be kept');
        return [got > 0 && cut.length === all - got && cut.length > 1 && cut.filter((m) => m.tries === 1).length === 1 && cut.every((m) => m.tries < 2) && !resumed.length && /attachments were not downloaded; the capture file says why/.test(said) && !(await list()).length, { all, got, cut: cut.length, resumed: resumed.length, said, now: (await list()).length }];
      });
      await step('19. the list is written together with the starting point, and Export everything brings it back', async () => {
        await rig.follow();
        const { id } = await failOnce({ times: 1 }), was = await lacking();
        const together = (await rig.written()).find((x) => x[`${SAM}conv:${A}`]);
        await tab4.show('settings'); await tab4.run(`await hush(); $('[data-act=s-backup]').click(); return true;`); await tab4.until('/records to/.test(said())', 'the export');
        const file = JSON.parse(readFileSync(path.join(rig.folder, rig.files().find((x) => x.startsWith('chatexport-everything_'))), 'utf8'));
        await afresh(rig); await tab4.show('settings');
        const said = await tab4.importJson('s-restore', file), back = await lacking();
        await update();
        return [was[id] && together && together[`${SAM}files-missing:${A}`] && together[`${SAM}history`] && /^ ?Put back/.test(said) && same(back, was) && status(rig.captures().at(-1), id) === 'downloaded', { was, together: Object.keys(together || {}), said, back }];
      });
      await step('20. an imported list cannot make the panel ask another site, or spoil a capture', async () => {
        const { id } = await failOnce({ times: 1 }), good = (await lacking())[id], key = `${SAM}files-missing:${A}`, other = `http://127.0.0.1:${PORT + 60}/files/x`;
        const f = (over) => ({ ...good, ...over, f: { ...(good || {}).f, ...(over || {}).f } });
        const bad = { FELSE: f({ f: { id: 'FELSE', url_private_download: other } }), FLATE: f({ ts: '4102444800.000000', f: { id: 'FLATE' } }), 'F/../X': f({ f: { id: 'F/../X' } }), FOTHER: f({}), FNAME: f({ f: { id: 'FNAME', name: 7 } }), FTITLE: f({ f: { id: 'FTITLE', name: null, title: { x: 1 } } }), FNUMBER: f({ f: { id: 'FNUMBER', name: null, title: 7 } }), FNONE: null };
        await tab4.show('settings');
        await tab4.importJson('s-restore', { format: 'chat-export-everything', format_version: 1, exported_at: new Date().toISOString(), items: [[key, { ...bad, [id]: good }]] });
        await tab4.run(`window.__to = []; const real = window.fetch; window.fetch = (u, o) => { window.__to.push(String(u)); return real(u, o); }; return true;`);
        const kept = Object.keys(await lacking()).sort(), told = await update(), to = await tab4.run('return window.__to;'), c = rig.captures().at(-1);
        return [good && same(kept, ['FELSE', id].sort()) && !to.some((x) => x.startsWith(other)) && to.some((x) => x.includes(`/files/${id}/`)) && same(c.files.filter((x) => /^F(ELSE|LATE|OTHER|NAME|TITLE|NUMBER)/.test(x.file_id)), []) && !/not downloaded/.test(told), { kept, told, to: to.filter((x) => /files/.test(x)) }];
      });
      await step('21. a thread that failed for the last time is said to have, and is not promised again', async () => {
        const parent = Object.keys((await rig.mock(`/mock/truth?channel=${A}`)).replies)[0];
        await heal(); await afresh(rig, { [`${SAM}watch`]: [W(A)] }); await open();
        await rig.mock('/mock/fault', { method: 'conversations.replies', match: { ts: parent }, kind: 'error', code: 'internal_error', times: -1 });
        const said = [await tab4.save({ range: 'all' }), await update(), await update(), await update()]; await heal();
        return [said.slice(0, 2).every((x) => /The replies of 1 thread could not be fetched; the next update tries again/.test(x)) && /The replies of 1 thread could not be fetched\. That was the last try/.test(said[2]) && !/could not be fetched/.test(said[3]), said];
      });
      await step('22. one that Slack has deleted or hides since leaves the list, wherever its message is read again: nothing is asked for or promised, and the result says so once', async () => {
        const parent = `${now - 4 * 86400}.000100`, out = []; await post({ ts: parent, text: 'one more question' });
        for (const [mode, body] of [['tombstone', { ts: `${now - 200}.000100` }], ['hidden_by_limit', { ts: `${now - 4 * 86400 + 60}.000100`, thread_ts: parent }], ['tombstone', { ts: `${now - 2 * 86400}.000100` }]]) {
          const { id } = await failOnce({}, body), had = (await lacking())[id];
          await tab4.run(`const real = window.fetch; window.fetch = async (u, o) => { const r = await real(u, o); if (!/conversations\\.(history|replies)/.test(String(u))) return r;
            const j = await r.json(); for (const m of j.messages || []) if (m.files) m.files = m.files.map((f) => (f.id === '${id}' ? { id: f.id, mode: '${mode}' } : f)); return new Response(JSON.stringify(j), { status: r.status, headers: r.headers }); }; return true;`);
          await requests(id);
          const told = await update(), c = rig.captures().at(-1), asked = await requests(id), still = (await lacking())[id], shown = await card(), next = await update();
          out.push({ right: had && !asked && !still && !shown.text && status(c, id) === `unavailable: ${mode}` && /1 attachment that was missing is no longer available in Slack/.test(told) && !/not downloaded/.test(told) && !/no longer available/.test(next), body, told, asked, still, shown, status: status(c, id), next });
        }
        return [out.every((x) => x.right), out];
      });
    } finally { await rig.stop(); }
  },

  // ------------------------------------------------------------ a save that stops inside a long thread
  async resume(check) {
    const rig = await startRig(PORT);
    try {
      const step = stepper(check), P = 'C0SUPPORT', archive = path.join(rig.profile, 'archive'), PAGE = 10;
      const truth = async () => (await rig.mock(`/mock/truth?channel=${P}`)).replies;
      const big = Object.entries(await truth()).sort((a, b) => b[1].length - a[1].length)[0][0]; // more than 20 pages
      const reply = (text) => rig.mock('/mock/post', { channel: P, ts: `${(Date.now() / 1000).toFixed(6)}`, thread_ts: big, text });
      let tab;
      const open = async (settings = {}) => { if (tab) await tab.close(); await rig.put({ settings: { delayMs: 5, jitter: 0, pageSize: PAGE, ...settings } }); tab = await rig.open(`/client/T0MOCK/${P}`); };
      const fresh = async (settings) => {
        if (tab) await tab.close(); tab = null;
        for (const x of [rig.folder, archive]) rmSync(x, { recursive: true, force: true });
        await rig.mock('/mock/fault', {}); await afresh(rig); await open(settings); await rig.mock('/mock/calls');
      };
      // Every page of replies that Slack was asked for since the last time, as "thread place"
      const asked = async () => (await rig.mock('/mock/calls')).filter((x) => x.method === 'conversations.replies').map((x) => `${x.ts} ${x.cursor || 0}`);
      const twice = (pages) => pages.filter((x, i) => pages.indexOf(x) !== i);
      const ofBig = (pages) => pages.filter((x) => x.startsWith(big)).length;
      // Does this just before the panel asks for the page of the long thread that starts at this place
      const at = (place, act) => tab.run(`const real = window.__real = window.__real || window.fetch; window.fetch = (u, o) => {
        if (/conversations\\.replies/.test(String(u)) && o.body.get('ts') === '${big}' && Number(o.body.get('cursor')) === ${place}) { ${act} } return real(u, o); }; return true;`);
      const press = (act) => tab.run(`await hush(); $('.body:not(.hidden) [data-act=${act}]').click(); return begun();`);
      const resume = async () => { await press('resume'); return tab.settle(); };
      // The long thread in the newest capture and in what the panel remembers
      const now = async () => {
        const s = await rig.store(), c = rig.captures().at(-1), all = (await truth())[big], got = (c.threads[big] || []).map((m) => m.ts);
        return { status: c.capture.status, got: got.length, of: all.length, inFile: c.capture.threads_missing[big], known: (s[`${SAM}threads:${P}`] || {})[big], listed: ((s[`${SAM}missing:${P}`] || {})[big] || {}).why,
          whole: same(got, all) && c.capture.status === 'complete', last: all.at(-1), left: !!s[`${SAM}checkpoint`] };
      };
      const half = (x, status) => x.status === status && x.got > 0 && x.got < x.of && x.inFile === 'partly saved' && x.listed === 'partly saved';
      const done = (x) => x.whole && !x.inFile && !x.listed && x.known === x.last && !x.left;
      const inArchive = () => { const { said, restore } = rig.merge(archive), i = restore.items.find((x) => x.channel === P) || {}; return { said, why: (i.missing_threads || {})[big] }; };

      await rig.open(`/client/T0MOCK/${P}`).then((t) => t.close()); // the rig puts its settings in with the first tab
      let pages = [];
      await step('1. a limit inside a long thread: the file has the replies that were read and says that the thread is partly saved, and it does not count as saved, in the archive either', async () => {
        await fresh({ maxCallsRun: 15 });
        const said = await tab.save({ range: 'all' }), x = await now(), a = inArchive();
        pages = await asked();
        return [/API calls per run limit/.test(said) && half(x, 'partial') && x.got === ofBig(pages) * PAGE && !x.known && a.why === 'partly saved', { said, x, a }];
      });
      await step('2. Resume goes on inside the thread, limit after limit, asks for no page twice, and gets a reply that came meanwhile', async () => {
        await reply('one more, while the save waits');
        let rounds = 0;
        while (rounds < 5 && await tab.run(`return !!$('.body:not(.hidden) [data-act=resume]');`)) { await resume(); rounds++; }
        const x = await now(), a = inArchive();
        pages.push(...await asked());
        return [rounds > 1 && done(x) && !twice(pages).length && !a.why && !/flagged not seen/.test(a.said), { rounds, x, twice: twice(pages).slice(0, 5), a }];
      });
      await step('3. the same after Cancel', async () => {
        await fresh(); await at(50, `$('[data-act=cancel]').click();`);
        const said = await tab.save({ range: 'all' });
        await tab.run(`$('.body:not(.hidden) [data-act=keep]').click(); return true;`); await tab.until('/Kept/.test(said())', 'the cancelled save to be kept');
        pages = await asked(); const before = ofBig(pages);
        await resume(); pages.push(...await asked());
        const x = await now();
        return [/Cancelled/.test(said) && before === 6 && done(x) && !twice(pages).length, { said, before, x, twice: twice(pages).slice(0, 5) }];
      });
      let stored;
      const closeAt = async (place) => {
        await rig.follow(); await at(place, 'window.__there = true; return new Promise(() => {});'); // that page is never asked for
        await tab.save({ range: 'all', finish: false }); await tab.run(`$('[data-est=continue]').click(); return true;`);
        await tab.until('window.__there', 'the save to reach that page');
        stored = (await rig.store())[`${SAM}checkpoint`];
        await open(); await tab.until(`!!$('.body:not(.hidden) [data-act=resume]')`, 'the unfinished save');
      };
      await step('4. after the tab was closed', async () => {
        await fresh(); await closeAt(50);
        pages = await asked(); const before = ofBig(pages);
        await resume(); pages.push(...await asked());
        const x = await now();
        return [before === 5 && done(x) && !twice(pages).length, { before, x, twice: twice(pages).slice(0, 5) }];
      });
      await step('5. and after the connection was lost', async () => {
        await fresh(); await at(50, `return Promise.reject(new TypeError('Failed to fetch'));`);
        const said = await tab.save({ range: 'all' }), cut = await now();
        pages = await asked(); const before = ofBig(pages);
        await tab.run('window.fetch = window.__real; return true;');
        await resume(); pages.push(...await asked());
        const x = await now();
        return [/Network error/.test(said) && half(cut, 'partial') && before === 5 && done(x) && !twice(pages).length, { said, cut, before, x, twice: twice(pages).slice(0, 5) }];
      });
      await step('6. Save what was collected after Cancel keeps the replies too, and the next update gets the rest', async () => {
        await fresh(); await at(50, `$('[data-act=cancel]').click();`);
        await tab.save({ range: 'all' }); await press('save-collected'); await tab.until('/Saved what was collected/.test(said())', 'the cancelled save to be written');
        const cut = await now(), a = inArchive();
        await tab.run(`window.fetch = window.__real; await hush(); $('[data-act=watch-add]').click(); await wait(400); return true;`);
        await tab.update();
        const x = await now();
        return [half(cut, 'cancelled') && cut.got === 60 && !cut.known && !cut.left && a.why === 'partly saved' && done(x) && !inArchive().why, { cut, a, x }];
      });
      await step('7. an unfinished save that version 1.7.0 stored inside a long thread still resumes: it reads that thread from the start', async () => {
        await fresh(); await closeAt(50);
        const { half: place, mark, tab: worked, ...old } = stored, { [big]: some, ...threads } = stored.threads;
        if (tab) await tab.close(); tab = null;
        await rig.put({ [`${SAM}checkpoint`]: { ...old, threads } }); await open(); await asked();
        await resume(); pages = await asked();
        const x = await now();
        return [some && some.length === 50 && done(x) && pages.includes(`${big} 0`) && !twice(pages).length, { had: some && some.length, x, pages: pages.slice(0, 5) }];
      });
      await step('8. when Slack no longer knows the place, that thread is read from the start as well', async () => {
        await fresh(); await closeAt(50); await asked();
        await rig.mock('/mock/fault', { method: 'conversations.replies', match: { ts: big, cursor: '50' }, kind: 'error', code: 'invalid_cursor', times: 1 });
        const said = await resume(); pages = await asked();
        const x = await now(), none = !rig.captures().at(-1).capture.errors.length;
        return [pages[0] === `${big} 50` && pages[1] === `${big} 0` && done(x) && none && !/could not be fetched/.test(said), { said, x, none, pages: pages.slice(0, 5) }];
      });
      await step('9. a thread that fails half way is a failed one, without half of it in the file, and the next update gets it', async () => {
        await fresh();
        await rig.mock('/mock/fault', { method: 'conversations.replies', match: { ts: big, cursor: '50' }, kind: 'error', code: 'internal_error', times: 1 });
        const said = await tab.save({ range: 'all' }), bad = await now(), inIt = big in rig.captures().at(-1).threads;
        await tab.run(`await hush(); $('[data-act=watch-add]').click(); await wait(400); return true;`); await tab.update();
        const x = await now();
        return [/The replies of 1 thread could not be fetched; the next update tries again/.test(said) && bad.status === 'complete' && !inIt && bad.inFile === 'failed: internal_error' && bad.listed === bad.inFile && !bad.known && done(x), { said, bad, inIt, x }];
      });
      await step('10. a thread that was saved before and is read again only half way keeps its last known reply, and no reply is taken for a deleted one', async () => {
        await fresh(); await tab.save({ range: 'all' });
        const first = await now(), a1 = inArchive();
        await reply('a late one'); await open({ maxCallsRun: 15 });
        const said = await tab.save({ range: 'since_last' }), cut = await now(), a2 = inArchive();
        await open(); await resume();
        const x = await now(), a3 = inArchive();
        return [done(first) && !a1.why && /API calls per run limit/.test(said) && half(cut, 'partial') && cut.known === first.last && first.last !== x.last && a2.why === 'partly saved' && done(x) && !a3.why
          && ![a1, a2, a3].some((a) => /flagged not seen/.test(a.said)), { said, first, cut, x, a: [a1, a2, a3] }];
      });
    } finally { await rig.stop(); }
  },

  // ------------------------------------------------------------ the archive, and records from before v1.5.4
  async archive(check) {
    const C = 'C0MOCK1';
    const rig = await startRig(PORT);
    try {
      const truth = await rig.mock(`/mock/truth?channel=${C}`), times = truth.messages.map(Number).sort((a, b) => a - b);
      const conv = async () => (await rig.store())[`${SAM}conv:${C}`];
      const at = (x) => day(times[Math.floor(times.length * x)]);
      const restoreFile = (r) => writeFileSync(path.join(rig.ext, 'restore-watchlist.json'), JSON.stringify(r));
      let tab = await rig.open(`/client/T0MOCK/${C}`);
      await tab.save({ range: 'dates', from: day(times[0]), to: at(0.4) });
      const old = rig.files();
      await tab.save({ range: 'dates', from: at(0.7), to: day(Date.now() / 1000) });
      await tab.run(`$('[data-act=watch-add]').click(); await wait(400); return true;`);
      let { restore } = rig.merge();
      let item = restore.items.find((x) => x.channel === C);
      check('1. the merge works out the same periods as the panel', same(item.saved, (await conv()).saved), [item.saved, (await conv()).saved]);

      // A browser that knows nothing gets everything back
      const mine = await conv();
      await rig.inWorker(`chrome.storage.local.remove(['kv:${SAM}conv:${C}', 'kv:${SAM}watch', 'kv:${SAM}threads:${C}']).then(() => true)`);
      await tab.show('watch');
      await tab.importJson('w-import', restore);
      check('2. importing the restore file brings the periods and the gap back', same((await conv()).saved, mine.saved) && gaps(await conv()).length === 1 && (await conv()).lastLatestTs === mine.lastLatestTs, await conv());

      // The file of the first save never reached the archive
      for (const f of old) rmSync(path.join(rig.folder, f));
      ({ restore } = rig.merge(path.join(rig.profile, 'other archive')));
      restoreFile(restore);
      await tab.close(); await sleep(1100); tab = await rig.open(`/client/T0MOCK/${C}`);
      await tab.show('watch'); await tab.until(`!!$('[data-archive]')`, 'the panel to compare with the archive');
      const before = (await conv()).saved.length;
      check('3. the panel says what the archive does not have, and changes nothing by itself', /Not in your archive/.test(await tab.show('watch')) && before === 2);
      await tab.run(`$('[data-act=arch-use]').click(); await wait(500); return true;`);
      const u = await tab.update([true]);
      const lostNow = lost(rig, C, truth, local(day(times[0]), 0));
      check('4. after agreeing, the next update saves it again', !gaps(await conv()).length && !lostNow.length, { r: await conv(), asked: u.asked, lostNow: lostNow.slice(0, 5) });
      await tab.close();

      // Records from 1.5.3: a starting point and a history, no periods. The older range hides a gap.
      const S = (n) => `${Math.floor(times[n])}.000100`;
      const point = truth.messages.slice().sort().at(-1);
      const run = (id, when, range) => ({ id, at: when, status: 'complete', channel: C, label: '#product-launch', kind: 'conversation', range, counts: { messages: 1 }, duration_ms: 1000, file: `${id}.json`, errors: 0, attachments: [] });
      const wipe = async (items) => { await rig.inWorker('chrome.storage.local.clear().then(() => true)'); await rig.put({ settings: { delayMs: 5, jitter: 0 }, ...items }); };
      const legacy = (history) => wipe({ watch: [{ channel: C, label: '#product-launch', attachments: 'none' }], [`conv:${C}`]: { lastLatestTs: point, lastSavedAt: '2026-11-01T00:00:00Z' }, history });
      const claim = async () => { const x = await rig.open(`/client/T0MOCK/${C}`); await x.show('watch'); await x.run(`$('[data-act=legacy-mine]').click(); await wait(600); return true;`); return x; };
      const now = new Date().toISOString();
      rmSync(path.join(rig.ext, 'restore-watchlist.json'), { force: true });
      await legacy([run('b', now, { mode: 'dates', oldest: S(Math.floor(times.length * 0.7)), latest: null }), run('a', now, { mode: 'dates', oldest: S(0), latest: S(Math.floor(times.length * 0.3)) })]);
      tab = await claim();
      let html = await tab.show('watch');
      check('5. an older record: the gap is worked out from the history of saves', /Not saved:/.test(html) && !/not known here/.test(html), html.slice(0, 500));
      await tab.close();
      await legacy([run('c', now, { mode: 'since_last', since: S(3), oldest: S(1), latest: null })]);
      tab = await claim();
      html = await tab.show('watch');
      check('6. when the history does not reach the first save, the panel says it cannot tell', /not known here/.test(html) && !/Not saved:/.test(html), html.slice(0, 500));
      restoreFile({ format: 'chat-export-watchlist', format_version: 1, exported_at: new Date(Date.now() + 1000).toISOString(), items: [{ channel: C, label: '#product-launch', attachments: 'none', lastLatestTs: S(1), saved: [[S(0), S(1)], [S(3), point]], from: S(0), accounts: ['T0MOCK/U01SELF'], threads: {} }] });
      await tab.close(); tab = await rig.open(`/client/T0MOCK/${C}`);
      await tab.show('watch'); await tab.until(`/Not saved:/.test($('[data-pane=watch]').textContent)`, 'the archive to settle it');
      html = await tab.show('watch');
      check('7. the archive then settles it, and the gap shows', !/not known here/.test(html) && !/Not in your archive/.test(html), html.slice(0, 500));
    } finally { await rig.stop(); }
  },

  // ------------------------------------------------------------ an update that finds nothing new
  async unchanged(check) {
    const rig = await startRig(PORT), step = stepper(check);
    const A = 'C0ENGBE', B = 'C0RANDOM', Q = 'D0FORMER', now = Math.floor(Date.now() / 1000);
    const ago = (days) => `${now - Math.round(days * 86400)}.000100`;
    let tab;
    const post = (ts, text, more = {}, channel = A) => rig.mock('/mock/post', { channel, ts, text, ...more });
    const change = (ts, what, channel = A) => rig.mock('/mock/change', { channel, ts, ...what });
    const noFiles = () => { rmSync(rig.folder, { recursive: true, force: true }); archive = path.join(rig.profile, `archive-${++archives}`); inIt = ''; };
    // An update leaves a file out only when the archive has the last save. So what is new in the save folder is merged before
    // each one, and the list that merge.py writes goes where it puts it: into the folder of the extension
    let archive, archives = 0, inIt = '';
    const merge = () => { const now = rig.files().join(); if (now !== inIt) { writeFileSync(path.join(rig.ext, 'restore-watchlist.json'), JSON.stringify(rig.merge(archive).restore)); inIt = now; } };
    const conv = async (c = A) => (await rig.store())[`${SAM}conv:${c}`] || {};
    // What is on record of one person. Not the names, which every run may look up, and not when a conversation was looked at
    const records = async () => Object.fromEntries(Object.entries(await rig.store()).filter(([k]) => /^o:/.test(k) && !/:(user|conv-name):/.test(k))
      .map(([k, v]) => { const { checkedAt, ...rest } = /:conv:/.test(k) ? v : {}; return [k, /:conv:/.test(k) ? rest : v]; }));
    // Opens a conversation with nothing on record but these on the watch list, and saves everything in each by hand
    const begin = async (watch = [W(A)], fault = {}) => {
      if (tab) await tab.close();
      await rig.mock('/mock/fault', {}); await rig.mock('/mock/fault', fault); noFiles();
      await afresh(rig, { [`${SAM}watch`]: watch });
      for (const w of watch) { tab = await rig.open(`/client/T0MOCK/${w.channel}`); await tab.save({ range: 'all', attachments: w.attachments }); if (w !== watch.at(-1)) await tab.close(); }
    };
    // One update: the files and captures it wrote, what it moved on record, and which conversations it noted as looked at
    const looks = async () => Object.entries(await rig.store()).filter(([k]) => /:conv:/.test(k)).map(([k, v]) => `${k.split(':').at(-1)} ${v.checkedAt}`);
    const update = async (press) => {
      merge();
      const files = rig.files(), had = rig.captures().length, was = await records(), before = await looks(), u = press ? await press() : await tab.update(), is = await records();
      const rows = await tab.run(`return $$('[data-pane=watch] [data-bitem]').map((n) => n.dataset.bitem + ':' + n.dataset.state);`);
      const looked = (await looks()).filter((x) => !before.includes(x) && !/undefined/.test(x)).map((x) => x.split(' ')[0]);
      return { ...u, rows, looked, files: rig.files().filter((f) => !files.includes(f)), wrote: rig.captures().slice(had), moved: Object.keys({ ...was, ...is }).filter((k) => !same(was[k], is[k])).map((k) => k.replace(SAM, '')) };
    };
    const left = (u) => !u.files.length && !u.moved.length && u.looked.length > 0 && same(u.rows, u.looked.map((c) => `${c}:same`));
    const wroteOne = (u, c = A) => u.files.length === 1 && u.wrote.length === 1 && u.wrote[0].capture.target.channel === c && u.rows.join() === `${c}:saved` && !u.looked.length;
    const tell = (u) => ({ files: u.files, moved: u.moved, looked: u.looked, rows: u.rows, text: u.text.slice(0, 260) });
    const settings = async (k, v) => { await tab.show('settings'); await tab.run(`$('[data-set=${k}]').value = ${v}; $('[data-act=s-save]').click(); return true;`); await tab.until('/Settings saved/.test(said())', 'the settings to be saved'); };

    // What the fake Slack holds of #eng-backend for these checks: a thread that began a month ago and went on since, a
    // message with reactions, and plain ones
    const [old, late, usual, spare, reacted, going, newest] = [ago(30), ago(6), ago(4), ago(3.2), ago(3), ago(2), ago(0.01)], reply = ago(1.9);
    try {
      await post(old, 'an old question'); await post(late, 'an answer, weeks later', { thread_ts: old });
      await post(usual, 'a plain message'); await post(spare, 'one more'); await post(reacted, 'good news');
      for (const [reaction, user] of [['tada', 'gus'], ['tada', 'bea'], ['eyes', 'hana']]) await change(reacted, { reaction, user });
      await post(going, 'a newer question'); await post(reply, 'its answer', { thread_ts: going, user: 'gus' }); await post(ago(1.8), 'and one more', { thread_ts: going, user: 'bea' });
      await post(newest, 'the newest message');
      await rig.open(`/client/T0MOCK/${A}`).then((t) => t.close()); // the rig puts its settings in with the first tab

      await step('1. an update that finds nothing new saves no file and says so. On record it moves nothing: the card says when it looked', async () => {
        await begin();
        const all = await update(), card = await tab.run(`return ($('[data-checked=${A}]') || {}).textContent || '';`), cp = (await rig.store())[`${SAM}checkpoint`];
        const one = await update(async () => { await tab.run(`$('[data-act=b-close]').click(); await wait(200); $('[data-wsave=${A}]').click(); return begun();`);
          await tab.until(`!window.__chatExport.isRunning() && !!$('[data-act=b-close]')`, 'the update to finish'); return { text: await tab.show('watch') }; });
        const said = /Nothing new in 1 conversation\. No file was saved\./;
        return [left(all) && left(one) && said.test(all.text) && said.test(one.text) && /^Checked (today|yesterday) at \d\d:\d\d: nothing new, so no file was saved\.$/.test(card) && !cp, { all: tell(all), one: tell(one), card, cp: !!cp }];
      });
      await step('2. two updates with nothing between them write one file, and the starting point stays. A save by hand always writes its file', async () => {
        await post(ago(0.005), 'something new');
        const first = await update(), at = (await conv()).lastLatestTs, second = await update(), still = (await conv()).lastLatestTs, had = rig.files().length;
        await tab.save({ range: 'since_last' });
        const byHand = rig.files().length - had, card = await tab.show('watch').then(() => tab.run(`return !!$('[data-checked=${A}]');`));
        return [wroteOne(first) && /1 new message/.test(first.text) && at === ago(0.005) && left(second) && still === at && byHand === 1 && !card && left(await update()), { first: tell(first), second: tell(second), at, still, byHand, card }];
      });
      await step('3. whatever changes in what an update reads, the next update writes a file with it, and the one after that writes none', async () => {
        const person = `${SAM}user:U01BBB`, top = (c, ts) => c.messages.find((m) => m.ts === ts), re = (c, ts) => Object.values(c.threads).flat().find((m) => m.ts === ts), out = {};
        const turns = {
          'an edit': [() => change(usual, { text: 'a plain message, put right' }), (c) => /put right/.test(top(c, usual).text)],
          'an edited reply': [() => change(reply, { text: 'its answer, put right' }), (c) => /put right/.test(re(c, reply).text)],
          'a new reaction': [() => change(usual, { reaction: 'wave' }), (c) => top(c, usual).reactions.length === 1],
          'one more person with the same reaction': [() => change(usual, { reaction: 'wave', user: 'bea' }), (c) => top(c, usual).reactions[0].count === 2],
          'a first reply': [() => post(ago(0.9), 'a first reply', { thread_ts: usual }), (c) => !!re(c, ago(0.9))],
          'a late reply in an old thread': [() => post(ago(0.001), 'months later', { thread_ts: old }), (c) => !!re(c, ago(0.001)) && !top(c, old)],
          'a deleted reply': [() => change(reply, { gone: true }), (c) => c.threads[going].length === 1 && !re(c, reply)],
          'a deleted message': [() => change(spare, { gone: true }), (c) => !top(c, spare) && !!top(c, reacted)],
          'the deletion of the message it starts from': [() => change(ago(0.005), { gone: true }), (c) => !top(c, ago(0.005)) && !!top(c, newest)],
          'a new name of the channel': [() => rig.mock('/mock/rename', { channel: A, name: 'eng-platform' }), (c) => c.conversation.name === 'eng-platform'],
          'a new name of a person': [async () => rig.put({ [person]: { ...(await rig.store())[person], display_name: 'Bea B.' } }), (c) => c.directory.users.U01BBB.display_name === 'Bea B.'],
          'other files to save': [() => tab.run(`const s = $('[data-watt=${A}]'); s.value = 'images'; s.dispatchEvent(new Event('change', { bubbles: true })); await wait(300); return true;`), (c) => c.capture.options.attachments === 'images'],
          'more days to read again': [() => settings('recheckDays', 20), (c) => c.capture.options.recheck_days === 20],
          'another limit': [() => settings('maxThreads', 399), (c) => c.capture.limits.max_threads === 399],
          'no days to read again': [() => settings('recheckDays', 0), (c) => c.capture.range.oldest === c.capture.range.since],
        };
        for (const [what, [turn, seen]] of Object.entries(turns)) {
          await turn();
          const one = await update(), two = await update();
          if (!(wroteOne(one) && seen(one.wrote[0]) && left(two))) out[what] = [tell(one), tell(two)];
        }
        return [Object.keys(turns).length === 15 && !Object.keys(out).length, out];
      });
      await step('4. the same things in another order are nothing new', async () => {
        await begin();
        for (const ts of [reacted, going]) await change(ts, { turn: true });
        const u = await update();
        await tab.save({ range: 'since_last' });
        const [a, b] = [rig.captures()[0], rig.captures().at(-1)].map((c) => [reacted, going].map((ts) => c.messages.find((m) => m.ts === ts)));
        const turned = JSON.stringify(a) !== JSON.stringify(b) && a[0].reactions[0].name === 'tada' && b[0].reactions[0].name === 'eyes' && a[0].reactions[0].users[0] !== b[0].reactions[1].users[0];
        return [turned && left(u) && left(await update()), { turned, u: tell(u), a: a[0].reactions, b: b[0].reactions }];
      });
      await step('5. as long as a thread or an attachment is missing, and when it comes at last, a file is written', async () => {
        const file = (await post(ago(3.5), 'with a file', { file: 'what it holds' })).file, out = [];
        const fails = { thread: { method: 'conversations.replies', match: { ts: going }, kind: 'error', code: 'internal_error', times: 2 }, file: { method: 'files', match: { id: file }, kind: 'error', times: 2 } };
        for (const what of ['thread', 'file']) {
          await begin([{ ...W(A), attachments: 'all' }], fails[what]);
          const lacks = async () => Object.keys((await rig.store())[`${SAM}${what === 'file' ? 'files-' : ''}missing:${A}`] || {}).length;
          const u = [], n = [await lacks()];
          for (let k = 0; k < 3; k++) { u.push(await update()); n.push(await lacks()); }
          out.push({ what, n, right: same(n, [1, 1, 0, 0]) && u.slice(0, 2).every((x) => wroteOne(x)) && left(u[2]), u: u.map(tell) });
        }
        // The newest message is read as a new one every time, so a file on it is downloaded every time
        await post(ago(0.0005), 'the newest has a file', { file: 'more' });
        const u = [await update(), await update()];
        return [out.every((x) => x.right) && u.every((x) => x.files.length === 1 && x.wrote[0].capture.counts.files_downloaded === 1), { out, u: u.map(tell) }];
      });
      await step('6. of two conversations, the one file holds only the one with something new, and the panel names the other', async () => {
        await begin([W(A), W(B)]);
        await post(ago(0.0004), 'new in the second', {}, B);
        const u = await update(), names = await tab.run(`return $$('[data-pane=watch] [data-bitem]').map((n) => n.textContent.replace(/\\s+/g, ' '));`);
        return [u.files.length === 1 && u.wrote.length === 1 && u.wrote[0].capture.target.channel === B && u.rows.join() === `${A}:same,${B}:saved` && /Nothing new in 1 conversation\. No file was saved for it\./.test(u.text)
          && /nothing new No file was saved/.test(names[0]) && /1 new message/.test(names[1]) && !u.moved.includes(`conv:${A}`) && !!(await conv(A)).checkedAt && !(await conv(B)).checkedAt, { u: tell(u), names }];
      });
      await step('7. when none has anything new there is no file at all, also with a file for each conversation', async () => {
        const one = await update(), read = await tab.run(`return root().querySelector('.said').textContent;`); // what a screen reader is told
        await tab.show('settings'); await tab.run(`$('[data-set-check=batchZip]').checked = false; $('[data-act=s-save]').click(); return true;`); await tab.until('/Settings saved/.test(said())', 'the settings to be saved');
        const each = await update(), said = /Nothing new in 2 conversations\. No file was saved\./;
        await change(newest, { text: 'the newest message, put right' });
        const again = await update();
        return [left(one) && left(each) && read === 'Update: All 2 done. Nothing new in 2 conversations. No file was saved.' && said.test(one.text) && said.test(each.text) && again.files.length === 1 && /^chatexport_.*C0ENGBE/.test(again.files[0]) && again.rows.join() === `${A}:saved,${B}:same` && /No new messages/.test(again.text), [read, ...[one, each, again].map(tell)]];
      });
      await step('8. an update that fills a gap writes its files, and so does the next one: the last save did not read up to the present', async () => {
        if (tab) await tab.close();
        noFiles(); await afresh(rig, { [`${SAM}watch`]: [W(A)] }); tab = await rig.open(`/client/T0MOCK/${A}`);
        await tab.save({ range: 'dates', from: day(now - 45 * 86400), to: day(now - 35 * 86400) });
        await tab.run(`const l = $('[data-in=to]'); l.value = ''; l.dispatchEvent(new Event('change', { bubbles: true })); await wait(300); return true;`);
        await tab.save({ range: 'dates', from: day(now - 5 * 86400) }); // up to the present, so it leaves a fingerprint beside the gap
        const had = !!(await conv()).fingerprint;
        const [fills, next, last] = [await update(), await update(), await update()];
        return [had && fills.wrote.length === 2 && fills.asked.length === 1 && !gaps(await conv()).length && wroteOne(next) && left(last), [had, ...[fills, next, last].map(tell)]];
      });
      await step('9. after a save of only a part of the days that an update reads, a message deleted in the rest of them is noticed', async () => {
        const q = [ago(8), ago(4), ago(0.02)]; // nothing else was said there for months
        for (const ts of q) await post(ts, `on its own ${ts}`, {}, Q);
        await begin([W(Q)]);
        const cap = () => rig.captures().at(-1).messages.map((m) => m.ts), out = [];
        for (const [range, there, gone] of [[{ from: day(now - 6 * 86400) }, q.slice(1), q[0]], [{ from: day(now - 20 * 86400), to: day(now - 2 * 86400) }, [q[1]], q[2]]]) {
          await tab.save({ range: 'dates', ...range });
          const read = cap(); await change(gone, { gone: true }, Q);
          const u = await update();
          out.push({ right: same(read, there) && wroteOne(u, Q) && Number(u.wrote[0].capture.range.oldest) < Number(gone) && !cap().includes(gone) && left(await update()), read, u: tell(u) });
        }
        return [out.every((x) => x.right), out];
      });
      await step('10. it goes by the last save of all: after one of a thread or of dates, or without a fingerprint that fits, the next update writes', async () => {
        await begin();
        const out = [], noted = [], { fingerprint, ...bare } = await conv(), put = (x) => rig.put({ [`${SAM}conv:${A}`]: x });
        for (const between of [() => put(bare), () => put({ ...bare, fingerprint: 7 }), () => put({ ...bare, fingerprint: { ...fingerprint, hash: `${fingerprint.hash}`.split('').reverse().join('') } }),
          () => tab.save({ range: 'dates', from: day(now - 3 * 86400), to: day(now - 2 * 86400) }),
          async () => { await tab.show('save'); await tab.run(`const l = $('[data-in=link]'); l.value = '${rig.origin}/archives/${A}/p${going.replace('.', '')}'; l.dispatchEvent(new Event('change', { bubbles: true })); await wait(400); $('[data-act=start]').click(); return begun();`); await tab.settle(); }]) {
          await between(); noted.push((await conv()).checkedAt); out.push(tell(await update()), left(await update()));
        }
        return [!!fingerprint && out.length === 10 && out.every((x) => x === true || (x.files && x.files.length === 1)) && !noted.some(Boolean), { out, noted }];
      });
      await step('11. after Import everything the next update writes a file: the last save here can be a later one than the file knows', async () => {
        await tab.show('settings'); await tab.run(`await hush(); $('[data-act=s-backup]').click(); return true;`); await tab.until('/records to/.test(said())', 'the export');
        const items = JSON.parse(readFileSync(path.join(rig.folder, rig.files().find((x) => x.startsWith('chatexport-everything_'))), 'utf8')).items;
        const said = await tab.importJson('s-restore', { format: 'chat-export-everything', format_version: 1, exported_at: new Date().toISOString(), items });
        const back = await conv(), was = Object.fromEntries(items)[`${SAM}conv:${A}`], [one, two] = [await update(), await update()];
        return [/^ ?Put back/.test(said) && !!was.fingerprint && !!back.lastLatestTs && back.lastLatestTs === was.lastLatestTs && same(back.saved, was.saved) && wroteOne(one) && left(two), { said, back, was, one: tell(one), two: tell(two) }];
      });
      await step('12. when the last merge does not have what was saved, a file is written, whether or not the panel is asked to save it again', async () => {
        const { saved } = await conv(), short = [[saved[0][0], ago(2.5)]], restore = path.join(rig.ext, 'restore-watchlist.json');
        writeFileSync(restore, JSON.stringify({ format: 'chat-export-watchlist', format_version: 1, exported_at: new Date(Date.now() + 600000).toISOString(), items: [{ channel: A, label: '#eng', attachments: 'none', saved: short, from: short[0][0], lastLatestTs: short[0][1], accounts: ['T0MOCK/U01SELF'], threads: {}, missing_threads: {} }] }));
        try {
          await sleep(5100); await tab.show('save'); await tab.show('watch'); await tab.until(`!!$('[data-archive]')`, 'the panel to compare with the archive');
          const one = await update();
          await tab.run(`$('[data-act=arch-use]').click(); return true;`); await tab.until('/saves them again/.test(said())', 'the answer');
          const back = await conv(), two = await update();
          return [wroteOne(one) && back.lastLatestTs === ago(2.5) && !back.fingerprint && wroteOne(two) && two.wrote[0].messages.some((m) => m.ts === newest), { one: tell(one), back, two: tell(two) }];
        } finally { rmSync(restore, { force: true }); inIt = ''; }
      });
      await step('13. merged, the files hold all that they would hold with one from every update, marks for deleted messages included', async () => {
        // Whatever an update leaves out is written after all, to a folder of its own, and the records are put back as they were
        const extra = path.join(rig.profile, 'extra'), kept = [], T = [ago(8), ago(7), ago(5)];
        mkdirSync(extra, { recursive: true });
        await post(T[0], 'first', {}, B); await post(T[1], 'second', {}, B); await post(T[2], 'a question', {}, B); await post(ago(4.9), 'an answer', { thread_ts: T[2] }, B);
        await begin([W(B)]);
        const [first] = rig.files(), row = [];
        for (const turn of [null, () => post(ago(0.0003), 'news', {}, B), () => change(T[0], { text: 'first, put right' }, B), () => change(T[0], { reaction: 'tada' }, B), () => change(T[1], { gone: true }, B),
          () => post(ago(0.0002), 'a late answer', { thread_ts: T[2] }, B), () => change(ago(4.9), { gone: true }, B), () => rig.mock('/mock/rename', { channel: B, name: 'random-2' }), () => change(ago(0.0003), { gone: true }, B)]) {
          if (turn) { await turn(); row.push((await update()).files.length); }
          row.push((await update()).files.length);
          const was = Object.fromEntries(Object.entries(await rig.store()).filter(([k]) => /^o:/.test(k)));
          await rig.put({ [`${SAM}conv:${B}`]: { ...was[`${SAM}conv:${B}`], fingerprint: null } });
          for (const f of (await update()).files) { renameSync(path.join(rig.folder, f), path.join(extra, f)); kept.push(f); }
          await rig.put(was);
        }
        const read = (name) => {
          const { restore, said } = rig.merge(path.join(rig.profile, name), '--markdown'), at = path.join(rig.profile, name), json = (...f) => JSON.parse(readFileSync(path.join(at, ...f), 'utf8'));
          const dir = readdirSync(path.join(at, 'conversations')).find((x) => x.endsWith(`_${B}`)), { messages, info_as_of, ...about } = json('conversations', dir, 'messages.json'), names = json('directory.json');
          const isGone = (m) => m.not_seen_in.map((n) => n.at).sort().at(-1) > m.last_seen_at;
          return { said, gone: Object.keys(messages).filter((ts) => isGone(messages[ts])).sort(), all: { about, messages: Object.entries(messages).map(([ts, m]) => [ts, m.msg, m.kind, m.thread_ts, m.versions.map((v) => v.msg), isGone(m), m.local_files]),
            text: readFileSync(path.join(at, 'conversations', dir, 'conversation.md'), 'utf8').replace(/\d\d:\d\d(:\d\d)?/g, ''), restore: restore.items.map(({ lastSavedAt, ...i }) => i),
            names: ['users', 'bots', 'conversations'].map((g) => Object.entries(names[g]).map(([id, n]) => [id, { ...n.current, as_of: 0, looked_up_at: 0 }, n.names_seen.map(({ first_seen, last_seen, ...x }) => x)])) } };
        };
        const files = rig.files().length, less = read('as it is'); kept.forEach((f) => copyFileSync(path.join(extra, f), path.join(rig.folder, f)));
        const more = read('as it was'), differ = Object.keys(less.all).filter((k) => !same(less.all[k], more.all[k])), runs = (x) => (x.said.match(/^ {2}\+ /gm) || []).length;
        const gone = [T[1], ago(4.9), ago(0.0003)].sort();
        return [!!first && kept.length === 9 && same(row, [0, ...Array(8).fill([1, 0]).flat()]) && files === 9 && runs(less) === 9 && runs(more) === 18 && !differ.length && same(less.gone, gone) && same(more.gone, gone)
          && less.all.messages.find(([ts]) => ts === T[0])[4].length === 1, { row, kept: kept.length, files, runs: [runs(less), runs(more)], differ, gone: [less.gone, more.gone, gone], what: differ.map((k) => [plain(less.all[k]).slice(0, 200), plain(more.all[k]).slice(0, 200)]) }];
      });
    } finally { await rig.stop(); }
  },

  // ------------------------------------------------------------ files that went astray, before an update that finds nothing new
  // More is on the disk or less is in the archive than the records say. The update reads just what the last save on record had
  async astray(check) {
    const rig = await startRig(PORT), step = stepper(check);
    const A = 'C0ENGBE', B = 'C0RANDOM', now = Math.floor(Date.now() / 1000), ago = (days) => `${now - Math.round(days * 86400)}.000100`;
    const old = ago(30), usual = ago(4), restore = path.join(rig.ext, 'restore-watchlist.json');
    let tab;
    const post = (ts, text, more = {}) => rig.mock('/mock/post', { channel: A, ts, text, ...more });
    const change = (ts, what) => rig.mock('/mock/change', { channel: A, ts, ...what });
    const open = async (c = A) => { if (tab) await tab.close(); tab = await rig.open(`/client/T0MOCK/${c}`); };
    // Nothing on record but the watch list, and everything in the conversation saved by hand
    const begin = async () => {
      if (tab) { await tab.close(); tab = null; }
      await rig.mock('/mock/fault', {}); rmSync(rig.folder, { recursive: true, force: true }); rmSync(restore, { force: true });
      await afresh(rig, { [`${SAM}watch`]: [W(A)] });
      await open(); await tab.save({ range: 'all' });
    };
    // From here on, one download with a name like this fails, as on a full disk
    const refuse = (like) => rig.inWorker(`(() => { const real = chrome.downloads.download.bind(chrome.downloads);
      chrome.downloads.download = async (o) => { if (!/${like}/.test(o.filename)) return real(o); chrome.downloads.download = real; throw new Error('download interrupted: FILE_NO_SPACE'); }; return true; })()`);
    const press = async () => { await tab.show('watch'); await tab.run(`window.confirm = () => true; $('[data-act=update-all]').click(); return begun();`); };
    const update = async () => { const had = rig.files(), u = await tab.update(), rows = await tab.run(`return $$('[data-pane=watch] [data-bitem]').map((x) => x.dataset.bitem + ':' + x.dataset.state).join();`); return { rows, text: u.text.slice(0, 260), files: rig.files().filter((f) => !had.includes(f)) }; };
    const wroteOne = (u) => u.files.length === 1 && u.rows === `${A}:saved`, wroteNone = (u) => !u.files.length && u.rows === `${A}:same`;
    // Merges the save folder, puts the restore file where merge.py does, and gives the messages of the conversation
    const merged = (name) => {
      const at = path.join(rig.profile, name), { restore: list } = rig.merge(at), dir = readdirSync(path.join(at, 'conversations')).find((x) => x.endsWith(`_${A}`));
      writeFileSync(restore, JSON.stringify(list));
      return JSON.parse(readFileSync(path.join(at, 'conversations', dir, 'messages.json'), 'utf8')).messages;
    };
    // Merges in a later second than the last save, and lets the Watch list tab read what the merge had
    const merge = async (name) => {
      await sleep(1000 - (Date.now() % 1000));
      const messages = merged(name);
      await tab.show('save');
      await tab.run(`const rt = chrome.runtime, real = window.__send = window.__send || rt.sendMessage.bind(rt); window.__read = 0;
        rt.sendMessage = async (q) => { const r = await real(q); if (q.op === 'restore' && r && r.value) window.__read = 1; return r; }; return true;`);
      await tab.show('watch'); await tab.until('window.__read', 'the panel to read what the merge had');
      return messages;
    };
    // The archive lacks a period of the last save's own. The panel asks about it, and as long as nobody answers, updates write
    const askedThenFine = async (name) => {
      await merge(name); await tab.until(`!!$('[data-archive]')`, 'the panel to say what is not in the archive');
      const held = await update(); await merge(name); await tab.until(`!!$('[data-archive]')`, 'the panel to say it again');
      await tab.run(`$('[data-act=arch-keep]').click(); return true;`); await tab.until('/Left as they are/.test(said())', 'the answer');
      return [held, await update()];
    };
    const isGone = (m) => !!m && m.not_seen_in.map((x) => x.at).sort().at(-1) > m.last_seen_at;
    const waitFor = async (get, what) => { for (const end = Date.now() + 30000; Date.now() < end; await sleep(100)) if (await get()) return; throw new Error(`timed out waiting for ${what}`); };

    try {
      await post(old, 'an old question'); await post(ago(6), 'an answer, weeks later', { thread_ts: old }); await post(usual, 'a plain message'); await post(ago(0.02), 'the newest message');
      await open(); // the rig puts its settings in with the first tab

      await step('1. a file that was written and never came on record counts: when what it had is deleted, the next update writes a file, and the merge marks it', async () => {
        const out = [];
        for (const how of ['tab closed', 'extension loaded again']) {
          await begin();
          const M = ago(0.01 - out.length / 1000), name = `astray-${out.length}`;
          await post(M, 'saved, and then deleted');
          if (how === 'tab closed') { // the file is on the disk, and the tab goes before the records are stored
            await tab.run(`const area = chrome.storage.local, real = area.set.bind(area); area.set = (x) => (Object.keys(x).some((k) => /:history$/.test(k)) ? (window.__cut = true, new Promise(() => {})) : real(x)); return true;`);
            await press(); await tab.until('window.__cut', 'the file to be written');
          } else { // the old panel can store nothing any more, and saves what it holds as an ordinary download
            await refuse('chatexport-batch_'); await press(); await tab.until(`!!$('[data-act=b-again]')`, 'the update to fail to save');
            await tab.reloadExtension(); await waitFor(() => tab.inOld(`return !!$('[data-act=lost-save]');`), 'the old panel to notice');
            await tab.mouse(...await tab.inOld(`const b = $('[data-act=lost-save]'); b.scrollIntoView({ block: 'center' }); const r = b.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2];`));
            const there = () => readdirSync(rig.downloads).filter((f) => /^chatexport-batch_.*\.zip$/.test(f));
            await waitFor(async () => there().length && !await rig.inWorker(`chrome.downloads.search({ state: 'in_progress' }).then((l) => l.length)`), 'the file from the old panel');
            there().forEach((f) => renameSync(path.join(rig.downloads, f), path.join(rig.folder, f)));
          }
          const first = merged(name)[M];
          await change(M, { gone: true }); await open();
          const u = await update(), then = merged(name)[M];
          out.push({ how, right: !!first && !isGone(first) && wroteOne(u) && isGone(then) && wroteNone(await update()), first: !!first, u, marked: isGone(then) });
        }
        return [out.length === 2 && out.every((x) => x.right), out];
      });
      await step('2. the card and the screen reader say that no file was saved only when none was: not when the other conversation saved its new messages and then failed', async () => {
        const out = [];
        for (const batchZip of [true, false]) {
          await begin();
          await rig.put({ settings: { delayMs: 5, jitter: 0, batchZip }, [`${SAM}watch`]: [W(A), W(B)] });
          await open(B); // two saves with days between them, so the update saves what is new and then fills that gap
          await tab.save({ range: 'dates', from: day(now - 45 * 86400), to: day(now - 35 * 86400) });
          await tab.run(`const l = $('[data-in=to]'); l.value = ''; l.dispatchEvent(new Event('change', { bubbles: true })); await wait(300); return true;`);
          await tab.save({ range: 'dates', from: day(now - 5 * 86400) });
          const { saved } = (await rig.store())[`${SAM}conv:${B}`];
          merged(`both-${out.length}`);
          await rig.mock('/mock/fault', { method: 'conversations.history', match: { latest: saved[1][0] }, kind: 'error', code: 'fatal_error', times: -1 });
          const u = await update(), said = await tab.run(`return [$('[data-batch-body]').textContent, root().querySelector('.said').textContent];`);
          out.push({ right: saved.length === 2 && u.files.length === 1 && u.rows === `${A}:same,${B}:failed` && said.every((x) => /Nothing new in 1 conversation\. No file was saved for it\./.test(x)), batchZip, u, said });
        }
        return [out.length === 2 && out.every((x) => x.right), out];
      });
      await step('3. a file that is saved late does not speak for a save made after it was collected: what that save had and Slack no longer has is marked', async () => {
        await begin();
        const R = ago(0.004);
        await post(ago(0.008), 'new in the update');
        await refuse('chatexport-batch_'); await press(); await tab.until(`!!$('[data-act=b-again]')`, 'the update to fail to save');
        await post(R, 'a reply in the old thread', { thread_ts: old });
        await tab.save({ range: 'since_last', finish: false }); await tab.run(`$('[data-est=continue]').click(); return true;`); // while the update is held, settle() would wait for ever
        await tab.until('/Saved \\d+ messages/.test(said())', 'the save by hand');
        const byHand = Object.values(rig.captures().at(-1).threads).flat().some((m) => m.ts === R);
        await change(R, { gone: true });
        await tab.show('watch'); await tab.run(`$('[data-act=b-again]').click(); return true;`); await tab.until(`!!$('[data-act=b-close]')`, 'the file to be saved again');
        const first = merged('late')[R], u = await update(), then = merged('late')[R];
        return [byHand && !!first && !isGone(first) && wroteOne(u) && isGone(then) && wroteNone(await update()), { byHand, first: !!first, u, marked: isGone(then) }];
      });
      await step('4. when the last merge does not have the last save, its changes are written again until one has, also when they are only an edit or a reply', async () => {
        const out = [], R = ago(0.003);
        for (const [what, turn, has] of [['nothing', null, () => true], ['an edit', () => change(usual, { text: 'a plain message, put right' }), (m) => /put right/.test(m[usual].msg.text)],
          ['a reply in an old thread', () => post(R, 'only a reply is new', { thread_ts: old }), (m) => !!m[R]]]) {
          await begin();
          const name = `lost-${out.length}`; merged(name);
          const row = [];
          if (turn) { await turn(); const u = await update(); row.push(wroteOne(u)); u.files.forEach((f) => rmSync(path.join(rig.folder, f))); }
          const without = await merge(name), asked = await tab.run(`return !!$('[data-archive]');`), us = [await update(), await update()];
          const after = await merge(name); us.push(await update());
          out.push({ what, right: row.every(Boolean) && !asked && (turn ? !has(without) && us.slice(0, 2).every(wroteOne) : us.slice(0, 2).every(wroteNone)) && has(after) && wroteNone(us[2]), row, asked, had: has(without), has: has(after), us });
        }
        return [out.length === 3 && out.every((x) => x.right), out.filter((x) => !x.right).map((x) => ({ ...x, us: x.us.map((u) => u.rows) }))];
      });
      await step('5. when Slack has nothing left of what an update reads, that is one file too, and none after it was merged', async () => {
        await begin(); await rig.put({ settings: { delayMs: 5, jitter: 0, recheckDays: 0 } }); await open(); // it reads from the newest message on, and nothing before it
        const last = rig.captures().at(-1).messages.at(-1).ts;
        await merge('empty'); await change(last, { gone: true });
        const one = await update(), empty = !rig.captures().at(-1).messages.length;
        const then = (await merge('empty'))[last], two = await update(), three = await update();
        return [empty && wroteOne(one) && isGone(then) && wroteNone(two) && wroteNone(three), { empty, us: [one, two, three].map((u) => [u.rows, u.files.length]), marked: isGone(then) }];
      });
      await step('6. without a list from the last merge every update writes its file: nothing says that the last one arrived', async () => {
        await begin(); merged('none'); rmSync(restore, { force: true });
        const M = ago(0.0025); await post(M, 'in a file that is lost');
        const lost = await update(); lost.files.forEach((f) => rmSync(path.join(rig.folder, f)));
        const u = await update(), has = !!merged('none')[M], [held, then] = await askedThenFine('none');
        return [wroteOne(lost) && wroteOne(u) && has && wroteOne(held) && wroteNone(then), { lost, u, has, held, then }];
      });
      await step('7. an archive that has the conversation only from somebody else does not have the last save of this person', async () => {
        await begin(); rig.files().forEach((f) => rmSync(path.join(rig.folder, f)));
        await open(`${A}?as=bea`); await tab.save({ range: 'dates', from: '2020-01-01', to: day(now - 20 * 86400) });
        const before = merged('theirs'), items = JSON.parse(readFileSync(restore, 'utf8')).items; await open();
        const u = await update(), after = merged('theirs'), [held, then] = await askedThenFine('theirs');
        return [items.length === 1 && same(items[0].accounts, ['T0MOCK/U01BBB']) && !before[usual] && wroteOne(u) && !!after[usual] && wroteOne(held) && wroteNone(then), { accounts: items.map((i) => i.accounts), u, has: !!after[usual], held, then }];
      });
      await step('8. a save of somebody else that is newer in the archive can bring back an old text or take a mark away: the next update puts it right', async () => {
        const out = [], spare = ago(3);
        for (const [what, turn, right] of [['a deletion', () => change(spare, { gone: true }), (m) => isGone(m[spare])], ['an edit', () => change(usual, { text: 'put right again' }), (m) => m[usual].msg.text === 'put right again']]) {
          await post(spare, 'one more'); await begin();
          const bea = await rig.open(`/client/T0MOCK/${A}?as=bea`);
          await bea.save({ range: 'all', finish: false }); // it has read the messages, and waits for a go-ahead
          await turn(); await open();
          const name = `newer-${out.length}`, one = await update(), first = right(merged(name));
          await bea.settle(); await bea.close(); await open();
          const second = right(merged(name)), two = await update(), third = right(merged(name)), three = await update();
          out.push({ what, right: wroteOne(one) && first && !second && wroteOne(two) && third && wroteNone(three), marks: [first, second, third], us: [one, two, three].map((u) => u.rows) });
        }
        return [out.length === 2 && out.every((x) => x.right), out];
      });
      await step('9. an update that is saved late does not speak for one in another tab that never came on record', async () => {
        await begin(); const M = ago(0.0015);
        await post(ago(0.002), 'new in the first update');
        await refuse('chatexport-batch_'); await press(); await tab.until(`!!$('[data-act=b-again]')`, 'the first update to fail to save');
        await post(M, 'new in the second'); const second = await rig.open(`/client/T0MOCK/${A}`);
        await second.run(`const area = chrome.storage.local, real = area.set.bind(area); area.set = (x) => (Object.keys(x).some((k) => /:history$/.test(k)) ? (window.__cut = true, new Promise(() => {})) : real(x)); return true;`);
        await second.show('watch'); await second.run(`window.confirm = () => true; $('[data-act=update-all]').click(); return begun();`);
        await second.until('window.__cut', 'the second file'); await second.close(); await sleep(500);
        await tab.run(`$('[data-act=b-again]').click(); return true;`); await tab.until(`!!$('[data-act=b-close]')`, 'the first file');
        const first = merged('two')[M]; await change(M, { gone: true }); await open();
        const u = await update(), then = merged('two')[M];
        return [!!first && !isGone(first) && wroteOne(u) && isGone(then) && wroteNone(await update()), { first: !!first, u, marked: isGone(then) }];
      });
      await step('10. with a clock that is behind, a message that was saved and deleted in the time between is still marked', async () => {
        await begin(); const M = `${Math.floor(Date.now() / 1000) + 25}.000100`; // Slack's clock is ahead of this one
        await post(M, 'saved, and then deleted'); const one = await update(); await change(M, { gone: true });
        const two = await update(), early = Date.now() / 1000 < Number(M), first = merged('clock')[M];
        while (Date.now() / 1000 < Number(M) + 2) await sleep(300);
        const three = await update(), then = merged('clock')[M], four = await update();
        return [early && wroteOne(one) && wroteOne(two) && !!first && !isGone(first) && wroteOne(three) && isGone(then) && wroteNone(four), { early, us: [one, two, three, four].map((u) => u.rows), marked: [first, then].map(isGone) }];
      });
    } finally { await rig.stop(); }
  },

  // ------------------------------------------------------------ the names the browser writes files under
  async names(check) {
    const rig = await startRig(PORT);
    const step = stepper(check);
    const file = (name) => path.join(rig.folder, name);
    // From here on, a download whose name is like `taken` finds somebody else's file there, so the browser picks another
    // name. One whose name is like `refused` fails once, as on a full disk.
    const downloads = (taken, refused = '') => rig.inWorker(`(() => { const real = self.realDownload = self.realDownload || chrome.downloads.download.bind(chrome.downloads);
      let refused = ${JSON.stringify(refused)};
      chrome.downloads.download = async (o) => {
        if (refused && new RegExp(refused).test(o.filename)) { refused = ''; throw new Error('download interrupted: FILE_NO_SPACE'); }
        if (${JSON.stringify(taken)} && new RegExp(${JSON.stringify(taken)}).test(o.filename)) {
          const id = await real({ url: 'data:application/octet-stream,somebody%20else', filename: o.filename, conflictAction: 'overwrite', saveAs: false });
          while ((await chrome.downloads.search({ id }))[0].state !== 'complete') await new Promise((r) => setTimeout(r, 20));
        }
        return real(o);
      }; return true; })()`);
    const elses = (like) => rig.files().filter((f) => like.test(f) && readFileSync(file(f), 'utf8') === 'somebody else');
    const dropElses = (like) => elses(like).forEach((f) => rmSync(file(f)));
    let n = 0, tab;
    const fresh = async (settings = {}) => {
      if (tab) await tab.close();
      await downloads('');
      rmSync(rig.folder, { recursive: true, force: true });
      await afresh(rig, { settings: { delayMs: 5, jitter: 0, ...settings } });
      tab = await rig.open('/client/T0MOCK/C0MOCK2');
    };
    const history = async () => (await rig.store())[`${SAM}history`] || [];
    const named = (cap) => [...new Set(cap.files.map((f) => f.downloaded_as).filter(Boolean))].sort();
    const numbered = / \(1\)(\.\w+)?$/;
    // What a zip of attachments holds, what its manifest.json lists as in it and as not in it, and the numbers its README.txt gives
    const inside = (name) => JSON.parse(execFileSync(PYTHON, ['-c', `
import json, re, sys, zipfile
sys.stdout.reconfigure(encoding="utf-8")
with zipfile.ZipFile(sys.argv[1]) as z:
    m, readme = json.loads(z.read("manifest.json")), z.read("README.txt").decode("utf-8")
    print(json.dumps({"held": sorted(n for n in z.namelist() if n not in ("manifest.json", "README.txt")), "listed": sorted(f["entry"] for f in m["files"]), "counts": m["counts"],
        "rest": [[f["entry"], f["status"], f["downloaded_as"]] for f in m["not_in_zip"]], "says": [int(x) for x in re.search(r"Files in this zip: (\\d+)(?:; (\\d+) more)?", readme).groups(0)], "rows": sorted(n for n in z.namelist() if n + "\\n" in readme)}))`, file(name)], { encoding: 'utf8' }));
    // merge.py takes every file the captures say they downloaded
    const merged = () => {
      const archive = path.join(rig.profile, `names-${++n}`), { said } = rig.merge(archive);
      const held = readdirSync(archive, { recursive: true }).filter((f) => /[\\/]attachments[\\/]/.test(f)).length;
      const want = new Set(rig.captures().flatMap((c) => c.files.filter((f) => f.status === 'downloaded').map((f) => f.file_id))).size;
      return { ok: want > 0 && held === want && !/left alone|could not copy/.test(said), held, want };
    };
    try {
      await rig.open('/client/T0MOCK/C0MOCK2').then((t) => t.close()); // the rig puts its settings in with the first tab
      await step('1. a capture names its zip, and the history both files, as the browser wrote them when the names were taken', async () => {
        await fresh();
        await downloads('chatexport');
        const said = await tab.save({ attachments: 'all' });
        dropElses(/\.json$/);
        const [cap] = rig.captures(), [h] = await history(), zips = named(cap), disk = rig.files(), m = merged();
        return [zips.length === 1 && numbered.test(zips[0]) && numbered.test(h.file) && [...zips, h.file].every((f) => disk.includes(f))
          && same(h.attachments, zips) && said.includes(h.file) && m.ok, { zips, file: h.file, attachments: h.attachments, disk, said, m }];
      });
      await step('2. the same for attachments saved one by one', async () => {
        await fresh({ zipAttachments: false });
        await downloads('chatexport-file_');
        await tab.save({ attachments: 'all' });
        const [cap] = rig.captures(), [h] = await history(), names = named(cap), disk = rig.files(), theirs = elses(/./), m = merged();
        return [names.length > 1 && names.every((f) => numbered.test(f) && disk.includes(f) && !theirs.includes(f)) && same([...h.attachments].sort(), names) && m.ok, { names, attachments: h.attachments, m }];
      });
      await step('3. the one file of a watch-list update is on record under the name it has', async () => {
        await fresh();
        await rig.put({ [`${SAM}watch`]: [{ ...W('C0MOCK2'), attachments: 'all' }] });
        await downloads('chatexport-batch_');
        const u = await tab.update();
        dropElses(/\.zip$/);
        const [h] = await history(), m = merged();
        return [numbered.test(h.batch || '') && rig.files().includes(h.batch) && u.text.includes(h.batch) && m.ok, { batch: h.batch, disk: rig.files(), m }];
      });
      await step('4. the name comes back also when the browser stopped the worker before it could answer', async () => {
        await fresh();
        await downloads('chatexport');
        await tab.run(`const rt = chrome.runtime, real = rt.sendMessage.bind(rt); window.__lost = 0;
          rt.sendMessage = (m) => { if (m.op !== 'download') return real(m); window.__lost++; real(m); return Promise.resolve(undefined); }; return true;`);
        await tab.save({ attachments: 'all' });
        const lost = await tab.run('return window.__lost;');
        dropElses(/\.json$/);
        const [cap] = rig.captures(), [h] = await history(), zips = named(cap), disk = rig.files();
        return [lost === 2 && zips.length === 1 && numbered.test(zips[0]) && numbered.test(h.file) && [...zips, h.file].every((f) => disk.includes(f)), { lost, zips, file: h.file, disk }];
      });
      await step('5. a zip that was written before the capture file failed is named as it is when the save is resumed', async () => {
        await fresh();
        await downloads('chatexport-files_', 'chatexport_');
        const first = await tab.save({ attachments: 'all' });
        await tab.run(`await hush(); $('.body:not(.hidden) [data-act=resume]').click(); return begun();`);
        await tab.settle();
        const [cap] = rig.captures(), zips = named(cap), disk = rig.files(), m = merged();
        return [/was not saved/.test(first) && zips.length === 1 && numbered.test(zips[0]) && disk.includes(zips[0]) && disk.filter((f) => /\.zip$/.test(f)).length === 2 && m.ok, { first, zips, disk, m }];
      });
      await step('6. a resumed save that writes a second zip of the same name says which file is in which', async () => {
        await fresh();
        await downloads('', 'chatexport_');
        await rig.mock('/mock/fault', { method: 'files', kind: 'error', code: 500 }); // one attachment fails, the first time
        await tab.save({ attachments: 'all' });
        await tab.run(`await hush(); $('.body:not(.hidden) [data-act=resume]').click(); return begun();`);
        await tab.settle();
        const [cap] = rig.captures(), zips = named(cap), disk = rig.files(), [h] = await history(), m = merged();
        const [first, second] = [...zips].sort((a, b) => numbered.test(a) - numbered.test(b)), is = [first, second].map(inside), all = is.flatMap((z) => z.held).length;
        const honest = is.every((z) => z.held.length && same(z.listed, z.held) && same(z.rows, z.held) && z.counts.files_in_zip === z.held.length && z.counts.files_not_in_zip === z.rest.length && same(z.says, [z.held.length, z.rest.length]));
        // The second names the zip that has each of the others. The first was written when the one that failed was in none
        const named2 = same(is[1].rest.filter(([, s]) => s === 'downloaded').map(([e]) => e).sort(), is[0].held) && is[1].rest.every(([, s, z]) => s !== 'downloaded' || z === first) && is[0].rest.some(([, s]) => /^failed/.test(s));
        return [zips.length === 2 && zips.some((z) => numbered.test(z)) && zips.every((z) => disk.includes(z)) && same([...h.attachments].sort(), zips) && m.ok && all === m.want && honest && named2, { zips, disk, attachments: h.attachments, m, honest, named2, is }];
      });
      await step('7. an export is on record under the name it has, and the worker gives a name without its folder', async () => {
        await downloads('chatexport-(history|everything)_');
        await tab.show('history');
        await tab.run(`await hush(); $('[data-act=h-export]').click(); return true;`);
        await tab.until(`(await chrome.storage.local.get('kv:exports'))['kv:exports']`, 'the history export to be on record');
        await tab.show('settings');
        await tab.run(`await hush(); $('[data-act=s-backup]').click(); return true;`);
        const said = await tab.until('said()', 'the export of everything');
        const exports = (await rig.store()).exports.map((e) => e.file), disk = rig.files();
        const answers = await tab.run(`const url = URL.createObjectURL(new Blob(['x']));
          return [await chrome.runtime.sendMessage({ op: 'download', url, name: 'probe.txt' }), await chrome.runtime.sendMessage({ op: 'downloaded', url })];`);
        return [exports.length === 2 && exports.every((f) => numbered.test(f) && disk.includes(f)) && said.includes(exports[0]) && answers.every((a) => a && a.name === 'probe.txt'), { exports, said, answers }];
      });
    } finally { await rig.stop(); }
  },

  // ------------------------------------------------------------ which downloads the extension's worker accepts
  async addresses(check) {
    const rig = await startRig(PORT);
    const step = stepper(check);
    const made = () => rig.inWorker('chrome.downloads.search({}).then((l) => l.length)');
    let tab;
    const ask = (msg) => tab.run(`return chrome.runtime.sendMessage(${JSON.stringify(msg)}).catch((e) => ({ threw: e.message }));`);
    const refused = (r) => !!r && r.error === 'only a file that the panel made can be saved' && !r.state;
    try {
      await step('1. what the panel asks to have saved is a file it made on Slack\'s page, and that is saved', async () => {
        await rig.open('/client/T0MOCK/C0MOCK2').then((t) => t.close()); // the rig puts its settings in with the first tab
        tab = await rig.open('/client/T0MOCK/C0MOCK2');
        await tab.run(`const rt = chrome.runtime, real = rt.sendMessage.bind(rt); window.__sent = [];
          rt.sendMessage = (m) => { if (m.url) window.__sent.push(m.url); return real(m); }; return true;`);
        const said = await tab.save({ attachments: 'all' });
        const sent = await tab.run('return window.__sent;');
        return [sent.length === 2 && sent.every((u) => u.startsWith(`blob:${rig.origin}/`)) && /^Saved /.test(said), { sent, said }];
      });
      const others = async () => {
        const id = '00000000-0000-4000-8000-000000000000';
        return { 'https:': 'https://127.0.0.1:1/x.txt', 'data:': 'data:application/octet-stream,x', 'file:': 'file:///no/such/file.txt',
          'chrome-extension:': await tab.run(`return chrome.runtime.getURL('manifest.json');`), 'a blob: address of another site': `blob:http://127.0.0.1:1/${id}`,
          'of a site whose name only begins like Slack\'s': `blob:${rig.origin}.example.test/${id}`, 'no address': null, 'a list holding one': [`blob:${rig.origin}/${id}`] };
      };
      await step('2. any other address is refused, and nothing is downloaded', async () => {
        const had = await made(), files = rig.files(), wrong = [];
        for (const [what, url] of Object.entries(await others())) { const r = await ask({ op: 'download', url, name: 'other.txt' }); if (!refused(r)) wrong.push([what, r]); }
        await sleep(500);
        return [!wrong.length && await made() === had && rig.files().join() === files.join(), { wrong, downloads: (await made()) - had }];
      });
      await step('3. nor does the worker say how a download of another address ended', async () => {
        const url = 'data:application/octet-stream,somebody%20else';
        await rig.inWorker(`chrome.downloads.download({ url: ${JSON.stringify(url)}, filename: 'elses.bin' }).then(async (id) => { while ((await chrome.downloads.search({ id }))[0].state !== 'complete') await new Promise((r) => setTimeout(r, 20)); return true; })`);
        const answers = [await ask({ op: 'downloaded', url }), await ask({ op: 'downloaded', url: 'https://127.0.0.1:1/x.txt' })];
        return [answers.every(refused), answers];
      });
    } finally { await rig.stop(); }
  },

  // ------------------------------------------------------------ whose data it is, when that changes at a bad moment, and two tabs at once
  async people(check) {
    const rig = await startRig(PORT);
    const start = (items) => afresh(rig, items), step = stepper(check);
    const of = (s, who) => Object.keys(s).filter((k) => k.startsWith(who)).map((k) => k.slice(who.length)).sort();
    const run = (c) => ({ id: `run-${c}`, at: '2026-11-01T00:00:00Z', status: 'complete', channel: c, label: `#${c}`, kind: 'conversation', range: { mode: 'all' }, counts: { messages: 1 }, file: `${c}.json` });
    const T = '1700000000.000100';
    const before = { // what version 1.5.3 stored, with a save that was not finished
      watch: [W('C0MOCK1'), W('C0EXTMAPS')], history: [run('C0EXTMAPS'), run('C0MOCK1')], 'conv:C0MOCK1': { lastLatestTs: T }, 'conv:C0EXTMAPS': { lastLatestTs: T }, 'user:U01CCC': { name: 'cam', looked_up_at: '2026-11-01T00:00:00Z' },
      checkpoint: { captureId: 'an-old-save', job: { kind: 'conversation', channel: 'C0RANDOM', threads: true, attachments: 'none' }, range: { mode: 'all', oldest: null, latest: null }, label: '#random', startedAt: '2026-11-01T00:00:00Z',
        sourceUrl: 'https://app.slack.com/client/T0MOCK/C0RANDOM', phase: 'scan', cursor: '1', pageTop: Number(T), messages: [{ type: 'message', ts: T, user: 'U01CCC', text: 'private' }], threads: {}, parents: [], rechecks: [], doneThreads: [],
        conversation: { id: 'C0RANDOM', name: 'random' }, members: null, users: {}, files: [], filesDone: [], counts: {}, errors: [], skipThreads: false },
    };
    try {
      let tab, s;
      await step('1. an unfinished save from an earlier version is asked about, not given to whoever comes first', async () => {
        const first = await rig.open('/client/T0MOCK/C0MOCK2?as=bea'); await first.close(); // the rig puts its settings in with the first tab
        await start(before);
        tab = await rig.open('/client/T0MOCK/C0MOCK2?as=bea');
        const asked = await tab.show('watch'), taken = of(await rig.store(), BEA).includes('checkpoint');
        await tab.run(`$('[data-act=legacy-none]').click(); await wait(600); return true;`);
        s = await rig.store();
        const hers = of(s, BEA).filter((k) => /^(checkpoint|user:U01CCC|conv:)/.test(k));
        await tab.close();
        return [/Unfinished save of #random/.test(asked) && !taken && !hers.length && s.checkpoint, { taken, hers, asked: asked.slice(0, 300) }];
      });
      await step('2. it is then offered to the next person, says from then on whose it is, and resumes', async () => {
        tab = await rig.open('/client/T0MOCK/C0MOCK2');
        await tab.show('watch');
        await tab.run(`for (const x of $$('.body:not(.hidden) [data-legacy-pick]')) if (x.checked !== (x.dataset.legacyPick === 'checkpoint')) x.click(); $('.body:not(.hidden) [data-act=legacy-mine]').click(); await wait(600); return true;`);
        const cp = (await rig.store())[`${SAM}checkpoint`], text = await tab.show('save');
        await tab.run(`await hush(); $('.body:not(.hidden) [data-act=resume]').click(); return begun();`); const said = await tab.settle();
        await tab.close();
        return [cp && cp.who && cp.who.captured_by.user_id === 'U01SELF' && /Unfinished capture/.test(text) && /Saved \d+ messages/.test(said), { who: cp && cp.who, text: text.slice(0, 200), said }];
      });
      await step('3. two tabs ask two people about the same conversation: the first answer counts', async () => {
        await start(before);
        const one = await rig.open('/client/T0MOCK/C0MOCK2'), other = await rig.open('/client/T0TIDE/C0TIDEHQ');
        await one.show('watch'); await other.show('watch');
        for (const x of [one, other]) await x.run(`$('[data-act=legacy-mine]').click(); await wait(700); return true;`);
        s = await rig.store();
        const said = await other.run('return said();');
        await one.close(); await other.close();
        return [of(s, SAM).includes('conv:C0EXTMAPS') && !of(s, TOMAS).some((k) => /^conv:/.test(k)) && !(s[`${TOMAS}watch`] || []).length && s.assigned.C0EXTMAPS === 'T0MOCK/U01SELF' && /someone else/.test(said), { tomas: of(s, TOMAS), assigned: s.assigned, said }];
      });
      await step('4. someone else signs in while old data is taken over: it goes to the person who was asked', async () => {
        await start(before);
        tab = await rig.open('/client/T0MOCK/C0MOCK2');
        await tab.show('watch');
        await tab.hold('/^conv:C0MOCK1$/', `$('[data-act=legacy-mine]').click()`);
        await tab.becomes('bea'); await tab.release(); await sleep(1200);
        s = await rig.store(); await tab.close();
        return [of(s, SAM).includes('conv:C0MOCK1') && channels(s[`${SAM}watch`]) === 'C0EXTMAPS,C0MOCK1' && !of(s, BEA).some((k) => /^(conv:|watch|history|checkpoint)/.test(k)), { sam: of(s, SAM), bea: of(s, BEA) }];
      });
      await step('5. the same during an import: nobody else’s watch list or starting point changes', async () => {
        const hers = { [`${BEA}watch`]: [W('C0SUPPORT')], [`${BEA}conv:C0GENERAL`]: { lastLatestTs: '1600000000.000100', saved: [['0', '1600000000.000100']], asked: [['0', '1600000000.000100']], leftOut: [] } };
        await start({ [`${SAM}watch`]: [W('C0MOCK1')], ...hers });
        tab = await rig.open('/client/T0MOCK/C0MOCK2');
        await tab.show('watch');
        const list = { items: [{ channel: 'C0GENERAL', label: '#general', accounts: ['T0MOCK/U01SELF'], lastLatestTs: T, saved: [['0', T]], from: '0', threads: {}, missing_threads: {} }] };
        await tab.hold('/conv:C0GENERAL$/', `const inp = $('[data-act=w-import]'), dt = new DataTransfer(); dt.items.add(new File([${JSON.stringify(JSON.stringify(list))}], 'x.json', { type: 'application/json' })); inp.files = dt.files; inp.dispatchEvent(new Event('change', { bubbles: true }))`);
        await tab.becomes('bea'); await tab.release(); await sleep(1000);
        s = await rig.store(); await tab.close();
        return [Object.entries(hers).every(([k, v]) => same(s[k], v)) && channels(s[`${SAM}watch`]) === 'C0GENERAL,C0MOCK1' && s[`${SAM}conv:C0GENERAL`].lastLatestTs === T, { watch: channels(s[`${BEA}watch`]), bea: s[`${BEA}conv:C0GENERAL`], sam: channels(s[`${SAM}watch`]) }];
      });
      await step('6. a name that was being looked up is kept for the person who saw it', async () => {
        await start({});
        tab = await rig.open('/client/T0MOCK/C0MOCK2');
        await tab.show('save');
        await tab.hold('/:user:/', `history.pushState(null, '', '/client/T0MOCK/D0MOCKIM')`);
        await tab.run(`history.pushState(null, '', '/client/T0MOCK/C0MOCK2'); await wait(1300); return true;`); // so that the other person has no reason to look it up
        await tab.becomes('bea'); await tab.release(); await sleep(1000);
        s = await rig.store(); await tab.close();
        return [!of(s, BEA).includes('conv-name:D0MOCKIM') && of(s, SAM).includes('conv-name:D0MOCKIM'), { bea: of(s, BEA), sam: of(s, SAM) }];
      });
      await step('7. the tab moved to another workspace during a save: the panel follows once the save is done', async () => {
        await start({});
        tab = await rig.open('/client/T0MOCK/C0MOCK2?teams=both');
        await tab.save({ range: 'all', finish: false });
        await tab.run(`history.pushState(null, '', '/client/T0TIDE/C0TIDEHQ'); await wait(1500); return true;`);
        await tab.settle();
        await tab.until(`/tomas/.test($('[data-id=who]').textContent)`, 'the panel to follow', 6000).catch(() => {});
        const who = await tab.who(), c = rig.captures().at(-1).capture;
        await tab.close();
        return [/tomas/.test(who) && c.captured_by.user_id === 'U01SELF', { who, by: c.captured_by }];
      });
      await step('8. Undo does not outlive the person who removed something', async () => {
        await start({ [`${SAM}watch`]: [W('C0MOCK1')], [`${BEA}watch`]: [W('C0SUPPORT')] });
        tab = await rig.open('/client/T0MOCK/C0MOCK2');
        await tab.show('watch');
        await tab.run(`$('[data-wdel=C0MOCK1]').click(); await wait(500); return true;`);
        await tab.becomes('bea'); await tab.show('watch');
        const undo = await tab.run(`const b = $('.body:not(.hidden) [data-act=flash-act]'); if (b) { b.click(); await wait(500); } return !!b;`);
        s = await rig.store(); await tab.close();
        return [!undo && channels(s[`${BEA}watch`]) === 'C0SUPPORT', { undo, bea: channels(s[`${BEA}watch`]) }];
      });

      // -------- two tabs of one person, who has one unfinished save
      const G = 'C0GENERAL', R = 'C0RANDOM', unfinished = async (who = SAM) => (await rig.store())[`${who}checkpoint`];
      const holes = { lastLatestTs: '1750000000.000100', lastSavedAt: '2026-11-01T00:00:00Z', saved: [['0', T], ['1750000000.000000', '1750000000.000100']], asked: [['0', '1750000000.000100']], leftOut: [] };
      const watching = { [`${SAM}watch`]: [W(R)], [`${SAM}conv:${R}`]: holes };
      // The last heartbeat is this many seconds old and no other comes, as from a tab in the background whose timers hardly run
      const aged = (t, s) => t.pageSays(`(() => { const l = JSON.parse(localStorage.getItem('chatexport:lock')); l.t = Date.now() - ${s} * 1000; localStorage.setItem('chatexport:lock', JSON.stringify(l)); return true; })()`);
      const quiet = async (t) => { await t.run('Storage.prototype.setItem = () => {}; return true;'); await aged(t, 60); };
      // The panel looks once a second what other tabs do. A blind one has not looked since the other tab began
      const blind = (t, on = true) => t.run(`window.__query = window.__query || navigator.locks.query.bind(navigator.locks); navigator.locks.query = ${on} ? async () => ({ held: [], pending: [] }) : window.__query; return true;`);
      // Presses something, and gives what it asked and what it answered
      const tryIt = async (t, name, code) => {
        await t.show(name);
        await t.run(`await hush(); window.__asked = []; window.confirm = (q) => { window.__asked.push(q); return true; }; ${code}; for (let k = 0; k < 300 && !said() && !window.__chatExport.isRunning(); k++) await wait(50); return true;`);
        return t.run('return { said: said(), asked: window.__asked, runs: window.__chatExport.isRunning() };');
      };
      const click = (q) => `const b = $('.body:not(.hidden) ${q}'); if (!b) throw new Error('there is no ${q}'); b.click()`;
      // Presses it and waits for the run to begin
      const go = (t, act) => t.show('save').then(() => t.run(`window.confirm = () => true; await hush(); ${click(`[data-act=${act}]`)}; return begun();`));
      let a, b;
      const closed = async (...tabs) => { for (const t of tabs) if (t) await t.close().catch(() => {}); };
      const saving = async () => {
        await closed(a, b); await start(watching);
        const t = await rig.open(`/client/T0MOCK/${G}`);
        await t.save({ range: 'all', finish: false }); await quiet(t);
        return t;
      };
      const BUSY = /Another Slack tab is saving #general now\. Wait until it is done/;

      await step('9. while one tab saves, another one does not offer that save as unfinished, and offers it once the first tab is gone', async () => {
        a = await saving(); b = await rig.open(`/client/T0MOCK/${R}`);
        const during = await b.show('save');
        await aged(a, 0); await a.close(); // its heartbeat is a fresh one, and does not count: the browser says that the tab has gone
        const after = await b.until(`/Unfinished capture[^]*#general/.test(text()) && text()`, 'the unfinished save to be offered', 30000);
        return [!/Unfinished capture/.test(during) && /running in another Slack tab/.test(during) && !/running in another Slack tab/.test(after), { during: during.slice(0, 200), after: after.slice(0, 200) }];
      });
      await step('10. and Resume then finishes it there, in a file with an ID of its own', async () => {
        const had = await unfinished(), n = rig.files().length;
        await b.run(`${click('[data-act=resume]')}; return begun();`);
        const said = await b.settle(), file = rig.captures().at(-1), truth = await rig.mock(`/mock/truth?channel=${G}`);
        await b.close();
        return [had.phase !== 'lookup' && /Saved \d+ messages/.test(said) && rig.files().length === n + 1 && file.capture.target.channel === G && file.capture.status === 'complete' && file.capture.id !== had.captureId && truth.messages.every((x) => file.messages.some((m) => m.ts === x)) && !await unfinished(), said];
      });
      const everything = (items) => ({ format: 'chat-export-everything', format_version: 1, exported_at: new Date().toISOString(), items });
      await step('11. nothing in another tab discards, resumes or replaces a save that is under way, and it says why', async () => {
        a = await saving(); b = await rig.open(`/client/T0MOCK/${R}`); await blind(b); await b.until(`!!$('[data-act=discard]')`, 'the offer to be on the screen');
        const had = await unfinished(), out = {};
        for (const [what, name, code] of [['Discard', 'save', click('[data-act=discard]')], ['Resume', 'save', click('[data-act=resume]')], ['Save what was collected', 'save', click('[data-act=save-collected]')],
          ['a save by hand', 'save', click('[data-act=start]')], ['Save this', 'save', click('[data-gap="0"]')], ['Update all', 'watch', click('[data-act=update-all]')],
          ['one conversation', 'watch', click(`[data-wsave=${R}]`)], ['Get them', 'watch', click(`[data-wget=${R}]`)]]) {
          const r = await tryIt(b, name, code).catch((e) => ({ said: e.message, asked: [] }));
          if (!BUSY.test(r.said) || r.asked.length || r.runs || !same(await unfinished(), had)) out[what] = r;
        }
        return [had.label === '#general' && !Object.keys(out).length, out];
      });
      await step('12. nor do Import everything and Forget all local data', async () => {
        await blind(b, false); await b.show('save'); await b.until(`/running in another Slack tab/.test(text())`, 'the other tab to be noticed');
        const had = await rig.store();
        const put = await b.show('settings').then(() => b.importJson('s-restore', everything([[`${SAM}checkpoint`, before.checkpoint]])));
        const gone = await tryIt(b, 'settings', click('[data-act=s-wipe]')), now = await rig.store();
        return [[put, gone.said].every((x) => /running in another Slack tab/.test(x)) && !gone.asked.length && same(now[`${SAM}checkpoint`], had[`${SAM}checkpoint`]) && same(Object.keys(now), Object.keys(had)), { put, gone }];
      });
      await step('13. the first tab finishes as if nothing had happened, and the other one can save again', async () => {
        const said = await a.settle(), file = rig.captures().at(-1);
        await b.show('save'); await b.run('await hush(); return true;'); await b.until(`!/running in another Slack tab/.test(text())`, 'the other tab to see that it is done', 30000);
        const offers = /Unfinished capture/.test(await b.show('save')), next = await b.save({ range: 'all' });
        await closed(a, b);
        return [/Saved \d+ messages/.test(said) && file.capture.target.channel === G && file.capture.status === 'complete' && !offers && /Saved \d+ messages/.test(next) && !await unfinished(), { said, offers, next }];
      });
      await step('14. a tab whose own offer is out of date does not discard what another tab left unfinished since', async () => {
        a = await saving(); await a.settle('cancel'); await a.run(`${click('[data-act=keep]')}; await wait(300); return true;`); await blind(a);
        b = await rig.open(`/client/T0MOCK/${R}`);
        await b.save({ range: 'all', finish: false }); await b.settle('cancel');
        const theirs = await unfinished(), r = await tryIt(a, 'save', click('[data-act=discard]')), text = await a.show('save'), left = await unfinished();
        await closed(a, b);
        return [theirs.job.channel === R && same(left, theirs) && !r.asked.length && /Another Slack tab has worked on this since/.test(r.said) && /Unfinished capture[^]*#random/.test(text), { r, left: left && left.label, text: text.slice(0, 200) }];
      });
      await step('15. an unfinished save that version 1.7.0 stored is offered and resumes, and so is an imported one', async () => {
        a = await saving(); const { tab: by, mark, ...old } = await unfinished(); await a.close();
        const done = [];
        for (const how of ['stored', 'imported']) {
          await start(how === 'stored' ? { [`${SAM}checkpoint`]: old } : {});
          b = await rig.open(`/client/T0MOCK/${R}`);
          if (how === 'imported') { await b.show('settings'); await b.importJson('s-restore', everything([[`${SAM}checkpoint`, old]])); }
          await b.show('save'); await b.run(`await hush(); ${click('[data-act=resume]')}; return begun();`);
          done.push([await b.settle(), rig.captures().at(-1).capture.target.channel, !!await unfinished()]);
          await b.close();
        }
        return [!!by && !!mark && done.every(([said, c, left]) => /Saved \d+ messages/.test(said) && c === G && !left), { by, done }];
      });
      await step('16. code in the page that takes the lock away makes nobody lose a save', async () => {
        a = await saving(); b = await rig.open(`/client/T0MOCK/${R}`); await blind(b); await b.until(`!!$('[data-act=discard]')`, 'the offer to be on the screen');
        const had = await unfinished();
        const took = await a.pageSays(`navigator.locks.query().then((q) => Promise.all(q.held.map((l) => navigator.locks.request(l.name, { steal: true }, () => l.name))))`);
        await sleep(300);
        const r = await tryIt(b, 'save', click('[data-act=discard]')), left = await unfinished();
        const said = await a.settle();
        await closed(a, b);
        return [took.length === 1 && BUSY.test(r.said) && same(left, had) && /Saved \d+ messages/.test(said), { took, r, said }];
      });
      await step('17. a save that is done takes away its own unfinished copy, and no other', async () => {
        a = await saving();
        const other = { ...await unfinished(), tab: 'another-tab', label: '#random' };
        await rig.inWorker(`(() => { const real = self.realDownload = chrome.downloads.download.bind(chrome.downloads); chrome.downloads.download = async (o) => { await chrome.storage.local.set(${JSON.stringify({ [`kv:${SAM}checkpoint`]: other })}); return real(o); }; return true; })()`);
        try {
          const said = await a.settle(), left = await unfinished();
          return [/Saved \d+ messages/.test(said) && same(left, other), { said, left: left && left.label }];
        } finally { await rig.inWorker('(() => { chrome.downloads.download = self.realDownload; return true; })()'); await closed(a); }
      });
      await step('18. where the browser has no such locks a heartbeat counts, also one that comes once a minute', async () => {
        await start(watching);
        const [c, d] = [await rig.open(`/client/T0MOCK/${G}`), await rig.open(`/client/T0MOCK/${R}`)];
        for (const t of [c, d]) await t.run(`Object.defineProperty(navigator, 'locks', { value: undefined, configurable: true }); return true;`);
        await c.save({ range: 'all', finish: false });
        await quiet(c);
        const had = await unfinished(), r = await tryIt(d, 'save', click('[data-act=start]')), kept = same(await unfinished(), had);
        await c.close(); await aged(d, 80);
        const offer = await d.until(`/Unfinished capture/.test(text())`, 'the unfinished save to be offered', 30000);
        await d.pageSays(`localStorage.removeItem('chatexport:lock'); true`); await d.close();
        return [BUSY.test(r.said) && !r.asked.length && kept && offer, { r, kept }];
      });
      await step('19. a tab of another account is not held back: it asks once, and each has its own unfinished save', async () => {
        a = await saving(); b = await rig.open(`/client/T0MOCK/${R}?as=bea`);
        try {
          const text = await b.show('save');
          await b.run(`await hush(); window.__asked = []; window.confirm = (q) => { window.__asked.push(q); return true; }; const r = $('input[name=range][value=all]'); r.checked = true; r.dispatchEvent(new Event('change', { bubbles: true })); $('[data-act=start]').click(); return true;`);
          await b.until(`!!$('[data-est=continue]')`, 'the estimate');
          const both = [(await unfinished()).label, (await unfinished(BEA)).label], asked = await b.run('return window.__asked;');
          const said = [await b.settle(), await a.settle()], left = [await unfinished(), await unfinished(BEA)];
          return [/for another account/.test(text) && asked.length === 1 && /another account/.test(asked[0]) && same(both, ['#general', '#random']) && said.every((x) => /Saved \d+ messages/.test(x)) && !left.some(Boolean), { text: text.slice(0, 200), asked, both, said }];
        } finally { await a.signIn('sam'); await closed(a, b); }
      });
      await step('20. an unfinished save from an earlier version is not put in the place of one that is under way', async () => {
        await start({ settings: { delayMs: 5, jitter: 0 }, checkpoint: before.checkpoint });
        b = await rig.open(`/client/T0MOCK/${R}`); a = await rig.open(`/client/T0MOCK/${G}`);
        await b.show('save'); await a.save({ range: 'all', finish: false });
        const had = await unfinished(), r = await tryIt(b, 'save', click('[data-act=legacy-mine]')), left = await unfinished(), s = await rig.store();
        await a.settle(); const again = await tryIt(b, 'save', click('[data-act=legacy-mine]')), mine = await unfinished();
        await closed(a, b);
        return [BUSY.test(r.said) && same(left, had) && !s.assigned && /unfinished save/.test(again.said) && mine && mine.label === '#random', { r, again, mine: mine && mine.label }];
      });
      await step('21. an update holds the other tabs back between its conversations too, and no longer than it runs', async () => {
        await closed(a, b); await start({ settings: { delayMs: 5, jitter: 0, confirmMinutes: -1 }, [`${SAM}watch`]: [W(R), W(G)] });
        a = await rig.open(`/client/T0MOCK/${G}`); b = await rig.open(`/client/T0MOCK/${R}`);
        await a.show('watch'); await a.run(`window.confirm = () => true; ${click('[data-act=update-all]')}; return begun();`);
        const second = await a.until(`(() => { const c = $('[data-est=continue]'); if (!c) return false; if ($$('[data-bitem]')[1].dataset.state === 'running') return true; c.click(); return false; })()`, 'the second conversation');
        const r = await tryIt(b, 'watch', click('[data-act=update-all]'));
        await a.until(`(() => { const c = $('[data-est=continue]'); if (c) c.click(); return !window.__chatExport.isRunning(); })()`, 'the update to end');
        const next = await b.save({ range: 'all' }), files = rig.captures().slice(-3).map((c) => c.capture.target.channel);
        await closed(a, b);
        return [second && BUSY.test(r.said) && !r.runs && same(files, [R, G, R]) && /Saved \d+ messages/.test(next), { r, files, next }];
      });
      await step('22. a save that starts right after another tab was done keeps its own choices after Cancel', async () => {
        await closed(a, b); await start(watching);
        b = await rig.open(`/client/T0MOCK/${G}`);
        // It last saw the other tab at work, and has not looked since
        await b.run(`const query = navigator.locks.query.bind(navigator.locks); navigator.locks.query = async () => ({ held: window.__chatExport.isRunning() || window.__done ? [] : [{ name: 'chatexport:saving:T0MOCK/U01SELF' }] }); return true;`);
        await b.until(`/running in another Slack tab/.test(text())`, 'the other tab to be noticed');
        await b.save({ range: 'all', finish: false }); await b.run('window.__done = true; return true;'); await b.settle('cancel');
        await sleep(2500); // it looks again meanwhile
        const text = await b.show('save');
        await closed(b);
        return [/Cancelled\. \d+ messages collected/.test(text) && /Keep to resume later/.test(text) && !/running in another Slack tab/.test(text), text.slice(0, 200)];
      });

      // Another tab, b, stopped a save of #general. This one read it and offers it, and has not looked since
      const outOfDate = async () => {
        b = await saving(); await b.settle('cancel'); await b.run(`${click('[data-act=keep]')}; await wait(300); return true;`);
        a = await rig.open(`/client/T0MOCK/${R}`); await blind(a); await a.until(`/Unfinished capture[^]*#general/.test(text())`, 'the unfinished save to be offered');
        return unfinished();
      };
      await step('23. that also holds when the other tab wrote both, a new save or more of the same one: nothing is asked, saved or deleted, and what is stored is shown', async () => {
        const another = async () => {
          await b.run(`history.pushState(null, '', '/client/T0MOCK/${R}'); return true;`); await b.until(`/${R}/.test($('[data-pane=save]').textContent)`, 'the panel to follow');
          await b.save({ range: 'all', finish: false }); await b.settle('cancel');
        };
        const further = async () => { // stopped again in the middle of the threads
          await b.run(`const real = window.fetch; window.fetch = (u, o) => { if (/conversations\\.replies/.test(String(u))) $('[data-act=cancel]').click(); return real(u, o); }; return true;`);
          await go(b, 'resume'); await b.settle();
        };
        const out = {};
        for (const [act, since, shows] of [['discard', another, /#random/], ['resume', another, /#random/], ['save-collected', another, /#random/], ['resume', further, /#general[^]*and 1 threads/]]) {
          const first = await outOfDate(); await since();
          const theirs = await unfinished(), n = rig.files().length, r = await tryIt(a, 'save', click(`[data-act=${act}]`)), left = await unfinished();
          const text = (await a.show('save')).match(/Unfinished capture:.{0,90}/)?.[0] || '';
          if (first.tab !== theirs.tab || same(first, theirs) || !same(left, theirs) || r.runs || r.asked.length || rig.files().length !== n || !/Another Slack tab has worked on this since/.test(r.said) || !shows.test(text)) out[`${act} ${shows}`] = { r, text, theirs: theirs.label, left: left && left.label };
        }
        return [!Object.keys(out).length, out];
      });
      await step('24. when the other tab has finished or discarded it, it is not brought back, and the panel says why', async () => {
        const out = {};
        for (const [act, theirs] of [['resume', 'discard'], ['save-collected', 'discard'], ['resume', 'resume'], ['discard', 'resume']]) {
          await outOfDate(); await go(b, theirs); if (theirs === 'resume') await b.settle();
          for (let k = 0; k < 100 && await unfinished(); k++) await sleep(50);
          const gone = !await unfinished(), n = rig.files().length, r = await tryIt(a, 'save', click(`[data-act=${act}]`));
          if (!gone || r.runs || r.asked.length || await unfinished() || rig.files().length !== n || !/Another Slack tab has finished or discarded this since/.test(r.said) || /Unfinished capture/.test(await a.show('save'))) out[`${act} after ${theirs}`] = { gone, r };
        }
        return [!Object.keys(out).length, out];
      });
      // Holds the lock from the page, as another tab does, until it is let go
      const lockIn = (t) => t.pageSays(`new Promise((ok) => navigator.locks.request('chatexport:saving:T0MOCK/U01SELF', () => { ok(true); return new Promise((r) => { window.__free = r; }); }))`);
      const noticed = (t) => t.until(`/running in another Slack tab/.test(text())`, 'the other tab to be noticed');
      const letGo = async (t) => { await t.pageSays('window.__free(); true'); await t.until(`!/running in another Slack tab/.test(text())`, 'the other tab to be done'); };
      await step('25. what only this tab holds stays while another tab has the lock for a moment, and can still be saved', async () => {
        await closed(a, b); await start(watching);
        a = await rig.open(`/client/T0MOCK/${G}`);
        await a.run(`const area = chrome.storage.local, real = area.set.bind(area); window.__undo = () => { area.set = real; };
          area.set = (o) => (Object.entries(o).some(([k, v]) => /:checkpoint$/.test(k) && v && v.messages.length) ? Promise.reject(new Error('the disk is full')) : real(o)); return true;`);
        const said = await a.save({ range: 'all' }), stored = (await unfinished()).messages.length, all = (await rig.mock(`/mock/truth?channel=${G}`)).messages.length;
        const offer = async () => Number(((await a.show('save')).match(/Unfinished capture:.*? with (\d+) messages/) || [])[1]);
        await a.run('window.__undo(); return true;');
        const had = await offer();
        await blind(a); await lockIn(a); // it has not seen yet that the other one began
        const r = await tryIt(a, 'save', click('[data-act=resume]')), refused = await offer();
        await blind(a, false); await noticed(a); const during = await offer();
        await letGo(a); const after = await offer();
        await a.run(`await hush(); ${click('[data-act=save-collected]')}; return true;`);
        const saved = await a.until(`/Saved what was collected/.test(said()) && said()`, 'what was collected to be saved'), file = rig.captures().at(-1);
        await closed(a);
        return [/the disk is full/.test(said) && !stored && all > 0 && had === all && /Another Slack tab is saving now/.test(r.said) && refused === all && Number.isNaN(during) && after === all && file.messages.length === all && !await unfinished(), { said, stored, all, had, r, refused, during, after, saved, file: file.messages.length }];
      });
      await step('26. when reading it fails right after the other tab has gone, the panel looks again', async () => {
        b = await saving(); a = await rig.open(`/client/T0MOCK/${R}`);
        await a.until(`/running in another Slack tab/.test(text())`, 'the other tab to be noticed');
        await a.run(`const area = chrome.storage.local, real = area.get.bind(area); window.__failed = 0;
          area.get = (k) => (/:checkpoint$/.test(String(k)) && !window.__failed ? (window.__failed++, Promise.reject(new Error('no answer'))) : real(k)); return true;`);
        await b.close();
        const offered = await a.until(`/Unfinished capture[^]*#general/.test(text())`, 'the unfinished save to be offered', 15000), failed = await a.run('return window.__failed;');
        await closed(a);
        return [offered && failed === 1, { failed }];
      });
      await step('27. an unfinished save that is imported into the tab that made it goes on under a new ID, because the merge reads each ID once', async () => {
        a = await saving(); await a.settle('cancel'); await a.run(`${click('[data-act=keep]')}; await wait(300); return true;`);
        const old = await unfinished();
        await a.run(`await hush(); ${click('[data-act=save-collected]')}; return true;`); await a.until(`/Saved what was collected/.test(said())`, 'what was collected to be saved');
        const first = rig.captures().at(-1).capture;
        await a.show('settings'); await a.importJson('s-restore', everything([[`${SAM}checkpoint`, old]]));
        await go(a, 'resume'); const said = await a.settle(), last = rig.captures().at(-1).capture;
        await closed(a);
        return [first.id === old.captureId && first.status === 'cancelled' && /Saved \d+ messages/.test(said) && last.status === 'complete' && last.id !== first.id, { old: old.captureId, first: first.id, last: last.id, said }];
      });
      await step('28. a save that was cancelled before anything of it was stored stays on offer too, and resumes', async () => {
        await start(watching); a = await rig.open(`/client/T0MOCK/${G}`); await a.show('save'); await a.until(`/#general/.test(text())`, 'the name of the conversation');
        await rig.mock('/mock/ratelimit', {}); // Slack lets its first call wait, and that is when it is cancelled
        await a.run(`const r = $('input[name=range][value=all]'); r.checked = true; r.dispatchEvent(new Event('change', { bubbles: true })); ${click('[data-act=start]')}; return begun();`);
        await a.until(`!!$('[data-act=cancel]')`, 'the save to be on the screen'); await a.run(`$('[data-act=cancel]').click(); return true;`); await a.settle('cancel');
        const stored = await unfinished(); await lockIn(a); await noticed(a); await letGo(a);
        const text = await a.show('save'), n = (await rig.mock(`/mock/truth?channel=${G}`)).messages.length;
        await a.run(`${click('[data-act=keep]')}; await wait(300); return true;`); await go(a, 'resume'); const said = await a.settle(), file = rig.captures().at(-1);
        await closed(a);
        return [!stored && /Cancelled\. 0 messages/.test(text) && /Saved \d+ messages/.test(said) && n > 0 && file.messages.length === n && file.capture.status === 'complete' && !await unfinished(), { stored: !!stored, text: text.slice(0, 200), said }];
      });
    } finally { await rig.stop(); }
  },

  // ------------------------------------------------------------ interruptions, and evidence that is not complete
  async faults(check) {
    const rig = await startRig(PORT);
    const FAST = { delayMs: 5, jitter: 0 };
    try {
      const conv = async (c) => (await rig.store())[`${SAM}conv:${c}`];
      const truth = (c) => rig.mock(`/mock/truth?channel=${c}`);
      const post = async (c, n, from = Date.now() / 1000 - 600) => { for (let i = 0; i < n; i++) await rig.mock('/mock/post', { channel: c, ts: `${Math.floor(from) + i * 10}.000100`, text: `new ${i}` }); };
      const press = (tab, act) => tab.run(`await hush(); $('[data-act=${act}]').click(); return begun();`);

      // The tab goes away right after the last page of the history, before the panel notes that it was the last
      const lastPage = async (c, fault) => {
        const tab = await rig.open(`/client/T0MOCK/${c}`);
        await rig.follow();
        if (fault) await rig.mock('/mock/fault', { method: 'conversations.history', match: {}, kind: fault, times: -1 });
        await tab.save({ range: 'all', finish: false });
        await rig.mock('/mock/fault', {});
        const cp = (await rig.written()).map((x) => x[`${SAM}checkpoint`]).filter((x) => x && x.phase === 'scan' && x.messages.length).at(-1);
        await tab.close();
        return cp;
      };
      const resume = async (c, cp, settings) => {
        await rig.put({ [`${SAM}checkpoint`]: cp, settings: { ...FAST, ...settings } });
        const tab = await rig.open(`/client/T0MOCK/${c}`);
        await press(tab, 'resume'); await tab.settle();
        return tab;
      };
      let c = 'D0SELFDM', cp = await lastPage(c);
      await post(c, 4);
      let tab = await resume(c, cp, { maxMessages: 2, pageSize: 2 });
      let r = await conv(c), all = await truth(c);
      check('1. Resume after the last page was read does not claim messages that came since', !cp.cursor && cp.messages.length === all.messages.length - 4 && r && !skipped(rig, c, all, r).length, { r, skipped: r && skipped(rig, c, all, r) });
      await tab.close();

      c = 'D0FORMER'; cp = await lastPage(c, 'no_cursor');
      await post(c, 4);
      tab = await resume(c, cp, { maxMessages: 2, pageSize: 2 });
      r = await conv(c); all = await truth(c);
      check('2. the same for a scan that Slack cut short: still partial, and the rest is a gap', !!cp.partialReason && rig.captures().at(-1).capture.status === 'partial' && gaps(r).length === 1 && !skipped(rig, c, all, r).length, { r, skipped: skipped(rig, c, all, r) });
      await tab.close();

      // Stored by an earlier version, which had already started that scan again and read one page of new messages
      c = 'D0SLACKBOT'; cp = await lastPage(c);
      await post(c, 6);
      all = await truth(c);
      const newest = all.messages.map(Number).sort((a, b) => b - a).slice(0, 2);
      const { onePass, ...old } = cp;
      tab = await resume(c, { ...old, cursor: '2', messages: [...cp.messages, ...newest.map((t) => ({ ...cp.messages[0], ts: t.toFixed(6), text: 'new' }))] }, { maxMessages: 2, pageSize: 2 });
      r = await conv(c);
      check('3. a scan that an earlier version had started again claims nothing past its first page', r && !skipped(rig, c, all, r).length, { r, skipped: r && skipped(rig, c, all, r) });
      await tab.close();

      const step = stepper(check), ME = 'T0MOCK/U01SELF', BEAS = 'T0MOCK/U01BBB', soon = () => new Date(Date.now() + 1000).toISOString();
      const list = (items, more = {}) => ({ format: 'chat-export-watchlist', format_version: 1, exported_at: soon(), items, ...more });
      const item = (ch, saved, more = {}) => ({ channel: ch, label: `#${ch}`, attachments: 'none', saved, from: saved.length ? saved[0][0] : null, lastLatestTs: saved.length ? saved[0][1] : null, accounts: [ME], threads: {}, missing_threads: {}, ...more });
      const rec = (saved, more = {}) => ({ lastLatestTs: saved.length ? saved.at(-1)[1] : null, lastSavedAt: '2026-11-01T00:00:00Z', saved, asked: saved, leftOut: [], ...more });
      const archive = (file) => { const f = path.join(rig.ext, 'restore-watchlist.json'); if (file) writeFileSync(f, JSON.stringify(file)); else rmSync(f, { force: true }); };
      const open = async (where, name = 'watch') => { const t = await rig.open(`/client/T0MOCK/${where}`); await t.show(name); return t; };
      // Opens the watch list with this restore file in place, and gives it time to be compared
      const compare = async (where, file) => { archive(file); const t = await open(where); await sleep(1500); return [t, await t.show('watch')]; };
      const noFiles = () => rmSync(rig.folder, { recursive: true, force: true });
      const T = '1700000000.000100', FUTURE = '4102444800.000000', E = 'C0ENGBE', G = 'C0GENERAL', P = 'C0SUPPORT';

      // -------- the starting point follows what is proven
      await step('4. a starting point that the archive disproves goes back to where the proven part ends', async () => {
        noFiles(); await afresh(rig); archive(null);
        const t = (await truth(E)).messages;
        tab = await open(E);
        await tab.importJson('w-import', { items: [{ channel: E, label: '#eng-backend', lastLatestTs: t[8], lastSavedAt: '2026-11-01T00:00:00Z' }] }); // a list from an earlier version
        const guess = await conv(E);
        await tab.close(); [tab] = await compare(E, list([item(E, [['0', t[4]]])]));
        const learnt = await conv(E);
        await tab.update(); await tab.close();
        const miss = lost(rig, E, await truth(E), Number(t[5]));
        return [guess.unsure && guess.lastLatestTs === t[8] && learnt.lastLatestTs === t[4] && !miss.length, { guess, learnt, miss }];
      });
      await step('5. a list that proves less than the starting point leaves the record unsure', async () => {
        await afresh(rig, { [`${SAM}watch`]: [W(E)], [`${SAM}conv:${E}`]: rec([], { lastLatestTs: T, unsure: true }) });
        archive(null); tab = await open(E);
        await tab.importJson('w-import', { items: [item(E, [['0', '1600000000.000100']])] });
        const x = await conv(E), text = await tab.show('watch'); await tab.close();
        return [x.unsure === true && x.lastLatestTs === T && /not known here/.test(text), x];
      });
      await step('6. a conversation the archive does not have at all is named, and can be saved again from its first day', async () => {
        noFiles();
        const t = (await truth(E)).messages, mine = rec([[t[5], t[9]]]);
        await afresh(rig, { [`${SAM}watch`]: [W(E), W(G)], [`${SAM}conv:${E}`]: mine, [`${SAM}conv:${G}`]: rec([['0', T]]) });
        let quiet, text;
        [tab, quiet] = await compare(E, list([item(G, [['0', T]], { accounts: [BEAS] })])); await tab.close(); // another person's archive
        [tab, text] = await compare(E, list([item(G, [['0', T]])]));
        await tab.run(`const b = $('[data-act=arch-use]'); if (b) b.click(); await wait(500); return true;`);
        const u = await tab.update(); await tab.close();
        const have = found(rig, E).tops;
        return [!/Not in your archive/.test(quiet) && /Not in your archive[^]*#C0ENGBE/.test(text) && u.asked.length === 1 && /everything since/.test(u.asked[0]) && t.slice(5).every((x) => have.has(x)) && !have.has(t[4]) && (await conv(E)).lastLatestTs === t.at(-1),
          { quiet: quiet.slice(0, 200), text: text.slice(0, 300), asked: u.asked, conv: await conv(E) }];
      });
      await step('7. also when what is missing is one single message', async () => {
        const t = (await truth(E)).messages;
        await afresh(rig, { [`${SAM}watch`]: [W(E)], [`${SAM}conv:${E}`]: rec([[t[2], t[2]], [t[5], t[9]]]) });
        let text; [tab, text] = await compare(E, list([item(E, [[t[5], t[9]]])])); await tab.close();
        return [/Not in your archive/.test(text), text.slice(0, 300)];
      });
      await step('8. a save written after the last merge is not reported, also when it was collected before it', async () => {
        noFiles(); await afresh(rig, { [`${SAM}watch`]: [W(G)], [`${SAM}conv:${G}`]: rec([['0', T]], { lastSavedAt: null }) });
        archive(null); tab = await open(G);
        await tab.update(); await tab.close();
        const c1 = rig.captures().at(-1).capture;
        let text; [tab, text] = await compare(G, list([item(G, [['0', T]])], { exported_at: new Date(new Date(c1.finished_at).getTime() + 1).toISOString() })); await tab.close();
        return [c1.target.channel === G && !/Not in your archive/.test(text), text.slice(0, 300)];
      });
      await step('9. a save that 1.5.3 stopped at a limit: what it was asked for is saved by the next update', async () => {
        noFiles();
        const t = (await truth(E)).messages, now = new Date(Date.now() - 1000).toISOString();
        const run = (id, status, range) => ({ id, at: now, status, channel: E, label: '#eng-backend', kind: 'conversation', range, counts: { messages: 1 }, duration_ms: 1000, file: `${id}.json`, errors: 0 });
        await afresh(rig, { watch: [W(E)], [`conv:${E}`]: { lastLatestTs: t.at(-1), lastSavedAt: now }, history: [run('b', 'complete', { mode: 'dates', oldest: t[7], latest: null }), run('a', 'partial', { mode: 'all', oldest: null, latest: null })] });
        archive(null); tab = await open(E);
        await tab.run(`$('[data-act=legacy-mine]').click(); await wait(600); return true;`);
        const text = await tab.show('watch'), u = await tab.update(); await tab.close();
        const have = found(rig, E).tops;
        return [/Not saved: everything before/.test(text) && /not known here/.test(text) && !u.asked.length && t.slice(0, 7).every((x) => have.has(x)), { text: text.slice(0, 500), asked: u.asked, conv: await conv(E) }];
      });
      await step('10. a save that the limit on calls stopped leaves a gap before a later save of other dates, and one that the person cancelled does not', async () => {
        noFiles();
        const t = (await truth(E)).messages;
        await afresh(rig, { settings: { ...FAST, maxCallsRun: 4 }, [`${SAM}watch`]: [W(E)] });
        archive(null); tab = await open(E, 'save');
        const said = await tab.save({ range: 'all' }), cut = rig.captures().at(-1).capture; await tab.close();
        await rig.put({ settings: FAST });
        tab = await open(E, 'save');
        await tab.save({ range: 'dates', from: day(Number(t[8])), to: day(Date.now() / 1000) });
        const x = await conv(E), u = await tab.update(); await tab.close();
        const filled = !lost(rig, E, await truth(E), 0).length;
        await afresh(rig);
        tab = await open(E, 'save');
        await tab.save({ range: 'all', answer: 'cancel' });
        await press(tab, 'save-collected'); await tab.until('/Saved what was collected/.test(said())', 'the cancelled save to be kept');
        const none = await conv(E);
        await tab.save({ range: 'dates', from: day(Number(t[8])), to: day(Date.now() / 1000) });
        const y = await conv(E); await tab.close();
        return [cut.status === 'partial' && !cut.saved && gaps(x).length === 1 && gaps(x)[0][0] === '0' && !u.asked.length && filled && !none && !gaps(y).length, { said, x, asked: u.asked, filled, none, y }];
      });
      await step('11. declining a question leaves out only what was never asked for', async () => {
        noFiles();
        const t = (await truth(E)).messages, first = ['0', t[2]], last = [t[8], t.at(-1)];
        await afresh(rig, { [`${SAM}watch`]: [W(E)], [`${SAM}conv:${E}`]: rec([first, last], { asked: [first, [t[5], t.at(-1)]] }) });
        tab = await open(E);
        const u = await tab.update([false]); await tab.close();
        const have = found(rig, E).tops, x = await conv(E);
        return [u.asked.length === 1 && [t[5], t[6], t[7]].every((y) => have.has(y)) && !have.has(t[3]) && !have.has(t[4]) && same(x.leftOut, [[t[2], t[5]]]), { x, asked: u.asked }];
      });
      await step('12. what was left out and is asked for later is no longer left out', async () => {
        noFiles();
        const t = (await truth(E)).messages, first = ['0', t[2]], last = [t[8], t.at(-1)];
        await afresh(rig, { settings: { ...FAST, maxMessages: 4, pageSize: 2 }, [`${SAM}watch`]: [W(E)], [`${SAM}conv:${E}`]: rec([first, last], { leftOut: [[t[2], t[8]]] }) });
        tab = await open(E, 'save');
        await tab.save({ range: 'all' });
        let n = 0; do await tab.update([false, false]); while (gaps(await conv(E)).length && ++n < 5);
        await tab.close();
        const have = found(rig, E).tops;
        return [t.slice(3).every((x) => have.has(x)) && !gaps(await conv(E)).length, { conv: await conv(E), have: have.size }];
      });

      // -------- threads
      const big = Object.entries((await truth(P)).replies).sort((a, b) => b[1].length - a[1].length)[0][0];
      const [pa, kids] = Object.entries((await truth(E)).replies).sort((a, b) => b[1].length - a[1].length)[0];
      const missing = async (ch) => (await rig.store())[`${SAM}missing:${ch}`] || {};
      const saveThread = async (t) => {
        await t.run(`const r = $('input[name=scope][value=thread]'); r.checked = true; r.dispatchEvent(new Event('change', { bubbles: true })); await wait(300); window.confirm = () => true; $('[data-act=start]').click(); return true;`);
        return t.settle();
      };
      await step('13. half a thread does not count as saved: the file says so, and the next update gets the rest', async () => {
        noFiles(); await afresh(rig, { settings: { ...FAST, pageSize: 50 }, [`${SAM}watch`]: [W(P)] });
        archive(null); tab = await open(P, 'save');
        await tab.save({ range: 'all', threads: false }); await tab.close();
        tab = await open(`${P}/thread/${P}-${big}`, 'save');
        await rig.mock('/mock/fault', { method: 'conversations.replies', match: { ts: big, cursor: '50' }, kind: 'error', code: 'internal_error', times: 1 });
        await saveThread(tab); await press(tab, 'save-collected'); await tab.until('/Saved what was collected/.test(said())', 'the half thread to be saved');
        const half = rig.captures().at(-1), m = await missing(P), known = (await rig.store())[`${SAM}threads:${P}`] || {};
        await tab.update(); await tab.close();
        const all = (await truth(P)).replies[big], have = found(rig, P).replies;
        const rest = all.every((x) => have.has(x)) && !(await missing(P))[big];
        // One that Slack cut short on its first page has no place to carry on from either. Resume reads it to its end
        noFiles(); await afresh(rig, { settings: { ...FAST, pageSize: 50 } });
        tab = await open(`${P}/thread/${P}-${big}`, 'save');
        await rig.mock('/mock/fault', { method: 'conversations.replies', match: { ts: big }, kind: 'no_cursor', times: 1 });
        await saveThread(tab); await press(tab, 'resume'); await tab.settle(); await tab.close();
        const whole = rig.captures().at(-1);
        return [half.threads[big].length === 50 && half.capture.threads_missing[big] === 'partly saved' && m[big] && !known[big] && rest && whole.threads[big].length === all.length && whole.capture.status === 'complete' && !whole.capture.threads_missing[big],
          { inFile: half.capture.threads_missing, listed: m[big], known: known[big], rest, whole: whole.threads[big].length, of: all.length }];
      });
      await step('14. a restore keeps a thread on the missing list although some of its replies are known', async () => {
        noFiles(); await afresh(rig);
        tab = await open(E);
        await tab.importJson('w-import', list([item(E, [['0', T]], { threads: { [pa]: kids[0] }, missing_threads: { [pa]: 'partly saved' } })]));
        const m = await missing(E);
        await tab.update(); await tab.close();
        const have = found(rig, E).replies;
        return [m[pa] && kids.every((x) => have.has(x)), m];
      });

      // -------- records that belong together
      await step('15. a save writes its starting point, history and missing threads in one go, and so does an import', async () => {
        noFiles(); await afresh(rig, { [`${SAM}watch`]: [W(E)] });
        tab = await open(E, 'save'); await rig.follow();
        await tab.save({ range: 'all', threads: false });
        const together = async (ch) => (await rig.written()).filter((x) => `${SAM}conv:${ch}` in x).map((x) => Object.keys(x).map((k) => k.replace(SAM, '').replace(/:.*/, '')).sort().join());
        const save = await together(E);
        await tab.show('watch');
        await tab.importJson('w-import', list([item(G, [['0', T]], { threads: { [T]: T }, missing_threads: { [pa]: 'left out' } })]));
        const imported = await together(G); await tab.close();
        return [same(save, ['conv,history,missing,threads,watch']) && same(imported, ['conv,missing,threads,watch']), { save, imported }];
      });

      // -------- out and in
      const exported = (kind) => { const f = rig.files().find((x) => x.startsWith(`chatexport-${kind}_`)); return f && JSON.parse(readFileSync(path.join(rig.folder, f), 'utf8')); };
      await step('16. an exported watch list brings back the missing threads, and what was asked for and is saved nowhere', async () => {
        noFiles(); await afresh(rig, { [`${SAM}watch`]: [W(E), W(G)], [`${SAM}conv:${G}`]: rec([], { asked: [['1600000000.000100', T]] }) });
        tab = await open(E, 'save');
        await tab.save({ range: 'all', threads: false });
        await tab.show('watch'); await tab.run(`await hush(); $('[data-act=w-export]').click(); return true;`);
        for (let k = 0; k < 60 && !exported('watchlist'); k++) await sleep(100);
        const file = exported('watchlist'), m = await missing(E); await tab.close();
        await afresh(rig); tab = await open(E);
        await tab.importJson('w-import', file); await tab.close();
        const back = await conv(G);
        return [Object.keys(m).length > 3 && same(Object.keys(await missing(E)).sort(), Object.keys(m).sort()) && back && back.asked[0][0] === '1600000000.000100' && !back.lastLatestTs, { back, before: Object.keys(m).length, after: Object.keys(await missing(E)).length }];
      });
      await step('17. Export everything during a save holds a starting point only with the threads missing before it', async () => {
        noFiles(); await afresh(rig, { [`${SAM}watch`]: [W(E)], [`${SAM}conv:${E}`]: rec([['0', T]]) });
        tab = await open(E, 'settings');
        await tab.hold(`/conv:${E}$/`, `$('[data-act=s-backup]').click()`);
        await rig.put({ [`${SAM}conv:${E}`]: rec([['0', '1750000000.000100']]), [`${SAM}missing:${E}`]: { [pa]: { why: 'left out', tries: 0 } } }); // another tab finishes a save
        await tab.release();
        await tab.until('/records to/.test(said())', 'the export'); await tab.close();
        const o = Object.fromEntries(exported('everything').items);
        return [o[`${SAM}conv:${E}`].lastLatestTs === T || !!(o[`${SAM}missing:${E}`] || {})[pa], Object.keys(o)];
      });
      await step('18. a save that begins while an import reads its file stops the import', async () => {
        await afresh(rig, { [`${SAM}watch`]: [W(E)] });
        const slow = 'window.__text = window.__text || Blob.prototype.text; Blob.prototype.text = function () { return new Promise((r) => { window.__read = () => { Blob.prototype.text = window.__text; r(window.__text.call(this)); }; }); };';
        const pick = (act, data) => `const inp = $('[data-act=${act}]'), dt = new DataTransfer(); dt.items.add(new File([${JSON.stringify(JSON.stringify(data))}], 'x.json', { type: 'application/json' })); inp.files = dt.files; inp.dispatchEvent(new Event('change', { bubbles: true }));`;
        const said = [];
        for (const [name, act, data] of [['watch', 'w-import', list([item(G, [['0', T]])])], ['settings', 's-restore', { format: 'chat-export-everything', format_version: 1, exported_at: soon(), items: [[`${SAM}conv:${G}`, rec([['0', T]])]] }]]) {
          tab = await open(E, name);
          await tab.run(`window.confirm = () => true; ${slow} ${pick(act, data)} return true;`);
          await tab.save({ range: 'all', finish: false });
          await tab.run('window.__read(); await wait(500); return true;');
          said.push(await tab.run('return said();'));
          await tab.close(); await sleep(300);
        }
        const x = await conv(G);
        return [!x && said.every((y) => /A capture is running/.test(y)), { said, x }];
      });
      await step('19. a file cannot set a starting point in the future', async () => {
        await afresh(rig); archive(null); tab = await open(E);
        const said = await tab.importJson('w-import', list([item(E, [['0', FUTURE]]), { channel: G, label: '#general', lastLatestTs: FUTURE }, item('C0RANDOM', [['0', T]], { threads: { [T]: FUTURE } })]));
        let s = await rig.store();
        const first = [s[`${SAM}conv:${E}`], s[`${SAM}conv:${G}`], (s[`${SAM}threads:C0RANDOM`] || {})[T]];
        await afresh(rig); await tab.show('settings');
        const put = await tab.importJson('s-restore', { format: 'chat-export-everything', format_version: 1, exported_at: soon(), items: [[`${SAM}conv:${E}`, rec([['0', FUTURE]])], [`${SAM}conv:${G}`, { lastLatestTs: FUTURE }], [`${SAM}conv:C0RANDOM`, rec([['0', T]])]] });
        s = await rig.store(); await tab.close();
        return [first.every((x) => !x) && /cannot be right/.test(said) && !s[`${SAM}conv:${E}`] && !s[`${SAM}conv:${G}`] && s[`${SAM}conv:C0RANDOM`] && /Left out 2/.test(put), { said, first, put }];
      });

      // -------- an archive that several people saved into: one item for each, all with the same lastLatestTs
      const L = { lastLatestTs: '1690000000.000100' };
      const three = [item(E, [['0', '1690000000.000100']], { ...L, accounts: [BEAS] }), item(E, [['1650000000.000100', T]], L), item(E, [['0', '1660000000.000100']], { ...L, accounts: [] })];
      await step('20. a restore takes what this person saved, and nobody else’s periods', async () => {
        await afresh(rig); archive(null); tab = await open(E);
        const said = await tab.importJson('w-import', list([...three, item(G, [['0', T]], { accounts: [] }), item('C0RANDOM', [['0', T]], { accounts: [ME, BEAS] }), item('C0MOCK2', [['0', T]], { accounts: [BEAS] }), item('C0MOCK2', [], L)]));
        const s = await rig.store(); await tab.close();
        const none = [G, 'C0RANDOM', 'C0MOCK2'].map((x) => s[`${SAM}conv:${x}`]);
        return [same(s[`${SAM}conv:${E}`].saved, [['1650000000.000100', T]]) && channels(s[`${SAM}watch`]) === 'C0ENGBE,C0GENERAL,C0MOCK2,C0RANDOM' && none.every((x) => !x) && /2 without a starting point/.test(said), { said, mine: s[`${SAM}conv:${E}`], none }];
      });
      await step('21. the comparison takes together what concerns this person, and learns nothing from an item that names nobody', async () => {
        await afresh(rig, { [`${SAM}watch`]: [W(E), W(G)], [`${SAM}conv:${E}`]: rec([['0', T]]), [`${SAM}conv:${G}`]: rec([], { lastLatestTs: T, unsure: true }) });
        let text; [tab, text] = await compare(E, list([...three, item(G, [['0', '1690000000.000100']], { accounts: [] })])); await tab.close();
        const calm = !/Not in your archive/.test(text), g = await conv(G);
        [tab, text] = await compare(E, list(three.slice(0, 2))); await tab.close(); // what the other person has does not count
        return [calm && g.unsure && !g.saved.length && /Not in your archive[^]*everything before/.test(text), { calm, g, text: text.slice(0, 300) }];
      });
      archive(null);
    } finally { await rig.stop(); }
  },
};

if (!process.env.PART) process.exit(await runParts(fileURLToPath(import.meta.url), Object.keys(PARTS), PORT));
process.exit(await runChecks(PARTS[process.env.PART]));
