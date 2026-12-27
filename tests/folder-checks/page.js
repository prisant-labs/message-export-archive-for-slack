// One card for each check. The page does the extension's part, writes down what it measured, and asks the person only
// for what it can't see. Everything is kept in the extension's storage, so it is still there after a restart.
const SURFACE = location.search === '?side' ? 'side' : 'page';
const WHERE = { page: 'the page', side: 'the side panel' };
const $ = (q) => document.querySelector(q);
let state = { results: {}, picked: false, grantedRun: null }, atStart = null, windowId = null;

// A new number each time the browser starts. The session storage that holds it is emptied by a restart.
const thisRun = async () => {
  const { run } = await chrome.storage.session.get('run');
  if (run) return run;
  const fresh = `${Date.now()}-${Math.random()}`;
  await chrome.storage.session.set({ run: fresh });
  return fresh;
};
const permission = async (folder) => (folder ? folder.queryPermission({ mode: 'readwrite' }) : null);
const note = async (id, patch) => {
  const { results = {} } = await chrome.storage.local.get('results');
  results[id] = { ...results[id], ...patch };
  await chrome.storage.local.set({ results });
};
// The folder to write into, asking for access again if the browser wants that. Call it first thing after a click.
const folder = async () => {
  const kept = await keptFolder();
  if (!kept) throw Object.assign(new Error('Pick a folder first, in check T1.'), { notYet: true });
  if (await kept.requestPermission({ mode: 'readwrite' }) !== 'granted') throw new Error('The browser did not give access to the folder.');
  return kept;
};
const granted = async () => chrome.storage.local.set({ grantedRun: await thisRun() });
const writeAndRead = async (dir, name, text) => {
  await write(dir, name, text);
  if (new TextDecoder().decode(await read(dir, name)) !== text) throw new Error(`${name} does not hold what was written`);
};

// A zip with one file in it, stored as it is, so that "it opens" can be tried by hand.
const CRC = Uint32Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const zipOf = (name, data) => {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) crc = CRC[(crc ^ data[i]) & 255] ^ (crc >>> 8);
  crc = (crc ^ 0xffffffff) >>> 0;
  const n = new TextEncoder().encode(name), local = 30 + n.length, central = 46 + n.length;
  const zip = new Uint8Array(local + data.length + central + 22), v = new DataView(zip.buffer);
  const u16 = (at, x) => v.setUint16(at, x, true), u32 = (at, x) => v.setUint32(at, x, true);
  // what a file's two headers share: version, date (1 January 1980), checksum and sizes
  const shared = (at) => { u16(at, 20); u16(at + 8, 0x21); u32(at + 10, crc); u32(at + 14, data.length); u32(at + 18, data.length); u16(at + 22, n.length); };
  u32(0, 0x04034b50); shared(4); zip.set(n, 30); zip.set(data, local);
  const c = local + data.length;
  u32(c, 0x02014b50); u16(c + 4, 20); shared(c + 6); zip.set(n, c + 46);
  const e = c + central;
  u32(e, 0x06054b50); u16(e + 8, 1); u16(e + 10, 1); u32(e + 12, central); u32(e + 16, c);
  return zip;
};
const base64 = (bytes) => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
};

// In the order that makes one sitting shortest: what needs only a folder first, then what changes settings, then what
// restarts the browser, and last what takes the access away.
const CARDS = [
  { id: 't1', title: 'Pick a folder from the page and from the side panel',
    steps: ['Make a new, empty folder called folder-checks-test.', 'Press Pick a folder and choose it.', 'Press Open the side panel, and in the panel pick the same folder.'],
    buttons: { pick: 'Pick a folder', ...(SURFACE === 'page' ? { side: 'Open the side panel' } : {}) },
    run: {
      async pick() {
        let dir;
        try { dir = await window.showDirectoryPicker({ mode: 'readwrite' }); } catch (e) {
          return note('t1', { [SURFACE]: { ok: false, text: `no folder (${e.name}: ${e.message})` } });
        }
        try {
          await keepFolder(dir);
          await chrome.storage.local.set({ picked: true });
          await granted();
          await writeAndRead(dir, `folder-checks-t1-${SURFACE}.txt`, `picked from ${WHERE[SURFACE]}`);
          await note('t1', { [SURFACE]: { ok: true, text: 'a folder was picked and a test file is in it' } });
        } catch (e) { await note('t1', { [SURFACE]: { ok: false, text: `${e.name}: ${e.message}` } }); }
      },
      async side() { await chrome.sidePanel.open({ windowId }); },
    },
    mark: (r) => (r.page?.ok === false || r.side?.ok === false ? 'fail' : r.page?.ok && r.side?.ok ? 'pass' : 'open'),
    found: (r) => Object.keys(WHERE).map((s) => `From ${WHERE[s]}: ${r[s]?.text || 'not tried yet'}.`).join(' ') },

  { id: 't5', title: 'Save the same file twice',
    steps: ['Press Save twice.'],
    buttons: { save: 'Save twice' },
    run: {
      async save() {
        const dir = await folder();
        await write(dir, 'folder-checks-t5.txt', 'first save');
        await writeAndRead(dir, 'folder-checks-t5.txt', 'second save');
        const names = [];
        for await (const name of dir.keys()) if (name.startsWith('folder-checks-t5')) names.push(name);
        await note('t5', { ok: names.length === 1, text: `Files for this check in the folder: ${names.join(', ')}. ${names.length === 1 ? 'It holds the second save.' : 'There should be only one.'}` });
      },
    } },

  { id: 't7', title: 'A zip of more than 64 MiB arrives whole',
    steps: ['Press Send a large file and wait until it says that it is done.', 'In your folder, open folder-checks-t7.zip and copy big.bin out of it, or open it. Then answer below.'],
    buttons: { send: 'Send a large file' }, asks: { opened: ['Did the zip open, with big.bin in it?', 'yes'] },
    run: {
      async send(say) {
        const dir = await folder();
        say('Making the file...');
        const words = new Uint32Array((70 << 20) / 4);
        for (let i = 0; i < words.length; i++) words[i] = Math.imul(i, 2654435761);
        const zip = zipOf('big.bin', new Uint8Array(words.buffer)), size = 8 << 20, count = Math.ceil(zip.length / size);
        const sent = await sha256(zip);
        for (let i = 0; i < count; i++) {
          say(`Sending piece ${i + 1} of ${count}...`);
          await chrome.runtime.sendMessage({ op: 'piece', i, data: base64(zip.subarray(i * size, (i + 1) * size)) });
        }
        say('Writing the file...');
        const r = await chrome.runtime.sendMessage({ op: 'save', name: 'folder-checks-t7.zip', size: zip.length, count });
        if (!r || r.error) throw new Error(r ? r.error : 'the background worker did not answer');
        // Two findings, kept apart: whether the pieces arrived whole, and who could write them. Where the background
        // worker may not, this page writes what it sent, which the checksum showed to be what arrived.
        const whole = r.arrived === sent;
        let onDisk = r.onDisk;
        if (whole && r.refused) {
          await write(dir, 'folder-checks-t7.zip', zip);
          onDisk = await sha256(await read(dir, 'folder-checks-t7.zip'));
        }
        const same = onDisk === sent, file = `The file in the folder ${same ? 'is the same' : 'is NOT the same'}.`;
        const written = r.refused ? `The background worker could not write it into the folder (${r.refused})${whole ? `, so this page wrote it. ${file}` : '.'}` : file;
        await note('t7', { ok: whole && same, text: `${(zip.length / 1048576).toFixed(1)} MiB went in ${count} pieces. The checksum of what arrived ${whole ? 'matched' : 'did NOT match'}. ${written}` });
      },
    } },

  { id: 't4', title: '"Ask where to save each file" makes no difference',
    steps: ['In the browser\'s settings, under Downloads, turn on the setting that asks where to save each file.', 'Press Write to the folder. No Save window should open.', 'Press Normal download. A Save window should open, which shows that the setting is on. Press Cancel in it.', 'Answer below, then turn the setting off again.'],
    buttons: { write: 'Write to the folder', download: 'Normal download' },
    asks: { asked: ['Did Normal download open a Save window?', 'yes', true], silent: ['Did Write to the folder open no window at all?', 'yes'] },
    run: {
      async write() {
        await writeAndRead(await folder(), 'folder-checks-t4.txt', 'written into the folder');
        await note('t4', { ok: true, text: 'The file was written into the folder.' });
      },
      async download() {
        // Cancel in the Save window is what the person is asked to press, so a refusal here is no fault
        await chrome.downloads.download({ url: URL.createObjectURL(new Blob(['a normal download'])), filename: 'folder-checks-download.txt' }).catch(() => {});
      },
    } },

  { id: 't2', title: 'Access is kept after the browser is closed',
    steps: ['Quit the browser completely (menu, then Exit), open it again, and open this page from the toolbar button. Do not press Reload on the extensions page.', 'Press Check after restart.', 'If it says the browser asks again: press Allow access, choose "Allow on every visit", and do the two steps above once more.'],
    buttons: { check: 'Check after restart', allow: 'Allow access' },
    run: {
      async check() {
        const run = await thisRun();
        if (!state.picked) return note('t2', { ok: null, text: 'Pick a folder first, in check T1.' });
        if (state.grantedRun === run) return note('t2', { ok: null, text: 'Quit the browser completely, open it again, and then press this.' });
        // atStart is what the browser said when this page was first opened, before anything could ask for access
        if (!atStart.folder) return note('t2', { ok: false, run, text: 'The folder is no longer remembered.' });
        if (atStart.permission !== 'granted') return note('t2', { ok: false, run, asked: (state.results.t2?.asked || 0) + (state.results.t2?.run === run ? 0 : 1), text: `After the restart the browser would ask again (${atStart.permission}). Press Allow access, choose "Allow on every visit", then quit and open the browser once more.` });
        await writeAndRead(await keptFolder(), 'folder-checks-t2.txt', 'saved after a restart, with no new question');
        await note('t2', { ok: true, run, text: `After the restart it saved with no new question.${state.results.t2?.asked ? ` Restarts after which it had asked again: ${state.results.t2.asked}.` : ''}` });
      },
      async allow() {
        await folder();
        await granted();
        await note('t2', { ok: null, text: 'Access is allowed. Quit the browser completely, open it again, and then press Check after restart.' });
      },
    } },

  { id: 't3', title: 'The folder is remembered when site data is cleared on closing',
    steps: ['In the browser\'s settings, turn on clearing site data (cookies) when you close the browser.', 'Quit the browser completely, open it again, and open this page.', 'Press Check after restart and answer below. Then turn the setting off again.', 'If this whole page is blank of results after the restart, write that down: it means the check failed.'],
    buttons: { check: 'Check after restart' }, asks: { cleared: ['Was the setting on when you quit the browser?', 'yes', true] },
    run: {
      async check() {
        const run = await thisRun();
        if (!state.picked) return note('t3', { ok: null, text: 'Pick a folder first, in check T1.' });
        if (state.grantedRun === run || state.results.t2?.run === run) return note('t3', { ok: null, text: 'Quit the browser completely, open it again, and then press this.' });
        await note('t3', { ok: !!atStart.folder, text: atStart.folder ? `The folder is still remembered. Access when the page opened: ${atStart.permission}.` : 'The folder is no longer remembered.' });
      },
    } },

  { id: 't6', title: 'Taking the permission away is noticed, and one click brings it back',
    steps: ['Click the icon at the left of the address bar of this page, or open the browser\'s settings and search for "file editing". Remove the access to your folder. If you find no way to do that, write that down.', 'Come back here and press Check access.', 'Press Allow access and agree.'],
    buttons: { check: 'Check access', allow: 'Allow access' },
    run: {
      async check() {
        const now = await permission(await keptFolder());
        if (!now) return note('t6', { ok: null, text: 'Pick a folder first, in check T1.' });
        // Looking again after a pass keeps the pass
        if (now === 'granted') return state.results.t6?.ok ? null : note('t6', { ok: null, noticed: false, text: 'The folder is still allowed. Take the permission away first, then press this again.' });
        // Only access that was there in this run of the browser can be taken away
        if (atStart.permission !== 'granted' && state.grantedRun !== await thisRun()) return note('t6', { ok: null, noticed: false, text: `Access was already "${now}" when the browser started, so there is nothing to take away yet. Press Allow access, take the permission away, and then press Check access.` });
        await note('t6', { ok: null, noticed: true, text: `The extension noticed: access is now "${now}". Press Allow access.` });
      },
      async allow() {
        const noticed = state.results.t6?.noticed;
        try { await writeAndRead(await folder(), 'folder-checks-t6.txt', 'saved after access was allowed again'); } catch (e) {
          return note('t6', { ok: noticed ? false : null, text: e.message });
        }
        await granted();
        await note('t6', { ok: noticed ? true : null, text: noticed ? 'The extension noticed, and Allow access brought saving back.' : 'Saving works, but the permission was not seen to be gone. Press Check access after taking it away.' });
      },
    } },
];

// A tick needs what the page measured and, where it asks, the person's answers. A third item marks a question about
// the set-up: a wrong answer to it means that the check was not done, not that it failed.
const markOf = (c, r = {}) => {
  if (c.mark) return c.mark(r);
  const asks = Object.entries(c.asks || {});
  if (r.ok === false || asks.some(([k, [, good, setUp]]) => !setUp && r[k] && r[k] !== good)) return 'fail';
  return r.ok && asks.every(([k, [, good]]) => r[k] === good) ? 'pass' : 'open';
};
const foundOf = (c, r = {}) => (c.found ? c.found(r) : r.text || 'Not tried yet.');
const VERDICT = { pass: '✓ Passed', fail: '✗ Failed', open: 'Not done yet' };

const render = async () => {
  state = { results: {}, picked: false, grantedRun: null, ...await chrome.storage.local.get(null) };
  for (const c of CARDS) {
    const el = document.getElementById(c.id), r = state.results[c.id] || {};
    el.dataset.mark = markOf(c, r);
    el.querySelector('.verdict').textContent = VERDICT[el.dataset.mark];
    if (!el.dataset.busy) el.querySelector('.found').textContent = foundOf(c, r);
    for (const k of Object.keys(c.asks || {})) for (const v of ['yes', 'no']) el.querySelector(`[data-act="${k}:${v}"]`).setAttribute('aria-pressed', r[k] === v);
  }
};

const browserName = async () => {
  const { fullVersionList = [], platform } = await navigator.userAgentData.getHighEntropyValues(['fullVersionList']);
  const real = fullVersionList.filter((b) => !/not.a.brand/i.test(b.brand));
  const b = real.find((x) => x.brand !== 'Chromium') || real[0];
  return `${b ? `${b.brand} ${b.version}` : navigator.userAgent} on ${platform}`;
};
// The day where the person is, not in London
const localDay = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const report = async () => ['Folder checks - results', `Browser: ${await browserName()}`, `Date: ${localDay()}`, '',
  ...CARDS.flatMap((c) => {
    const r = state.results[c.id] || {};
    return [`${c.id.toUpperCase()} ${c.title}: ${{ pass: 'passed', fail: 'FAILED', open: 'not done' }[markOf(c, r)]}`,
      `   Found: ${foundOf(c, r)}`, ...Object.entries(c.asks || {}).map(([k, [q]]) => `   ${q} ${r[k] || 'not answered'}`)];
  })].join('\n');

// Runs one button of a card. The card is marked busy until it is done, and says what went wrong if something does.
const act = async (c, el, name) => {
  const [key, answer] = name.split(':');
  el.dataset.busy = '1';
  const say = (text) => { el.querySelector('.found').textContent = text; };
  let failed = '';
  try { await (answer ? note(c.id, { [key]: answer }) : c.run[key](say)); } catch (e) {
    // What went wrong is a finding: it is kept with the card, as a cross, and goes into the copied results
    failed = e.name === 'Error' ? e.message : `${e.name}: ${e.message}`;
    const found = { ok: e.notYet ? null : false, text: failed };
    await note(c.id, c.id === 't1' ? { [key === 'side' ? 'side' : SURFACE]: found } : found);
  }
  delete el.dataset.busy;
  await render();
};

const make = (tag, text, attrs = {}) => {
  const el = Object.assign(document.createElement(tag), { textContent: text });
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
};

(async () => {
  for (const c of CARDS) {
    const el = make('section', '', { id: c.id }), steps = make('ol', ''), buttons = make('p', '');
    steps.append(...c.steps.map((s) => make('li', s)));
    buttons.append(...Object.entries(c.buttons).map(([k, label]) => make('button', label, { 'data-act': k })));
    el.append(make('h2', `${c.id.toUpperCase()}. ${c.title}`), steps, buttons, make('p', '', { class: 'found', role: 'status' }),
      ...Object.entries(c.asks || {}).map(([k, [q]]) => {
        const p = make('p', `${q} `);
        p.append(make('button', 'Yes', { 'data-act': `${k}:yes` }), make('button', 'No', { 'data-act': `${k}:no` }));
        return p;
      }), make('p', '', { class: 'verdict' }));
    el.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-act]');
      if (b && !el.dataset.busy) act(c, el, b.dataset.act);
    });
    $('#cards').append(el);
  }
  $('#results button').addEventListener('click', async () => {
    const box = $('#results textarea'), said = $('#results .said');
    await render();
    box.value = await report();
    box.hidden = false;
    try { await navigator.clipboard.writeText(box.value); said.textContent = 'Copied.'; } catch (e) { box.select(); said.textContent = 'Copying was blocked. Select the text below and copy it.'; }
  });
  windowId = (await chrome.windows.getCurrent()).id;
  // What the browser says about the folder before anything here has asked for access, once for each run of the browser
  const run = await thisRun();
  ({ atStart } = await chrome.storage.session.get('atStart'));
  if (!atStart || atStart.run !== run) {
    const kept = await keptFolder();
    atStart = { run, folder: !!kept, permission: await permission(kept) };
    await chrome.storage.session.set({ atStart });
  }
  chrome.storage.onChanged.addListener((changes, area) => { if (area === 'local') render(); });
  await render();
  document.body.dataset.ready = '1';
})();
