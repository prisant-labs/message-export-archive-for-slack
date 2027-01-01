// Checks the package for the browser stores: what is in it, and that the extension works when it comes from a store.
//
//   node tests/test_store.mjs     (from the tool folder; needs Node 18+, Python 3 and Google Chrome; about 20 seconds)
//
// A store adds an update address to the manifest. The test does the same with the finished package and loads that. merge.py
// cannot write into such an extension, so the panel must not offer what depends on it. PORT sets the port.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PYTHON } from './browser_tools.mjs';
import { runChecks, startRig } from './panel_rig.mjs';

const TOOL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const work = mkdtempSync(path.join(tmpdir(), 'sb-store-'));
const build = (name) => {
  execFileSync(PYTHON, ['-B', path.join(TOOL, 'tools', 'package_extension.py'), '--out', path.join(work, name)], { encoding: 'utf8' });
  return path.join(work, name, readdirSync(path.join(work, name))[0]);
};

const code = await runChecks(async (check) => {
  // A person's own list, as merge.py leaves it in the folder. A real one is left alone, and serves as well
  const own = path.join(TOOL, 'extension', 'restore-watchlist.json'), mine = !existsSync(own);
  if (mine) writeFileSync(own, '{"items": []}');
  let zip;
  try { zip = build('one'); } finally { if (mine) rmSync(own); }
  const ext = path.join(work, 'extension');
  execFileSync(PYTHON, ['-c', 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])', zip, ext]);
  const inside = readdirSync(ext, { recursive: true }).map((f) => f.split(path.sep).join('/')).filter((f) => /\.|LICENSE/.test(f)).sort();
  check('1. the package holds these files and no others, so nobody\'s watch list', inside.join() === ['LICENSE', 'background.js', 'icons/icon-128.png', 'icons/icon-16.png', 'icons/icon-32.png', 'icons/icon-48.png', 'manifest.json', 'panel.js'].join(), inside);
  check('2. the same files give the same package', readFileSync(zip).equals(readFileSync(build('two'))));
  const size = (n) => { const b = readFileSync(path.join(ext, 'icons', `icon-${n}.png`)); return b.readUInt32BE(16) === n && b.readUInt32BE(20) === n; };
  check('3. every icon has the size that its name says', [16, 32, 48, 128].every(size));

  const manifest = JSON.parse(readFileSync(path.join(ext, 'manifest.json'), 'utf8'));
  writeFileSync(path.join(ext, 'manifest.json'), JSON.stringify({ ...manifest, update_url: 'https://example.invalid/updates.xml' }));
  const rig = await startRig(Number(process.env.PORT || 8830), { from: ext });
  try {
    const tab = await rig.open('/client/T0MOCK/D0MOCKIM');
    const head = await tab.run(`const a = $('[data-id=read]'); return { viewer: !!$('[data-act=viewer]'), text: a && a.textContent, href: a && a.href };`);
    check('4. the panel offers no viewer that it cannot open, and says where to read the files', !head.viewer && /Read my files/.test(head.text) && /USAGE\.md#if-the-extension-came-from-a-store$/.test(head.href), head);
    const guide = readFileSync(path.join(TOOL, 'docs', 'USAGE.md'), 'utf8');
    check('5. that place is in the guide', /^#+ If the extension came from a store$/m.test(guide));
    const list = await tab.show('watch');
    check('6. an empty watch list names the way that works, and looks for no file of its own', /press Import JSON and pick restore-watchlist\.json/.test(list) && !/checking|not offered/.test(list), list.slice(-300));
    const said = await tab.save();
    check('7. a conversation is saved', /Saved \d+ messages/.test(said) && rig.captures().length === 1, said);
    const { restore } = rig.merge();
    await tab.show('watch');
    await tab.importJson('w-import', restore);
    check('8. the list comes back from the file that a merge writes', /Watch list \(1\)/.test(await tab.show('watch')));
    const names = [];
    for (const t of ['save', 'watch', 'convs', 'history', 'settings']) if (/\b(Chrome|Edge)\b/.test(await tab.show(t) + await tab.run(`return $$('[title]').map((e) => e.title).join(' ');`))) names.push(t);
    check('9. no text in the panel names a browser', !names.length, names);
  } finally { await rig.stop(); }
});
rmSync(work, { recursive: true, force: true });
process.exit(code);
