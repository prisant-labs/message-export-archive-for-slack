// Makes the pictures for a store page: store/screenshot-1.png to -5.png (1280 by 800) and store/promo-440x280.png.
//
//   node tests/make_store_pictures.mjs     (from the tool folder; needs Node 18+, Python 3 and Google Chrome)
//
// Everything on them is invented. The page behind the panel is drawn here: it is not Slack's. Run it again after a change
// to the panel or the viewer that shows on a picture. PORT sets the port.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PYTHON, evaluate, openTab } from './browser_tools.mjs';
import { sleep, startRig } from './panel_rig.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url)), STORE = path.resolve(HERE, '..', 'store');
const CONV = 'C0MOCK1';

// ---------------------------------------------------------------- the page behind the panel
const { people, story } = JSON.parse(execFileSync(PYTHON, ['-B', '-c', `
import json, sys, datetime
sys.path.insert(0, sys.argv[1])
import workspace
ws = workspace.build(datetime.date.today() - datetime.timedelta(days=1)) if workspace.build.__code__.co_argcount else workspace.build()
names = {u['id']: u.get('real_name') or u.get('name') for u in (ws.users.values() if isinstance(ws.users, dict) else ws.users)}
h = ws.history[sys.argv[2]]
msgs = sorted((h.values() if isinstance(h, dict) else h), key=lambda m: float(m['ts']))
out = [{'who': names.get(m.get('user'), m.get('username') or 'App'), 'ts': m['ts'], 'text': m.get('text', '')} for m in msgs if m.get('text') and not m.get('subtype')][-9:]
print(json.dumps({'people': names, 'story': out}))
`, HERE, CONV], { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } }));
const plain = (t) => t.replace(/:tada:/g, '\u{1F389}').replace(/<[@#!]([^>|]+)(\|([^>]+))?>/g, (_, id, __, l) => '@' + (l || people[id] || 'someone').replace(/^@/, '')).replace(/<([^>|]+)(\|([^>]+))?>/g, (_, u, __, l) => l || u).replace(/[*_`~]/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').slice(0, 220);
const scene = `(() => {
  const msgs = ${JSON.stringify(story.map((m) => ({ ...m, text: plain(m.text) })))};
  const list = ['general', 'product-launch', 'eng-backend', 'design-crit', 'random', 'support'];
  const el = document.createElement('div'); el.id = 'film';
  el.style.cssText = 'position:fixed;inset:0;display:grid;grid-template-columns:200px 1fr;background:#fff;color:#1d2330;font:15px/1.45 system-ui,sans-serif;z-index:10';
  const side = document.createElement('div'); side.style.cssText = 'background:#26364d;color:#dce4ef;padding:18px 0';
  const add = (to, css, text) => { const d = document.createElement('div'); d.style.cssText = css; d.textContent = text; to.append(d); return d; };
  add(side, 'font-weight:700;padding:0 18px 4px;color:#fff', 'Fernwood Labs'); add(side, 'font-size:12px;padding:0 18px 16px;opacity:.75', 'A made-up workspace');
  for (const c of list) add(side, 'padding:5px 18px;' + (c === 'product-launch' ? 'background:#3f5f8a;color:#fff;font-weight:600' : ''), '# ' + c);
  const main = document.createElement('div'); main.style.cssText = 'padding:0 28px;overflow:hidden;display:flex;flex-direction:column';
  add(main, 'font-weight:700;font-size:18px;padding:16px 0;border-bottom:1px solid #e3e6eb;margin-bottom:12px', '# product-launch');
  for (const m of msgs) {
    const row = document.createElement('div'); row.style.cssText = 'display:grid;grid-template-columns:36px 1fr;gap:10px;margin:8px 0;max-width:640px';
    const hue = [...m.who].reduce((a, c) => a + c.charCodeAt(0) * 7, 0) % 360;
    add(row, 'width:34px;height:34px;border-radius:7px;color:#fff;font-weight:600;display:grid;place-items:center;background:hsl(' + hue + ' 42% 45%)', m.who.split(' ').map((w) => w[0]).join('').slice(0, 2));
    const b = document.createElement('div'); const head = add(b, 'font-weight:700', m.who); add(b, '', m.text);
    const t = document.createElement('span'); t.style.cssText = 'font-weight:400;font-size:12px;color:#6b7280;margin-left:8px'; t.textContent = new Date(m.ts * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); head.append(t);
    row.append(b); main.append(row);
  }
  el.append(side, main); document.body.append(el); return true; })()`;
const rig = await startRig(Number(process.env.PORT || 8840), { settings: { delayMs: 5 } });
const { send } = rig;
// As a store installs it: with an update address in the manifest
const manifest = path.join(rig.ext, 'manifest.json');
writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, 'utf8')), update_url: 'https://example.invalid/updates.xml' }));
await send('Extensions.loadUnpacked', { path: rig.ext });

const dress = async (sid, width = 1280, height = 800) => {
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }, sid);
  await send('Emulation.setScrollbarsHidden', { hidden: true }, sid);
  await send('Emulation.setTimezoneOverride', { timezoneId: 'UTC' }, sid); // not the one of whoever makes the pictures
};
const shoot = async (sid, name) => {
  await sleep(500);
  const { data } = await send('Page.captureScreenshot', { format: 'png' }, sid);
  writeFileSync(path.join(STORE, name), Buffer.from(data, 'base64'));
  console.log(name);
};
try {
  const tab = await rig.open(`/client/T0MOCK/${CONV}`, { panel: false });
  await dress(tab.sid);
  // The fake Slack's page leaves settings from an older version, which the panel would move and say so
  await tab.pageSays(`new Promise((r) => { delete window.__CHATEXPORT_TEST__; const q = indexedDB.deleteDatabase('chat-export'); q.onsuccess = q.onerror = q.onblocked = () => r(true); })`);
  await tab.pageSays(scene);
  await tab.press();
  await tab.until(`!!$('[data-act=agree]')`, 'the first question');
  await shoot(tab.sid, 'screenshot-1.png');

  await tab.run(`$('[data-act=agree]').click(); return true;`);
  await tab.until(`/Signed in/.test(root().textContent) && !$('[data-act=start]').disabled`, 'the panel to connect');
  await tab.save({ finish: false });
  await tab.run(`$('[data-est=continue]').scrollIntoView({ block: 'end' }); return true;`);
  await tab.run(`root().activeElement?.blur(); return true;`);
  await shoot(tab.sid, 'screenshot-2.png');
  await tab.settle();

  await tab.show('watch');
  const names = { C0GENERAL: '#general', C0MOCK1: '#product-launch', C0ENGBE: '#eng-backend', C0MOCK2: '#design-crit', C0SUPPORT: '#support', C0RANDOM: '#random' };
  await tab.importJson('w-import', { items: Object.entries(names).map(([channel, label]) => ({ channel, label, attachments: 'images' })) });
  await tab.update();
  await tab.run(`root().activeElement?.blur(); return true;`);
  await shoot(tab.sid, 'screenshot-3.png');

  const archive = path.join(rig.profile, 'archive');
  execFileSync(PYTHON, ['-B', path.resolve(HERE, '..', 'merge.py'), '--inbox', rig.folder, '--archive', archive], { stdio: 'ignore' });
  const { sid: viewer } = await openTab(send, pathToFileURL(path.join(archive, 'viewer.html')).href);
  await dress(viewer);
  await send('Page.reload', {}, viewer); await sleep(1500);
  await evaluate(send, viewer, `location.hash = '#messages'; true`); await sleep(500);
  await evaluate(send, viewer, `(() => { const c = [...document.querySelectorAll('button, a, li')].find((e) => /product-launch/.test(e.textContent) && e.textContent.length < 120 && e.offsetParent && e.closest('#page-messages')); if (c) c.click(); return !!c; })()`);
  await shoot(viewer, 'screenshot-4.png');
  await evaluate(send, viewer, `location.hash = '#insights'; true`);
  await shoot(viewer, 'screenshot-5.png');

  const { sid: promo } = await openTab(send, `${rig.origin}/client/T0MOCK/${CONV}?noload=1`);
  await dress(promo, 440, 280);
  const icon = readFileSync(path.join(STORE, 'icon.svg'), 'utf8');
  await evaluate(send, promo, `(() => { const d = document.createElement('div');
    d.style.cssText = 'position:fixed;inset:0;z-index:99;background:#e8f1fc;color:#1d2433;display:grid;grid-template-columns:112px 1fr;gap:22px;align-items:center;padding:0 28px;font:600 27px/1.2 system-ui,sans-serif';
    d.innerHTML = ${JSON.stringify(`<div>${icon}</div><div>Message Archive<div style="font:400 16px/1.4 system-ui,sans-serif;margin-top:8px">Keep your own copy of the conversations you choose</div></div>`)}; document.body.append(d); return true; })()`);
  await shoot(promo, 'promo-440x280.png');
} finally { await rig.stop(); }
process.exit(0);
