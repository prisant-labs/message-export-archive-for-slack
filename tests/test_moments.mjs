// Checks that a chat which changes between saves ends up whole in the archive: nothing lost, nothing marked as deleted
// that is still there, and every change that Slack made found.
//
//   CHAT_DATA=<folder> node tests/test_moments.mjs     (from the tool folder; needs Node 18+, Python 3 and Google Chrome)
//
// CHAT_DATA is an export of the Synthetic Company Library that holds moments: the same company as it was at several times
// (see tests/library_data.py). The test saves everything at the first moment and merges it. At each later one it presses
// Update all, merges again, and compares the archive with what the fake Slack holds then. The data does not come with
// this tool, so without it nothing is tested, and the test says so and ends with code 2.
// EXT_DIR=<folder> checks another copy of the extension. PORT sets the port.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PYTHON } from './browser_tools.mjs';
import { runChecks, startRig } from './panel_rig.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA = process.env.CHAT_DATA;
if (!DATA || !existsSync(path.join(DATA, 'moments.json'))) {
  console.log('NOT RUN: set CHAT_DATA to an export that holds a moments.json. Nothing was tested.');
  process.exit(2);
}
const moments = JSON.parse(execFileSync(PYTHON, [path.join(HERE, 'library_data.py'), DATA], { encoding: 'utf8', maxBuffer: 1 << 28 }));

// The parts of a message that can change, with the fields in one order
const plain = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));
const said = (m) => plain({ text: m.text || '', subtype: m.subtype, edited: m.edited, blocks: m.blocks, attachments: m.attachments, files: (m.files || []).map((f) => [f.id, f.mode]) });
// Everything that stands in a conversation at a moment: {ts: message}
const holds = (conv) => Object.fromEntries([...Object.values(conv.replies).flat(), ...conv.messages].map((m) => [m.ts, m]));
const readArchive = (dir) => Object.fromEntries(readdirSync(dir, { recursive: true }).filter((f) => path.basename(f) === 'messages.json')
  .map((f) => JSON.parse(readFileSync(path.join(dir, f), 'utf8'))).map((c) => [c.id, c]));

process.exit(await runChecks(async (check) => {
  check('a. the export has more than one moment', moments.length > 1, moments.length);
  const rig = await startRig(Number(process.env.PORT || 8790));
  const archive = path.join(rig.profile, 'archive');
  try {
    await rig.mock('/mock/moment', { id: moments[0].id });
    const tab = await rig.open(`/client/T0MOCK/${Object.keys(moments[0].conversations)[0]}`);
    const gone = new Set(); // every message that Slack has deleted so far, as "conversation ts"
    let before = null;
    for (const m of moments) {
      await rig.mock('/mock/moment', { id: m.id });
      const fresh = Object.entries(m.conversations).filter(([id]) => !before || !before[id]);
      await tab.show('watch');
      if (fresh.length) await tab.importJson('w-import', { items: fresh.map(([channel, c]) => ({ channel, label: c.name ? `#${c.name}` : channel })) });
      const { rows } = await tab.update();
      check(`${m.id}: every conversation was saved`, rows.length === Object.keys(m.conversations).length && rows.every((r) => /:saved$/.test(r)), rows.filter((r) => !/:saved$/.test(r)));
      rig.merge(archive);
      const kept = readArchive(archive);

      const lost = [], different = [], marks = new Set();
      for (const [id, conv] of Object.entries(m.conversations)) {
        const have = kept[id] ? kept[id].messages : {};
        for (const [ts, msg] of Object.entries(holds(conv))) {
          if (!have[ts]) lost.push(`${id} ${ts}`);
          else if (said(have[ts].msg) !== said(msg)) different.push(`${id} ${ts}`);
        }
        for (const [ts, rec] of Object.entries(have)) if (rec.not_seen_in.some((n) => n.at > rec.last_seen_at)) marks.add(`${id} ${ts}`);
      }
      check(`${m.id}: no message or reply is missing from the archive`, !lost.length, lost);
      check(`${m.id}: every message reads as it does in Slack now`, !different.length, different);

      for (const c of m.changes) if (['deleted', 'reply-deleted'].includes(c.change)) gone.add(`${c.conversation} ${c.ts}`);
      check(`${m.id}: exactly the deleted messages are marked, ${gone.size} in all`, plain([...marks].sort()) === plain([...gone].sort()), { marked: [...marks], deleted: [...gone] });

      const rewritten = m.changes.filter((c) => ['edited', 'app-changed', 'parent-deleted'].includes(c.change));
      const forgot = rewritten.filter((c) => !(kept[c.conversation].messages[c.ts].versions || []).some((v) => said(v.msg) === said(holds(before[c.conversation])[c.ts])));
      if (rewritten.length) check(`${m.id}: what a message said before it changed is kept, ${rewritten.length} in all`, !forgot.length, forgot);
      const renamed = m.changes.filter((c) => c.change === 'channel-renamed');
      const named = renamed.filter((c) => !kept[c.conversation].label.includes(m.conversations[c.conversation].name));
      if (renamed.length) check(`${m.id}: a renamed channel has its new name`, !named.length, named);
      before = m.conversations;
    }
  } finally { await rig.stop(); }
}));
