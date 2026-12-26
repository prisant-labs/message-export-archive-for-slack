// Makes a copy of the extension that works on the fake Slack, for trying it by hand. The real one works on Slack only.
//
//   node tests/extension_for_mock.mjs [port]
//
// Then load tests/out/extension in a separate browser profile, start the mock, and press the toolbar button on
// http://127.0.0.1:8765/client/T0MOCK/C0MOCK1?noload=1
import { rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyExtension } from './browser_tools.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const to = path.join(here, 'out', 'extension'), origin = `http://127.0.0.1:${process.argv[2] || 8765}`;
rmSync(to, { recursive: true, force: true });
copyExtension(path.join(here, '..', 'extension'), to, origin);
console.log(`Load this folder: ${to}\nIt works on ${origin} only.`);
