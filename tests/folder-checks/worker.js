// The background worker: the toolbar button opens the checks, and a large file arrives here in pieces and is written
// into the picked folder. It touches no web page.
importScripts('common.js');

chrome.action.onClicked.addListener(() => chrome.tabs.create({ url: 'page.html' }));

// Messages between the parts of an extension are text, so a piece comes as base64.
const bytesOf = (text) => {
  const s = atob(text), bytes = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
  return bytes;
};

let pieces = [];
const save = async ({ name, size, count }) => {
  if (pieces.length !== count || pieces.includes(undefined)) throw new Error('not every piece arrived');
  const bytes = new Uint8Array(await new Blob(pieces).arrayBuffer());
  pieces = [];
  if (bytes.length !== size) throw new Error(`${bytes.length} bytes arrived of ${size}`);
  const arrived = await sha256(bytes);
  try {
    const folder = await keptFolder();
    await write(folder, name, bytes);
    return { arrived, onDisk: await sha256(await read(folder, name)) };
  } catch (e) { return { arrived, refused: `${e.name}: ${e.message}` }; }
};

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (sender.id !== chrome.runtime.id || !msg) return false;
  if (msg.op === 'piece') {
    if (msg.i === 0) pieces = [];
    pieces[msg.i] = bytesOf(msg.data);
    reply(true);
    return false;
  }
  if (msg.op !== 'save') return false;
  save(msg).then(reply, (e) => reply({ error: `${e.name}: ${e.message}` }));
  return true;
});
