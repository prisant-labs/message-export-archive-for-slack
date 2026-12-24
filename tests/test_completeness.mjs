// Checks that nothing is skipped quietly, and that stored data stays with the person and workspace it belongs to.
//
//   node tests/test_completeness.mjs     (from the tool folder; needs Node 18+, Python 3 and Google Chrome)
//
// The parts run side by side, each with its own browser and fake Slack, on PORT and the ports after it.
// PART=accounts runs one.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runParts } from './browser_tools.mjs';
import { runChecks, startRig } from './panel_rig.mjs';

const PORT = Number(process.env.PORT || 8765);
const SAM = 'o:T0MOCK/U01SELF:', BEA = 'o:T0MOCK/U01BBB:', TOMAS = 'o:T0TIDE/U0TTOMAS:';
// The browser gives stored records back with their fields in another order
const plain = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));
const same = (a, b) => plain(a) === plain(b);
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
      await tab.run(`$('[data-legacy-pick=C0EXTMAPS]').checked = false; $('[data-act=legacy-mine]').click(); await wait(500); return true;`);
      s = await rig.store();
      check('2. the ticked conversation is theirs, with its starting point, threads and history', channels(s[`${SAM}watch`]) === 'C0MOCK1' && same(s[`${SAM}conv:C0MOCK1`], old['conv:C0MOCK1'])
        && same(s[`${SAM}threads:C0MOCK1`], old['threads:C0MOCK1']) && s[`${SAM}history`].map((h) => h.id).join() === 'h1' && !s[`${SAM}conv:C0EXTMAPS`], s[`${SAM}watch`]);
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
      const signIn = (who) => `(() => { const c = JSON.parse(localStorage.getItem('localConfig_v2')); c.teams.T0MOCK.token = '${{ bea: 'xoxc-mock-1111-not-a-real-token', sam: 'xoxc-mock-0000-not-a-real-token' }[who]}'; localStorage.setItem('localConfig_v2', JSON.stringify(c)); return true; })()`;
      tab = await rig.open('/client/T0MOCK/C0MOCK2');
      const before = (await rig.store())[`${SAM}history`].length;
      await tab.pageSays(signIn('bea'));
      await tab.save({ range: 'all' });
      s = await rig.store(); c = rig.captures().at(-1).capture;
      check('10. a save after someone else signed in is credited to them', c.captured_by.user_id === 'U01BBB' && s[`${BEA}history`][0].id === c.id && s[`${SAM}history`].length === before, c.captured_by);
      await tab.close();

      // ... and in the middle of a save
      tab = await rig.open('/client/T0MOCK/C0MOCK2');
      await tab.save({ range: 'all', finish: false });
      await tab.pageSays(signIn('bea'));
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
      const skip = (o) => Object.fromEntries(Object.entries(o).filter(([k]) => !/^(exports|calls:)/.test(k)).sort());
      check('13. Export everything holds every record of everyone', same(skip(Object.fromEntries(file.items)), skip(full)), `${file.items.length} records, ${Object.keys(full).length} stored`);
      await tab.run(`window.confirm = () => true; $('[data-act=s-wipe]').click(); await wait(500); return true;`);
      check('14. Forget all local data clears everyone', !Object.keys(await rig.store()).some((k) => k !== 'owners' && !k.startsWith('calls:')), Object.keys(await rig.store()).join(' '));
      const said = await tab.importJson('s-restore', file);
      check('15. Import everything puts it all back', same(skip(await rig.store()), skip(full)) && /Put back/.test(said), said);
      const refused = await tab.importJson('s-restore', { format: 'chat-export-everything', format_version: 1, items: [['surprise', 1]] });
      check('16. a file that is not one is refused, and stores nothing', /Could not import/.test(refused) && !('surprise' in await rig.store()), refused);

      await tab.show('watch');
      const list = await tab.importJson('w-import', { items: [{ channel: 'C0GENERAL', label: '#general', accounts: ['T0MOCK/U01SELF'] }, { channel: 'C0TIDEHQ', label: '#harbour-office', accounts: ['T0TIDE/U0TTOMAS'] }, { channel: 'C0RANDOM', label: '#random' }] });
      check('17. a list with someone else’s conversations leaves those out, and says so', /Left out 1/.test(list) && channels((await rig.store())[`${SAM}watch`]) === 'C0GENERAL,C0MOCK1,C0RANDOM', list);
    } finally { await rig.stop(); }
  },
};

if (!process.env.PART) process.exit(await runParts(fileURLToPath(import.meta.url), Object.keys(PARTS), PORT));
process.exit(await runChecks(PARTS[process.env.PART]));
