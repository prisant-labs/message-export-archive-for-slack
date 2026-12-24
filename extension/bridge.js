// Runs in the extension's isolated world on Slack pages. Marks the page so the panel knows it is
// inside the extension, and answers the panel's storage and download requests:
// storage -> chrome.storage.local (kept when the browser clears site data), downloads -> background.js.
// Message format 2 ('req2'/'res2'): a bridge left in the tab by an older version of the extension
// (format 1) cannot answer, so it can never save a file twice or ignore a request it does not know.
(() => {
  const version = chrome.runtime.getManifest().version;
  // The version the browser has loaded. It can be older than the files on disk, which are read fresh on
  // every click of the toolbar button, until the extension is reloaded: the panel compares the two.
  document.documentElement.dataset.chatExportExtension = version;
  const cur = globalThis.__chatExportBridge;
  if (cur && cur.version === version) return; // this version is already running in this tab
  const me = { version };
  globalThis.__chatExportBridge = me; // a newer copy takes over: this one then stops answering
  document.documentElement.dataset.chatExportBridge = '2';
  const P = 'kv:';
  const area = chrome.storage.local;
  const allKeys = async () => Object.keys(await area.get(null)).filter((k) => k.startsWith(P));
  const ops = {
    get: async ({ key }) => (await area.get(P + key))[P + key],
    set: async ({ key, value }) => { await area.set({ [P + key]: value }); },
    setMany: async ({ items }) => { const o = {}; for (const [k, v] of items) o[P + k] = v; await area.set(o); },
    del: async ({ key }) => { await area.remove(P + key); },
    keys: async () => (await allKeys()).map((k) => k.slice(P.length)),
    wipe: async () => { await area.remove(await allKeys()); },
    restore: async () => (await chrome.runtime.sendMessage({ op: 'restore' })) || { value: null, why: 'no answer from the extension' },
    viewer: async ({ settings }) => (await chrome.runtime.sendMessage({ op: 'viewer', settings: !!settings })) || { why: 'no answer from the extension' },
    download: async ({ name, blob }) => {
      const url = URL.createObjectURL(blob);
      try {
        const r = await chrome.runtime.sendMessage({ op: 'download', url, name });
        if (!r || r.error) throw new Error(r ? r.error : 'no answer from the extension');
        return true;
      } finally { setTimeout(() => URL.revokeObjectURL(url), 60000); }
    },
  };
  window.addEventListener('message', async (e) => {
    if (e.source !== window || !e.data || e.data.chatExportBridge !== 'req2' || !ops[e.data.op]) return;
    if (globalThis.__chatExportBridge !== me) return; // replaced by a newer copy
    if (!chrome.runtime || !chrome.runtime.id) return; // left behind by a reloaded extension: let the new bridge answer
    const { id, op } = e.data;
    try {
      const value = await ops[op](e.data);
      window.postMessage({ chatExportBridge: 'res2', id, value }, location.origin);
    } catch (err) {
      window.postMessage({ chatExportBridge: 'res2', id, error: String((err && err.message) || err) }, location.origin);
    }
  });
})();
