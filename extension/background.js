// Message Archive extension: the toolbar button opens the panel in the Slack tab (or opens Slack), and
// downloads asked for by the panel are saved into <downloads folder>/chat-export/ with no dialog.
//
// The extension has no standing access to any site. Pressing its button lends it the open tab ("activeTab"), and the
// browser takes that back when the tab leaves Slack. Nothing of it is in a Slack page before the button is pressed.
const SLACK = 'https://app.slack.com';
const onSlack = (url) => { try { return new URL(url).origin === SLACK; } catch (e) { return false; } };
// Requests come from the panel in a Slack tab. The page's own code cannot send any: it is not part of this extension. origin stays readable after the lent access has ended, tab.url does not.
const fromSlack = (sender) => sender.id === chrome.runtime.id && !!sender.tab && sender.origin === SLACK;

chrome.action.onClicked.addListener(async (tab) => {
  if (!tab.id || !onSlack(tab.url)) {
    const [open] = await chrome.tabs.query({ url: `${SLACK}/*` }); // finds only tabs where the button was pressed before
    if (open) { await chrome.tabs.update(open.id, { active: true }); await chrome.windows.update(open.windowId, { focused: true }); }
    else await chrome.tabs.create({ url: `${SLACK}/client` });
    return;
  }
  await openPanel(tab.id);
});

// The panel runs in the extension's own world of the tab, where Slack's code and its variables do not reach.
async function openPanel(tabId) {
  if (await oldPanelStays(tabId)) return;
  await chrome.scripting.executeScript({ target: { tabId }, files: ['panel.js'] });
}

// Up to version 1.5.4 the panel ran among the page's own scripts. One may still be in a tab that was open during the
// update, and only a script that runs there can ask it what it is doing, or stop it. Slack's code could change what it
// answers; that can keep a panel from opening, or close an old one, and nothing else.
async function oldPanelStays(tabId) {
  const inPage = async (func) => (await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func }))[0].result;
  const say = async (func, text) => (await chrome.scripting.executeScript({ target: { tabId }, func, args: [text] }))[0].result;
  const old = await inPage(() => {
    const p = window.__chatExport, host = document.getElementById('chat-export-host');
    if (!p || !host) return null;
    const running = !!(p.isRunning && p.isRunning());
    if (running && p.show) p.show();
    // Messages of a cancelled save that it still offers to save. They can be the only copy, when the storage was cleared since.
    const holds = !!(host.shadowRoot && host.shadowRoot.querySelector('[data-act=save-collected]'));
    return { version: String(p.version), running, holds };
  });
  if (!old) return false;
  const name = /^[\d.]{1,12}$/.test(old.version) ? `version ${old.version}` : 'an earlier version';
  if (old.running) {
    await say((text) => alert(text), `Message Archive was updated, and the panel in this tab is still from ${name}. It is working, or holds an update that is not saved. Finish or cancel that first, then press the button again.\n\nIf it says that the extension stopped answering, it can no longer save: reload this tab. Nothing was marked as saved that is not, and an unfinished save is offered again.`);
    return true;
  }
  // It stored an unfinished save as it went. What it holds itself can be one step ahead of that, so the person decides.
  const unfinished = Object.keys(await chrome.storage.local.get(null)).some((k) => /^kv:(o:[^:]+:)?checkpoint$/.test(k));
  if ((unfinished || old.holds) && !await say((text) => confirm(text), `Message Archive was updated, and the panel in this tab is still from ${name}. There is an unfinished save.\n\nReplace the old panel with the new one? The new one offers the unfinished save as far as it was stored, which can be one step less than the old panel holds.`)) return true;
  await inPage(() => {
    const p = window.__chatExport;
    if (p.stop) p.stop();
    else { document.getElementById('chat-export-host').remove(); delete window.__chatExport; } // before 1.0.2
  });
  return false;
}

// Wait for a download to finish so the panel only records files that were really written.
const finished = (id) => new Promise((resolve) => {
  const done = (state, error) => { chrome.downloads.onChanged.removeListener(watch); resolve({ id, state, error }); };
  const watch = (d) => {
    if (d.id !== id || !d.state) return;
    if (d.state.current === 'complete') done('complete');
    else if (d.state.current === 'interrupted') done('interrupted', d.error && d.error.current);
  };
  chrome.downloads.onChanged.addListener(watch);
  chrome.downloads.search({ id }).then(([d]) => {
    if (d && d.state === 'complete') done('complete');
    else if (d && d.state === 'interrupted') done('interrupted', d.error);
  });
});

// The name a download was written under, without its folder: the browser picks another one when the name is taken.
const nameOf = (d) => String((d && d.filename) || '').split(/[\\/]/).pop();

// The copy of archive/restore-watchlist.json that merge.py keeps in this folder (read fresh each
// time: an unpacked extension serves its files from disk). null when there is none.
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (!msg || msg.op !== 'restore' || !fromSlack(sender)) return false;
  // Answers { value, why }: why says what was wrong when there is nothing to offer.
  fetch(chrome.runtime.getURL('restore-watchlist.json'), { cache: 'no-store' })
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error(r.status === 404 ? 'no restore file in the extension folder yet (run a merge)' : `reading it failed (HTTP ${r.status})`))))
    // The viewer's address stays here: the panel has no use for a path on this computer.
    .then((j) => { if (j) delete j.viewer; reply(j && Array.isArray(j.items) ? { value: j } : { value: null, why: 'the restore file has no list in it' }); })
    // A file that is not there fails like a network error ("Failed to fetch"), not as a 404.
    .catch((e) => reply({ value: null, why: /restore file|HTTP/.test(e.message) ? e.message
      : e instanceof TypeError ? `no restore file in the extension folder yet, or the browser could not read it (${e.message})` : `could not read the restore file (${e.message})` }));
  return true;
});

// The panel's Viewer button: open the archive's viewer.html in a new tab. merge.py writes its address
// into the same file as the restore copy. The panel only asks; it can neither choose nor learn the address.
// Opening a local file needs "Allow access to file URLs", which the browser may have off for this extension:
// then this answers { why: 'access' }, and asking again with settings opens the page with that switch.
async function openViewer(tab, settings) {
  const at = { index: tab.index + 1, windowId: tab.windowId };
  if (settings) { await chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}`, ...at }); return { ok: true }; }
  let file;
  try {
    const r = await fetch(chrome.runtime.getURL('restore-watchlist.json'), { cache: 'no-store' });
    file = r.ok ? await r.json() : null;
  } catch (e) { file = null; }
  const url = file && file.viewer;
  if (!/^file:\/\/.*\/viewer\.html$/.test(url || '')) return { why: 'merge' };
  if (!(await chrome.extension.isAllowedFileSchemeAccess())) return { why: 'access' };
  await chrome.tabs.create({ url, ...at });
  return { ok: true };
}
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (!msg || msg.op !== 'viewer' || !fromSlack(sender)) return false;
  openViewer(sender.tab, msg.settings).then(reply, (e) => reply({ why: e.message }));
  return true;
});

// The panel saves only files that it has just made, and their addresses begin like this. Nothing else is downloaded, or asked about.
const madeByPanel = (url) => typeof url === 'string' && url.startsWith(`blob:${SLACK}/`);
const NOT_MADE = 'only a file that the panel made can be saved';

// How a download the panel asked for ended, for when the browser stopped this worker before it could answer.
// The address is the panel's own and is used once, so it names one download.
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (!msg || msg.op !== 'downloaded' || !fromSlack(sender)) return false;
  if (!madeByPanel(msg.url)) { reply({ error: NOT_MADE }); return false; }
  chrome.downloads.search({}).then((all) => {
    const d = all.find((x) => x.url === msg.url);
    if (!d) reply({ error: 'the browser has no record of this download' });
    else if (d.state === 'complete' && d.exists === false) reply({ error: 'download finished, but its file is gone' });
    else if (d.state === 'interrupted') reply({ error: `download interrupted${d.error ? ': ' + d.error : ''}` });
    else reply({ id: d.id, state: d.state, name: nameOf(d) });
  }).catch((e) => reply({ error: e.message }));
  return true;
});

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (!msg || msg.op !== 'download' || !fromSlack(sender)) return false;
  if (!madeByPanel(msg.url)) { reply({ error: NOT_MADE }); return false; }
  const name = String(msg.name || 'chat-export-file').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_');
  chrome.downloads.download({ url: msg.url, filename: `chat-export/${name}`, conflictAction: 'uniquify', saveAs: false })
    .then(finished)
    .then(async (r) => reply(r.state === 'complete' ? { ...r, name: nameOf((await chrome.downloads.search({ id: r.id }))[0]) } : { error: `download ${r.state}${r.error ? ': ' + r.error : ''}` }))
    .catch((e) => reply({ error: e.message }));
  return true;
});
