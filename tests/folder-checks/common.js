// Shared by the page and the background worker: the picked folder, kept in the extension's own database (ordinary
// extension storage can't hold it), and writing into it.
const database = () => new Promise((res, rej) => {
  const r = indexedDB.open('folder-checks', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('kv');
  r.onsuccess = () => res(r.result);
  r.onerror = () => rej(r.error);
});
const stored = async (mode, run) => {
  const db = await database();
  return new Promise((res, rej) => {
    const t = db.transaction('kv', mode), q = run(t.objectStore('kv'));
    t.oncomplete = () => { db.close(); res(q.result); };
    t.onabort = () => { db.close(); rej(t.error); };
  });
};
const keepFolder = (folder) => stored('readwrite', (s) => s.put(folder, 'folder'));
const keptFolder = () => stored('readonly', (s) => s.get('folder'));

const write = async (folder, name, data) => {
  const w = await (await folder.getFileHandle(name, { create: true })).createWritable();
  await w.write(data);
  await w.close();
};
const read = async (folder, name) => new Uint8Array(await (await (await folder.getFileHandle(name)).getFile()).arrayBuffer());
const sha256 = async (bytes) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
