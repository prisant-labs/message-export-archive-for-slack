/*
 * Message Export & Archive for Slack - capture panel (v1.8.0)
 * MIT License, Copyright (c) 2026 prisant-labs. See LICENSE.
 *
 * Loaded by the Message Archive extension (extension/ folder, Load unpacked) into a signed-in
 * https://app.slack.com tab when its toolbar button is clicked. It runs in the extension's own world there
 * (Chrome's "isolated world"), so Slack's own code cannot reach it. The panel keeps
 * its data in the extension's own storage and saves files through the browser's downloads, into a
 * chat-export subfolder of the downloads folder. Run any other way (for example as a DevTools
 * Snippet, for development), it falls back to page storage and ordinary downloads.
 * Opens a floating panel. Captures a conversation or thread as one JSON file
 * (a normal browser download). merge.py turns the downloads into an archive.
 *
 * Spec: docs/SPEC.md   How to use: docs/USAGE.md
 *
 * Safety:
 * - The Slack session token is read from the page and kept in memory only.
 *   It is never written to browser storage, a capture file or the history.
 * - Calls go only to Slack's own API and file addresses. Files Slack only links to are listed, not fetched.
 * - Pacing and limits keep volume modest. Nothing here disguises automation.
 */
(() => {
  'use strict';

  const TOOL_VERSION = '1.8.0';
  const FORMAT_VERSION = 1;

  // Running the panel again: same version brings the panel back; a different version replaces the
  // loaded one, unless a capture is running in it.
  const prior = window.__chatExport;
  if (prior && prior.show) {
    if (prior.version === TOOL_VERSION) { prior.show(); return; }
    if (prior.isRunning && prior.isRunning()) {
      prior.show();
      alert(`Message Archive: a capture is running in the loaded version (v${prior.version}). Let it finish or Cancel it, then open the panel again to load v${TOOL_VERSION}.`);
      return;
    }
    if (prior.stop) prior.stop();
    else {
      // Versions before 1.0.2 have no stop(): remove their panel; their timers stop when the tab reloads.
      const old = document.getElementById('chat-export-host');
      if (old) old.remove();
      delete window.__chatExport;
      console.info(`Message Archive: replaced v${prior.version || '?'} with v${TOOL_VERSION}. Reloading the Slack tab clears anything left from the old version.`);
    }
  }
  // A panel this one cannot see into, because it runs somewhere else in this tab. One that was left behind when the
  // extension was loaded again makes room when it is asked (see "Losing the extension"). background.js has dealt with
  // those of 1.5.4 and before. What is still here is another copy of the extension, and two would work against each other.
  const HOST_ID = 'chat-export-host', MAKE_ROOM = 'chat-export-make-room';
  if (document.getElementById(HOST_ID)) {
    document.getElementById(HOST_ID).dispatchEvent(new Event(MAKE_ROOM));
    if (document.getElementById(HOST_ID)) {
      alert('Message Archive: another copy of this panel is open in this tab. Use that one, or reload the tab and press the button again.');
      return;
    }
  }

  // ------------------------------------------------------------------
  // Small helpers
  // ------------------------------------------------------------------
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const nowIso = () => new Date().toISOString();
  const pad = (n) => String(n).padStart(2, '0');
  const localDay = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const stamp = (d = new Date()) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0; return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  }));
  const tsNum = (ts) => parseFloat(ts || '0');
  const tsDate = (ts) => new Date(tsNum(ts) * 1000);
  const fmtDate = (d) => d ? `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` : '';
  const fmtDateTime = (d) => d ? `${fmtDate(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}` : '';
  const fmtDuration = (ms) => {
    const s = Math.round(ms / 1000);
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
  };
  const fmtMB = (bytes) => `${(bytes / 1048576).toFixed(bytes < 10485760 ? 1 : 0)} MB`;
  const scrub = (s) => String(s == null ? '' : s).replace(/xox[a-z]-[A-Za-z0-9-]+/g, 'xox?-[hidden]');
  const slug = (s) => (String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)) || 'conversation';
  // A name that has to be cut keeps its ending (.docx), and never ends in half an emoji
  const safeFile = (s) => {
    const name = String(s || 'file').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_');
    const end = name.length > 120 ? (name.match(/\.[A-Za-z0-9]{1,10}$/) || [''])[0] : '';
    return name.slice(0, 120 - end.length).replace(/[\ud800-\udbff]$/, '') + end;
  };
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  class CancelError extends Error { constructor() { super('Cancelled'); this.kind = 'cancel'; } }
  class LimitError extends Error { constructor(reason) { super(reason); this.kind = 'limit'; this.reason = reason; } }
  // A file that is not known to be on disk. unsure: the extension did not say, so it may be there after all.
  class SaveError extends Error { constructor(text, why, unsure) { super(text); this.kind = 'save'; this.why = why; this.unsure = unsure; } }
  class ApiError extends Error { constructor(method, code) { super(`${method}: ${code}`); this.kind = 'api'; this.code = code; this.method = method; } }

  // ------------------------------------------------------------------
  // Storage. Inside the extension: the extension's own storage (it survives the browser clearing site data on
  // close). Otherwise: an IndexedDB key-value store on the page (separate database from Slack's).
  // ------------------------------------------------------------------
  // Inside the extension the panel runs in the extension's own world: it shares the page's elements with Slack's code,
  // and none of its variables. This is settled once, here. A panel whose extension was loaded again has no chrome.*
  // any more, and must not take itself for one outside the extension: that one counts an ordinary download as saved.
  const EXT = typeof chrome === 'object' && !!chrome && !!chrome.runtime && !!chrome.runtime.id && !!chrome.storage;
  const RUNNING = EXT ? chrome.runtime.getManifest().version : ''; // the version the browser has loaded
  // Version 1.5.4 and before, still loaded after its files were replaced, starts this file among the page's own scripts.
  // It leaves its version on the page first. Going on would use page storage, where nothing that was saved is known.
  const before = document.documentElement.dataset.chatExportExtension;
  if (!EXT && before) {
    alert(`Message Archive: reload the extension to finish updating. The browser is still running version ${before}; the files are ${TOOL_VERSION}. Open the browser's extensions page, press Reload on Message Export & Archive for Slack, then reload this tab and press the toolbar button.`);
    return;
  }
  const extensionGone = () => EXT && !(chrome.runtime && chrome.runtime.id);

  const Ext = EXT ? (() => {
    const P = 'kv:';
    const GONE = 'the extension was reloaded or updated';
    const seen = new Map(); // what each record held last, for finishing up after the extension has gone
    const waiting = new Set();
    // Every call to the extension: it fails when no answer comes in time, or when the extension goes away meanwhile.
    const call = (op, work, ms = 20000) => new Promise((res, rej) => {
      const done = (f) => (v) => { clearTimeout(timer); waiting.delete(stop); f(v); };
      const stop = done(rej);
      const timer = setTimeout(() => stop(new Error(`the extension did not answer (${op})`)), ms);
      waiting.add(stop);
      (async () => work())().then(done(res), (e) => stop(extensionGone() ? new Error(GONE) : e));
    });
    const put = (op, items) => call(op, () => chrome.storage.local.set(Object.fromEntries(items.map(([k, v]) => [P + k, v])))).then(() => { for (const [k, v] of items) seen.set(k, v); });
    const allKeys = async () => Object.keys(await chrome.storage.local.get(null)).filter((k) => k.startsWith(P));
    const ask = (msg) => (async () => chrome.runtime.sendMessage(msg))().catch(() => null); // null: nobody answered
    return {
      get: async (k) => {
        if (extensionGone()) return seen.get(k);
        const v = await call('get', async () => (await chrome.storage.local.get(P + k))[P + k]);
        seen.set(k, v);
        return v;
      },
      set: (k, v) => put('set', [[k, v]]),
      setMany: (items) => put('setMany', items),
      del: (k) => call('del', () => chrome.storage.local.remove(P + k)).then(() => { seen.delete(k); }),
      keys: () => call('keys', async () => (await allKeys()).map((k) => k.slice(P.length))),
      wipe: () => call('wipe', async () => chrome.storage.local.remove(await allKeys())).then(() => seen.clear()),
      restore: () => call('restore', async () => (await chrome.runtime.sendMessage({ op: 'restore' })) || { value: null, why: 'no answer from the extension' }),
      viewer: (settings) => call('viewer', async () => (await chrome.runtime.sendMessage({ op: 'viewer', settings: !!settings })) || { why: 'no answer from the extension' }),
      // Ends well only once the browser has written the file, and gives the name it has there
      download: (name, blob) => call('download', async () => {
        const url = URL.createObjectURL(blob);
        try {
          let r = await ask({ op: 'download', url, name });
          // The browser may stop the background worker while a download runs, for example behind a Save dialog, and
          // then no answer comes. The download itself goes on, so ask how it ended.
          for (let lost = r ? 0 : 1; !r || r.state === 'in_progress';) {
            if (lost > 5) throw new Error('no answer from the extension');
            await sleep(1000);
            r = await ask({ op: 'downloaded', url });
            lost = r ? 0 : lost + 1;
          }
          if (r.state !== 'complete') throw new Error(r.error || 'no answer from the extension');
          return r.name || name; // a worker from before an update names none
        } finally { setTimeout(() => URL.revokeObjectURL(url), 60000); }
      }, 600000),
      // The extension has gone: everything still waiting for it fails now
      gone: () => { for (const stop of [...waiting]) stop(new Error(GONE)); },
    };
  })() : null;

  // The browser reads this file fresh from disk on every click, but keeps running the rest of the
  // extension (background.js) as it was when last loaded. After an update, the two differ until the
  // extension is reloaded on the browser's extensions page. Returns the version still running, or ''.
  const staleExtension = () => (RUNNING !== TOOL_VERSION ? RUNNING : '');
  const EXT_PAGE = /\bEdg\//.test(navigator.userAgent) ? 'edge://extensions' : 'chrome://extensions';

  const PAGE_DB = (() => {
    let dbp = null;
    const open = () => {
      dbp = dbp || new Promise((res, rej) => {
        const r = indexedDB.open('chat-export', 1);
        r.onupgradeneeded = () => r.result.createObjectStore('kv');
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
      return dbp;
    };
    const run = async (mode, fn) => {
      const db = await open();
      return new Promise((res, rej) => {
        const t = db.transaction('kv', mode);
        const req = fn(t.objectStore('kv'));
        t.oncomplete = () => res(req ? req.result : undefined);
        t.onerror = () => rej(t.error);
        t.onabort = () => rej(t.error);
      });
    };
    return {
      get: (k) => run('readonly', (s) => s.get(k)),
      set: (k, v) => run('readwrite', (s) => { s.put(v, k); return null; }),
      setMany: (items) => run('readwrite', (s) => { for (const [k, v] of items) s.put(v, k); return null; }),
      del: (k) => run('readwrite', (s) => { s.delete(k); return null; }),
      keys: () => run('readonly', (s) => s.getAllKeys()),
      // Emptied, not deleted: a deletion would wait for every other tab that has it open
      wipe: () => run('readwrite', (s) => { s.clear(); return null; }),
    };
  })();

  // Everything stored, whoever it belongs to. Only the upgrade, the full export and import, and Forget all
  // local data use this directly.
  const RAW = Ext || PAGE_DB;

  // Stored data belongs to one person in one workspace. Conversation IDs do not say which: a channel two
  // companies share has the same ID in both. The owner is part of every key, added here and nowhere else.
  // `sure` is true once Slack itself has said who is signed in (auth.test). Until then the panel shows the
  // last person known for this workspace, and stores nothing.
  const SHARED = /^(settings|agreed|exports|owners|assigned|calls:.*)$/;
  const OWNED = /^(watch|history|checkpoint|(conv|threads|missing|files-missing|user|conv-name):.*)$/; // also what versions before 1.5.4 stored without an owner
  // ids: how an archive can name this person (an organisation has its own ID beside the one of the workspace).
  const Owner = { id: null, sure: false, ids: [] };
  let forgotten = 0; // how often the local data was forgotten. What began before that writes no records and calls no more
  const storeOf = ({ id, sure, ids }) => {
    const made = forgotten;
    const key = (k) => {
      if (SHARED.test(k)) return k;
      if (made !== forgotten) throw new Error('The local data was forgotten meanwhile, so nothing was stored.');
      if (!sure) throw new Error('Not connected to Slack yet, so nothing was stored. Press Test connection and try again.');
      return `o:${id}:${k}`;
    };
    return {
      owner: id, ids, key,
      get: async (k) => (SHARED.test(k) ? RAW.get(k) : id ? RAW.get(`o:${id}:${k}`) : undefined),
      set: async (k, v) => RAW.set(key(k), v),
      setMany: async (items) => RAW.setMany(items.map(([k, v]) => [key(k), v])), // all of them, or none
      del: async (k) => RAW.del(key(k)),
    };
  };
  // The store of the person who is signed in now. An operation takes it once, when it starts, and uses it for all it
  // reads and writes: while it waits, someone else can sign in, or the tab can move to another workspace.
  const myStore = () => storeOf(Owner);
  const DB = storeOf({ id: null, sure: false, ids: [] }); // only what everyone shares

  // First run inside the extension: move anything the page store still holds (watch list, history,
  // since-last-save points) into the extension's storage. The page copy is left as it was. Only what those early versions
  // stored there is taken: code in the page can put anything there, such as an unfinished save filed under a person.
  const moveIntoExtension = async () => {
    if (!EXT) return 0;
    if ((await RAW.keys()).some((k) => k !== 'agreed')) return 0;
    let keys = [];
    try { keys = await PAGE_DB.keys(); } catch (e) { return 0; }
    const items = [];
    for (const k of keys) if (k !== 'checkpoint' && (OWNED.test(k) || /^(settings|exports|calls:[\d-]+)$/.test(k))) {
      const v = await PAGE_DB.get(k);
      if (v && k.startsWith('conv:')) ['saved', 'asked', 'leftOut', 'unsure', 'fingerprint', 'checkedAt'].forEach((x) => delete v[x]); // which periods were saved is worked out from the history
      items.push([k, v]);
    }
    if (items.length) await RAW.setMany(items);
    return items.length;
  };

  const DEFAULTS = {
    delayMs: 1300, jitter: 0.4,
    maxMessages: 10000, maxThreads: 400, maxCallsRun: 800, maxCallsDay: 2000,
    maxFileMB: 25, maxRunMB: 250,
    recheckDays: 14, confirmMinutes: 2, pageSize: 200, downloadsDir: '~/Downloads', toolDir: '', zipAttachments: true, batchZip: true,
    panelMode: 'float', dockPush: true, dockWidth: 420,
    apiBase: '', sendCookies: true,
  };
  let settings = { ...DEFAULTS };
  // One save and one file: a zip is put together in memory, and the format ends at 4 GB
  const MAX_SIZE_MB = 1000;
  // Sizes as they may be used, whoever wrote them: the Settings tab, an earlier version or an imported file
  const capSizes = (s) => {
    for (const k of ['maxFileMB', 'maxRunMB']) if (k in s) s[k] = Number(s[k]) >= 0 ? Math.min(MAX_SIZE_MB, Number(s[k])) : DEFAULTS[k];
    return s;
  };
  const loadSettings = async () => { settings = capSizes({ ...DEFAULTS, ...((await DB.get('settings')) || {}) }); };
  const saveSettings = async () => DB.set('settings', settings);

  // ------------------------------------------------------------------
  // Slack session (memory only)
  // ------------------------------------------------------------------
  // /client/<team>/<conversation>[/thread/<conversation>-<ts>], also with a view segment before the
  // conversation (such as /dms/<id>). A path with no conversation ID (the DMs list) gives channel null.
  const parseClientPath = (path = location.pathname) => {
    const m = path.match(/^\/client\/([A-Z0-9]+)(\/.*)?$/);
    if (!m) return null;
    const segs = (m[2] || '').split('/').filter(Boolean);
    const ti = segs.indexOf('thread');
    const tm = ti >= 0 && segs[ti + 1] ? segs[ti + 1].match(/^([A-Z0-9]+)-([0-9]+\.[0-9]+)$/) : null;
    const channel = segs.slice(0, ti >= 0 ? ti : segs.length).find((x) => /^[CDG][A-Z0-9]{6,}$/.test(x)) || null;
    return { teamOrEnt: m[1], channel, threadChannel: tm ? tm[1] : null, threadTs: tm ? tm[2] : null };
  };

  // A link to a message or a conversation at a Slack address, or null
  const parseMessageLink = (link) => {
    try {
      if (!isSlackAddress(link.trim())) return null;
      const u = new URL(link.trim());
      const m = u.pathname.match(/\/archives\/([A-Z0-9]+)\/p([0-9]{10})([0-9]{6})/);
      if (m) {
        const ts = `${m[2]}.${m[3]}`;
        return { channel: m[1], ts, threadTs: u.searchParams.get('thread_ts') || ts };
      }
      const only = u.pathname.match(/^\/archives\/([CDG][A-Z0-9]{6,})\/?$/);
      if (only) return { channel: only[1], ts: null, threadTs: null };
      const c = parseClientPath(u.pathname);
      if (c && c.threadTs) return { channel: c.threadChannel, ts: c.threadTs, threadTs: c.threadTs };
      if (c && c.channel && !/\/thread(\/|$)/.test(u.pathname)) return { channel: c.channel, ts: null, threadTs: null }; // half a thread link is no link
    } catch (e) { /* not a URL */ }
    return null;
  };

  // The session token goes to Slack only: slack.com, its subdomains, or the origin of the Slack page itself.
  const isSlackAddress = (address) => {
    try {
      const u = new URL(address);
      if (u.username || u.password) return false;
      return u.origin === location.origin || (u.protocol === 'https:' && !u.port && /^([a-z0-9-]+\.)*slack\.com$/.test(u.hostname));
    } catch (e) { return false; }
  };
  // Every call that carries the token gets its address and options here. It throws before anything is sent,
  // and a redirect is an error, because following one could pass the token on to another site.
  let unloaded = false; // then whatever was still being looked up ends here
  const tokenCall = (apiBase, method, body) => {
    if (unloaded) throw new CancelError();
    const url = apiBase + method;
    if (!isSlackAddress(url)) throw new Error('Stopped: the session token is only sent to Slack addresses.');
    return [url, { method: 'POST', body, credentials: settings.sendCookies ? 'include' : 'omit', redirect: 'error' }];
  };

  const Session = (() => {
    let s = null; // { teamId, token, team, apiBase }
    const read = () => {
      let cfg = null;
      try { cfg = JSON.parse(localStorage.getItem('localConfig_v2') || 'null'); } catch (e) { cfg = null; }
      if (!cfg || !cfg.teams) throw new Error('No Slack session found on this page. Open Slack at app.slack.com and sign in first.');
      const p = parseClientPath();
      let teamId = p && cfg.teams[p.teamOrEnt] ? p.teamOrEnt : null;
      // The address names a workspace this browser is not signed in to: using another one would read and record a
      // shared channel as the wrong person. An organisation (Enterprise Grid) lists its workspaces in its own way.
      const grid = Object.entries(cfg.teams).some(([id, x]) => id[0] === 'E' || (x && x.enterprise_id));
      if (!teamId && p && p.teamOrEnt[0] === 'T' && !grid) throw new Error('This browser is not signed in to the workspace in the address. Sign in to it in Slack, then press Test connection.');
      if (!teamId && s && cfg.teams[s.teamId]) teamId = s.teamId; // the address does not say: stay with the one in use
      if (!teamId && cfg.lastActiveTeamId && cfg.teams[cfg.lastActiveTeamId]) teamId = cfg.lastActiveTeamId;
      if (!teamId) { const ids = Object.keys(cfg.teams); if (ids.length === 1) teamId = ids[0]; }
      if (!teamId) throw new Error('Could not tell which Slack workspace this tab is for. Open a conversation in the workspace first.');
      const team = cfg.teams[teamId];
      if (!team || !team.token) throw new Error('This workspace has no session token in the page. Reload Slack and try again.');
      return { teamId, token: team.token, team };
    };
    // API addresses the Slack page itself has already called (most used first), from the browser's own request timings.
    const discovered = () => {
      try {
        const seen = new Map();
        for (const e of performance.getEntriesByType('resource')) {
          const m = /^(https:\/\/[^/?#]+\/api\/)[a-zA-Z]+\.[a-zA-Z.]+/.exec(e.name || '');
          if (m) seen.set(m[1], (seen.get(m[1]) || 0) + 1);
        }
        return [...seen.entries()].sort((a, b) => b[1] - a[1]).map((x) => x[0]);
      } catch (e) { return []; }
    };
    const candidates = (team) => {
      const list = [];
      if (settings.apiBase) list.push(settings.apiBase);
      list.push(...discovered());
      if (team.url) list.push(team.url.replace(/\/?$/, '/') + 'api/');
      if (team.domain) list.push(`https://${team.domain}.slack.com/api/`);
      if (/^https:\/\//.test(location.origin)) list.push(location.origin + '/api/');
      list.push('https://slack.com/api/');
      return [...new Set(list.map((b) => b.replace(/\/?$/, '/')))].filter(isSlackAddress);
    };
    return {
      get: () => s,
      drop: () => { s = null; },
      // The workspace this tab is for, read from the page without asking Slack, or null
      here: () => { try { return read().teamId; } catch (e) { return null; } },
      // True when the tab has moved to another workspace, or someone else signed in, since the panel connected
      changed: () => { try { const r = read(); return !s || r.teamId !== s.teamId || r.token !== s.token; } catch (e) { return true; } },
      info: () => s && { teamId: s.teamId, name: s.team.name || '', url: s.team.url || '', enterpriseId: s.team.enterprise_id || null, apiBase: s.apiBase },
      // Try each API base with auth.test until one answers ok.
      connect: async () => {
        const base = read();
        const tried = [], made = forgotten;
        for (const apiBase of candidates(base.team)) {
          if (made !== forgotten) throw new CancelError();
          try {
            const fd = new FormData();
            fd.append('token', base.token);
            const call = tokenCall(apiBase, 'auth.test', fd);
            await Budget.add(1);
            const res = await fetch(...call);
            const j = await res.json();
            if (j.ok && made === forgotten) { // an answer that comes after the local data was forgotten signs nobody in
              const owner = `${j.team_id}/${j.user_id}`;
              // What is running, or collected and not saved yet, still has to be recorded as the first person's
              if (Owner.sure && owner !== Owner.id && (isBusy() || (batch && batch.held.length))) throw new Error('this tab is signed in to another workspace or account now, and a capture or update from the first one is not finished. Save or discard it first');
              s = { ...base, apiBase, owner };
              Object.assign(Owner, { id: owner, sure: true, ids: [owner, `${base.teamId}/${j.user_id}`] });
              return j;
            }
            tried.push(`${apiBase}: ${j.error}`);
          } catch (e) { tried.push(`${apiBase}: ${scrub(e.message)}`); }
        }
        if (made !== forgotten) throw new CancelError();
        // Every address failed before answering. One call without cookies or token tells a blocked
        // connection (this fails too) apart from a cookie or cross-site rule (this answers).
        let probe = '';
        if (tried.length && tried.every((t) => /Failed to fetch|NetworkError|Load failed/i.test(t))) {
          const first = candidates(base.team)[0];
          try {
            await Budget.add(1);
            const r = await fetch(first + 'api.test', { method: 'POST', credentials: 'omit' });
            probe = ` Check without cookies (${first}api.test): answered ${r.status}, so the connection works and Slack refused the cookie request.`;
          } catch (e) {
            probe = ` Check without cookies (${first}api.test): also failed, so something is blocking the connection itself.`;
          }
          probe += ' The DevTools Console should have a red line about it (CORS or Content Security Policy): copy that line and send it.';
        }
        throw new Error('Could not reach Slack with this session. Tried: ' + tried.join(' | ') + '.' + probe);
      },
    };
  })();

  // ------------------------------------------------------------------
  // Requests to Slack today, shared by all tabs. Each one is counted just before it is sent, also when it fails:
  // API calls, attachments and sign-in checks. Reading stops at the limit. A sign-in check does not, because
  // without it the panel could not show or finish what it already has.
  // ------------------------------------------------------------------
  const Budget = {
    key: () => `calls:${localDay()}`,
    today: async () => (await DB.get(Budget.key())) || 0,
    check: async () => { if ((await Budget.today()) >= settings.maxCallsDay) throw new LimitError(`Requests per day limit (${settings.maxCallsDay}) reached`); },
    add: async (n = 1) => { const k = Budget.key(); const v = ((await DB.get(k)) || 0) + n; await DB.set(k, v); return v; },
    lastDays: async (days = 14) => {
      const out = [];
      for (let i = days - 1; i >= 0; i--) {
        const d = new Date(); d.setDate(d.getDate() - i);
        out.push({ day: localDay(d), calls: (await DB.get(`calls:${localDay(d)}`)) || 0 });
      }
      return out;
    },
  };

  // ------------------------------------------------------------------
  // API caller with pacing, limits, retries, cancel
  // ------------------------------------------------------------------
  // db and sess: whose records it writes, and whose sign-in it uses. Both stay those of the person it began with.
  const makeCtx = (db = myStore()) => ({ cancelled: false, calls: 0, waits: 0, lastCall: 0, onTick: () => {}, db, sess: Session.get(), made: forgotten });

  const pace = async (ctx) => {
    const base = Math.max(200, Number(settings.delayMs) || DEFAULTS.delayMs);
    const j = Math.min(0.9, Math.max(0, Number(settings.jitter) || 0));
    const wait = base * (1 - j + Math.random() * 2 * j);
    const elapsed = Date.now() - ctx.lastCall;
    if (elapsed < wait) await sleepCancellable(wait - elapsed, ctx);
  };

  const sleepCancellable = async (ms, ctx) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (ctx.cancelled) throw new CancelError();
      await sleep(Math.min(250, end - Date.now()));
    }
  };

  const api = async (method, params, ctx) => {
    const now = Session.get();
    const sess = ctx.sess && (now || {}).owner !== ctx.sess.owner ? ctx.sess : now; // a newer sign-in of the same person will do
    if (!sess) throw new Error('Not connected. Press Test connection first.');
    for (let attempt = 0; attempt < 6; attempt++) {
      if (ctx.cancelled || ctx.made !== forgotten) throw new CancelError();
      if (ctx.calls >= settings.maxCallsRun) throw new LimitError(`API calls per run limit (${settings.maxCallsRun}) reached`);
      await Budget.check();
      await pace(ctx);
      if (ctx.cancelled || ctx.made !== forgotten) throw new CancelError(); // either can come while it waits
      const fd = new FormData();
      fd.append('token', sess.token);
      for (const [k, v] of Object.entries(params || {})) if (v !== undefined && v !== null && v !== '') fd.append(k, String(v));
      const call = tokenCall(sess.apiBase, method, fd); // outside the try: a refused address is not retried
      let res;
      ctx.lastCall = Date.now();
      ctx.calls++;
      await Budget.add(1);
      try {
        res = await fetch(...call);
      } catch (e) {
        if (attempt >= 4) throw new LimitError(`Network error on ${method} after retries: ${scrub(e.message)}`);
        await sleepCancellable(2000 * 2 ** attempt, ctx);
        continue;
      }
      ctx.onTick();
      if (res.status === 429) {
        const ra = Number(res.headers.get('Retry-After')) || 30;
        ctx.waits++;
        ctx.onTick(`Slack asked to slow down, waiting ${ra}s`);
        await sleepCancellable(ra * 1000 * (1 + Math.random() * 0.2), ctx);
        continue;
      }
      let j;
      try { j = await res.json(); } catch (e) { throw new ApiError(method, `bad response (HTTP ${res.status})`); }
      if (!j.ok) {
        if (j.error === 'ratelimited') {
          ctx.waits++;
          ctx.onTick('Slack asked to slow down, waiting 30s');
          await sleepCancellable(30000 * (1 + Math.random() * 0.2), ctx);
          continue;
        }
        throw new ApiError(method, j.error || 'unknown_error');
      }
      return j;
    }
    throw new LimitError(`${method} kept failing after retries`);
  };

  // ------------------------------------------------------------------
  // Names cache (people and conversations)
  // ------------------------------------------------------------------
  const NAME_TTL_DAYS = 30;
  const Names = {
    user: async (db, id) => db.get(`user:${id}`),
    conv: async (db, id) => db.get(`conv-name:${id}`),
    putUser: async (db, id, rec) => db.set(`user:${id}`, rec),
    putConv: async (db, id, rec) => db.set(`conv-name:${id}`, rec),
    label: async (db, id) => {
      if (!id) return '';
      if (/^[UW]/.test(id)) { const u = await Names.user(db, id); return u ? (u.display_name || u.real_name || u.name) : id; }
      const c = await Names.conv(db, id);
      return c ? c.label : id;
    },
  };

  // Group DM names look like mpdm-ann.lee--bob--me-1: list the people, leaving out the signed-in user.
  const mpimLabel = (name, selfName) => {
    const m = String(name || '').match(/^mpdm-(.+)-\d+$/);
    if (!m) return '';
    const who = m[1].split('--').filter((h) => h && h !== selfName);
    return who.length ? `Group DM: ${who.join(', ')}` : '';
  };
  const convType = (c) => (c.is_im ? 'im' : c.is_mpim ? 'mpim' : c.is_private || c.is_group ? 'private' : 'channel');

  const convLabel = async (db, c, members) => {
    const t = convType(c);
    if (t === 'im') return `DM with ${await Names.label(db, c.user)}`;
    if (t === 'mpim') {
      if (members && members.length) {
        const names = [];
        for (const m of members) names.push(await Names.label(db, m));
        return `Group DM: ${names.join(', ')}`;
      }
      return mpimLabel(c.name) || `Group DM ${c.id}`;
    }
    return `#${c.name || c.id}`;
  };

  const userRecord = (u) => ({
    name: u.name || '',
    real_name: u.real_name || (u.profile && u.profile.real_name) || '',
    display_name: (u.profile && u.profile.display_name) || '',
    deleted: !!u.deleted,
    is_bot: !!u.is_bot,
    looked_up_at: nowIso(),
  });

  // ------------------------------------------------------------------
  // Capture engine
  // ------------------------------------------------------------------
  const collectUserIds = (msgs, conversation) => {
    const ids = new Set();
    const add = (id) => { if (id && /^[UW][A-Z0-9]+$/.test(id)) ids.add(id); };
    for (const m of msgs) {
      add(m.user);
      (m.reply_users || []).forEach(add);
      (m.reactions || []).forEach((r) => (r.users || []).forEach(add));
      (m.files || []).forEach((f) => add(f.user));
      const text = m.text || '';
      for (const mm of text.matchAll(/<@([UW][A-Z0-9]+)/g)) add(mm[1]);
    }
    if (conversation && conversation.user) add(conversation.user);
    return ids;
  };

  const collectBots = (msgs) => {
    const bots = {};
    for (const m of msgs) {
      if (m.bot_id) bots[m.bot_id] = { name: (m.bot_profile && m.bot_profile.name) || m.username || m.bot_id };
    }
    return bots;
  };

  const allMessages = (st) => st.messages.concat(...Object.values(st.threads));

  const fileList = (st) => {
    const out = [];
    const seen = new Set(), over = st.givenUp || {};
    const again = new Set((st.refetch || []).map(({ f }) => f.id)), mode = (f) => (again.has(f.id) ? 'all' : st.job.attachments);
    const reread = new Set(st.messages.filter((m) => isReread(st, m)).map((m) => m.ts)); // their files were handled by an earlier save
    const newer = new Map(); // what Slack says now about those files
    for (const m of allMessages(st)) {
      for (const f of m.files || []) {
        if (reread.has(m.ts)) { newer.set(f.id, f); continue; }
        if (!f.id || seen.has(f.id) || tsNum(m.ts) <= tsNum(over[f.id])) continue;
        seen.add(f.id);
        out.push({ f, message_ts: m.ts, mode: mode(f) });
      }
    }
    // Last, so that the size limit for one save leaves these out first: they are on a list, and new ones are not
    for (const { f, ts } of st.refetch || []) if (!seen.has(f.id)) out.push({ f: newer.get(f.id) || f, message_ts: ts, mode: mode(f) });
    return out;
  };

  const resolveRange = async (db, job) => {
    if (job.kind === 'thread') return { mode: 'thread', oldest: null, latest: null };
    if (job.range === 'dates') {
      const from = job.from ? new Date(`${job.from}T00:00:00`) : null;
      const to = job.to ? new Date(`${job.to}T00:00:00`) : null;
      if (to) to.setDate(to.getDate() + 1); // the start of the next day, also where the clock changes
      return { mode: 'dates', oldest: from ? (from.getTime() / 1000).toFixed(6) : null, latest: to ? (to.getTime() / 1000 - 0.000001).toFixed(6) : null };
    }
    if (job.range === 'gap') return { mode: 'dates', oldest: tsNum(job.gap[0]) ? job.gap[0] : null, latest: job.gap[1] };
    if (job.range === 'since_last') {
      return sinceLast(await savedOf(db, job.channel), Math.max(0, Number(settings.recheckDays) || 0));
    }
    return { mode: 'all', oldest: null, latest: null };
  };
  // Start before the last save, so a first reply, an edit or a deletion on a message already saved is
  // seen. Counted back from the last save, not from today, so a long gap between updates misses nothing. Never
  // back into a period that was not saved: files on messages read again are not fetched, so they would be missed.
  const sinceLast = (rec, days) => {
    const since = rec.lastLatestTs || null;
    if (!since || !days) return { mode: 'since_last', oldest: since, since, latest: null };
    const from = Math.min(tsNum(since), Math.max(tsNum(since) - days * 86400, savedStart(rec, since)));
    return { mode: 'since_last', oldest: from.toFixed(6), since, latest: null };
  };

  // ------------------------------------------------------------------
  // Which periods of a conversation were saved
  // ------------------------------------------------------------------
  // conv:<id> holds { lastLatestTs, lastSavedAt, saved, asked, leftOut, unsure, fingerprint, checkedAt }. The last two are
  // explained under "Is there anything new?". saved, asked and leftOut are lists of
  // [from, to] in Slack's times, "0" for the start of the conversation: periods in which every message was saved,
  // that somebody asked for, and that somebody chose to leave out. lastLatestTs is where the next update starts: the
  // end of the newest saved period. Anything asked for or between two saved periods, and not saved, is a gap.
  const byTime = (a, b) => tsNum(a[0]) - tsNum(b[0]) || tsNum(a[1]) - tsNum(b[1]);
  const joinPeriods = (list) => {
    const out = [];
    for (const [lo, hi] of list.filter((x) => x && tsNum(x[0]) <= tsNum(x[1])).sort(byTime)) {
      const last = out[out.length - 1];
      if (last && tsNum(lo) <= tsNum(last[1]) + 0.0000015) { if (tsNum(hi) > tsNum(last[1])) last[1] = hi; } else out.push([lo, hi]);
    }
    return out;
  };
  // The parts of the periods in list that no period in minus covers
  const without = (list, minus) => {
    let out = joinPeriods(list);
    for (const [lo, hi] of joinPeriods(minus)) {
      out = out.flatMap(([a, b]) => (tsNum(hi) <= tsNum(a) || tsNum(lo) >= tsNum(b) ? [[a, b]]
        : [...(tsNum(a) < tsNum(lo) ? [[a, lo]] : []), ...(tsNum(b) > tsNum(hi) ? [[hi, b]] : [])]));
    }
    return out.filter(([a, b]) => tsNum(b) - tsNum(a) > 0.0000015);
  };
  const gapsOf = (rec) => {
    const all = [...rec.saved, ...rec.asked].sort(byTime);
    return all.length && rec.saved.length ? without([[all[0][0], rec.saved[rec.saved.length - 1][1]]], rec.saved) : [];
  };
  const savedStart = (rec, ts) => tsNum((rec.saved.find(([a, b]) => tsNum(a) <= tsNum(ts) && tsNum(ts) <= tsNum(b)) || ['0'])[0]);
  // The first moment a save was asked for. For an update that is its starting point, not the days read again before it
  const askedFrom = (r) => (r.mode === 'since_last' ? r.since || r.oldest : r.mode === 'dates' ? r.oldest : null) || '0';
  const overlap = ([a, b], [x, y]) => Math.min(tsNum(b), tsNum(y)) - Math.max(tsNum(a), tsNum(x)) > 0.0000015;

  // A time from a file can be wrong, and one in the future would make every update start after messages still to
  // come. An hour is left for a clock that is slow.
  const goodTime = (v) => typeof v === 'string' && /^\d{1,10}(\.\d+)?$/.test(v) && tsNum(v) <= Date.now() / 1000 + 3600;
  const goodPeriods = (x) => Array.isArray(x) && x.every((g) => Array.isArray(g) && g.length === 2 && g.every(goodTime));

  // Versions before 1.5.4 kept only the starting point. Work the periods out from the history of saves. When that does
  // not reach back to the first save, unsure is true: the record then claims nothing before what the history shows.
  const fromHistory = (cs, hist, channel) => {
    const all = hist.filter((h) => h.channel === channel && h.kind === 'conversation' && h.range && h.file).reverse();
    const runs = all.filter((h) => h.status === 'complete');
    const saved = [];
    runs.forEach((h, i) => {
      const r = h.range;
      const ended = new Date(h.at).getTime() / 1000;
      let hi = r.latest && tsNum(r.latest) < ended - (h.duration_ms || 0) / 1000 - 3600 ? r.latest : null;
      if (!hi) { // it ran up to the present: the next update started where it ended
        const next = runs.slice(i + 1).find((x) => x.range.mode === 'since_last' && x.range.since);
        hi = next ? next.range.since : cs.lastLatestTs;
        if (tsNum(hi) > ended) hi = (ended - 3600).toFixed(6); // that is where a later save ended
      }
      if (hi) saved.push([askedFrom(r), hi]);
    });
    const joined = joinPeriods(saved);
    // A save that stopped part way does not say how far it got, but it does say what was asked for
    const cut = all.filter((h) => h.status === 'partial' && new Date(h.at) > 0)
      .map((h) => [askedFrom(h.range), Math.min(tsNum(h.range.latest) || Infinity, new Date(h.at).getTime() / 1000).toFixed(6)]);
    const asked = joinPeriods([...joined, ...cut]);
    const open = gapsOf({ saved: joined, asked });
    const first = runs[0];
    const unsure = !joined.length || (tsNum(joined[0][0]) > 0 && (first.range.mode === 'since_last' || hist.length >= 500))
      || tsNum(cs.lastLatestTs) > tsNum(joined[joined.length - 1][1]) + 0.0000015 || open.some((g) => cut.some((c) => overlap(g, c)));
    return { ...cs, saved: joined, asked, leftOut: [], unsure };
  };
  const savedOf = async (db, channel) => {
    const cs = (await db.get(`conv:${channel}`)) || {};
    if (Array.isArray(cs.saved)) return { asked: [], leftOut: [], ...cs };
    if (!cs.lastLatestTs) return { ...cs, saved: [], asked: [], leftOut: [] };
    return fromHistory(cs, (await db.get('history')) || [], channel);
  };
  // The record as it is stored. Here the starting point only moves forward: going back is said where it is meant.
  const settled = (rec) => {
    const end = rec.saved.length ? rec.saved[rec.saved.length - 1][1] : null, out = { ...rec };
    if (end && tsNum(end) > tsNum(rec.lastLatestTs)) out.lastLatestTs = end;
    // Known from the very start up to the starting point. With a starting point past what is known, it stays unsure
    if (end && !tsNum(rec.saved[0][0]) && tsNum(end) >= tsNum(out.lastLatestTs)) out.unsure = false;
    return out;
  };
  const putSaved = (db, channel, rec) => db.set(`conv:${channel}`, settled(rec));

  // The period a finished run proves was saved in full, or null. The same rules as saved_period() in merge.py.
  // The end is the newest message found, not the computer's clock, which can be wrong.
  const provenPeriod = (st, status, reason) => {
    if (st.job.kind !== 'conversation' || !(status === 'complete' || (status === 'partial' && st.partialReason && reason === st.partialReason))) return null;
    const times = st.messages.map((m) => m.ts).sort((a, b) => tsNum(a) - tsNum(b));
    const newest = times[times.length - 1] || null;
    const r = st.range;
    let from = askedFrom(r);
    let to = r.latest && tsNum(r.latest) <= new Date(st.startedAt).getTime() / 1000 - 3600 ? r.latest : newest;
    if (st.partialReason) {
      if (!newest) return null;
      if (tsNum(times[0]) > tsNum(from)) from = times[0];
      // Newer than the first page. Either it was read from the oldest on, so the end is what was not reached. Or an
      // earlier version started the scan again after Resume, and what came in between was never read.
      if (tsNum(newest) !== st.pageTop) to = st.onePass ? newest : tsNum(st.pageTop).toFixed(6);
    }
    return to && tsNum(from) <= tsNum(to) ? { from, to } : null;
  };

  const periodText = ([a, b]) => (tsNum(a) ? `${fmtDateTime(tsDate(a))} to ${fmtDateTime(tsDate(b))}` : `everything before ${fmtDateTime(tsDate(b))}`);

  // Threads in this capture whose replies are not saved, here or before: { time of the first message: why }.
  // missing:<id> keeps them as { why, tries, want }. Failed ones are tried again by the next updates.
  const MAX_TRIES = 3;
  const PARTLY = 'partly saved'; // some of its replies, because the save stopped half way
  const tryAgain = (m) => !!m && (m.want || (/^(failed|partly)/.test(m.why) && m.tries < MAX_TRIES));
  // Only a thread that was read to its end counts as saved
  const readToEnd = (st, ts) => st.doneThreads.includes(ts);
  const missingThreads = async (db, st) => {
    const failed = st.failedThreads || {};
    const out = Object.fromEntries(Object.entries(failed).map(([ts, code]) => [ts, `failed: ${code}`]));
    for (const ts of Object.keys(st.threads)) if (!readToEnd(st, ts)) out[ts] = PARTLY;
    if (st.job.kind !== 'conversation') {
      const ts = st.job.threadTs;
      if (!readToEnd(st, ts) && st.messages.length) out[ts] = PARTLY;
      return out;
    }
    const known = (await db.get(`threads:${st.job.channel}`)) || {};
    const before = (await db.get(`missing:${st.job.channel}`)) || {};
    for (const m of st.messages) {
      if (!(m.reply_count > 0) || (m.thread_ts && m.thread_ts !== m.ts) || st.threads[m.ts] || out[m.ts]) continue;
      if (before[m.ts]) out[m.ts] = before[m.ts].why;
      else if (!isReread(st, m) || !known[m.ts] || tsNum(m.latest_reply) > tsNum(known[m.ts])) out[m.ts] = 'left out';
    }
    return out;
  };

  // Attachments that somebody asked for and that are not saved. files-missing:<id> keeps them as { <file ID>: { ts, why,
  // tries, want, f } }: the message they are on, and what Slack said about the file that a later save needs to get it.
  const slimFile = (f) => ({ id: f.id, name: f.name || f.title, mimetype: f.mimetype, size: f.size, user: f.user, permalink: f.permalink, url_private_download: f.url_private_download || f.url_private });
  const fetchAgain = (m, attachments) => tryAgain(m) && !notWanted(m.f, m.want ? 'all' : attachments);
  // The list as this capture leaves it. Asked for and not got counts as a try. What a limit kept from its turn is only
  // listed, and what the person called off is not. One that is no longer in Slack leaves the list.
  const missingFiles = async (db, st, files, status) => {
    const out = (await db.get(`files-missing:${st.job.channel}`)) || {};
    const tried = new Set((st.files || []).filter((r) => /^failed/.test(r.status)).map((r) => r.file_id)), slack = new Map(fileList(st).map(({ f }) => [f.id, f]));
    for (const { file_id: id, message_ts: ts, status: why } of files) {
      if (why === 'downloaded' || /^unavailable/.test(why)) delete out[id];
      else if (tried.has(id) || (/^failed/.test(why) && status === 'partial' && !out[id])) out[id] = { ts, why, tries: ((out[id] || {}).tries || 0) + (tried.has(id) ? 1 : 0), f: slimFile(slack.get(id)) };
    }
    return out;
  };

  // The last save an update starts from (0 for other ranges), and the messages from before it that are read again
  const sinceTs = (st) => (st.range.mode === 'since_last' ? tsNum(st.range.since || st.range.oldest) : 0);
  const isReread = (st, m) => tsNum(m.ts) < sinceTs(st);

  // Whose save this is, fixed when it starts, so that nothing that happens in the tab later can change it
  const whoNow = () => {
    const sess = Session.info() || {};
    return {
      workspace: { team_id: (me && me.team_id) || sess.teamId || null, enterprise_id: sess.enterpriseId || null, name: sess.name || '', url: sess.url || '' },
      captured_by: me ? { user_id: me.user_id, name: me.user } : null,
    };
  };

  const newState = (job, range) => ({
    captureId: uuid(),
    tab: TAB_ID, // the tab that worked on it last. Version 1.7.0 and before stored none
    job,
    range,
    startedAt: nowIso(),
    who: whoNow(),
    sourceUrl: location.origin + location.pathname,
    phase: 'lookup',
    cursor: null,
    onePass: true, // a scan that has read its last page is not started again
    messages: [],
    threads: {},
    parents: [],
    rechecks: [],
    doneThreads: [],
    half: null, // the thread that is being read, once there is more of it: { ts, cursor }, the place to carry on from
    conversation: null,
    members: null,
    users: {},
    files: [],
    filesDone: [],
    counts: { messages: 0, thread_parents: 0, replies: 0, rechecked_threads: 0, api_calls: 0, rate_limit_waits: 0 },
    errors: [],
    skipThreads: false,
  });

  // The stored copy of the unfinished save. Every write puts a new mark on it, so a tab can tell whether it is still the
  // copy that the tab read. One that version 1.7.0 or before stored has none, and goes by its ID.
  const readUnfinished = async (db) => { const cp = await db.get('checkpoint'); return cp ? { ...cp, mark: cp.mark || cp.captureId } : null; };
  const putUnfinished = async (db, st) => {
    const mine = { tab: TAB_ID, mark: uuid() };
    await db.set('checkpoint', { ...st, ...mine });
    Object.assign(st, mine); // only now: a run without a mark was never stored
  };
  // Is what this tab offers still right, when cp is what is stored? This tab's own copy will do: when a later write
  // failed, the tab has more than the storage.
  const upToDate = (st, cp) => (cp ? cp.tab === TAB_ID || cp.mark === st.mark : !st.mark);

  const checkpoint = async (st, ctx) => {
    st.counts.api_calls = (st.counts.api_calls_base || 0) + ctx.calls;
    st.counts.rate_limit_waits = (st.counts.waits_base || 0) + ctx.waits;
    await putUnfinished(ctx.db, st);
  };

  // Where the next page starts, or null after the last one. used: the cursors this list has had so far
  const nextPage = (j, used) => {
    if (!j.has_more) return null;
    const next = j.response_metadata && j.response_metadata.next_cursor;
    if (!next || used.has(next)) throw new ApiError('paging', 'no_next_page');
    used.add(next);
    return next;
  };

  const dropHalf = (st, ts) => { st.half = null; delete st.threads[ts]; };
  // All the replies of one thread. After every page but the last, st holds what is there so far, and where the rest
  // starts: a run that stops in between goes on from there after Resume.
  const fetchReplies = async (st, ts, ctx) => {
    const half = st.half && st.half.ts === ts && st.threads[ts] ? st.half : null;
    const out = half ? st.threads[ts] : [], seen = new Set(out.map((m) => m.ts)); // pages can overlap
    let cursor = half ? half.cursor : null;
    const used = new Set(cursor ? [cursor] : []);
    do {
      let j;
      try { j = await api('conversations.replies', { channel: st.job.channel, ts, limit: settings.pageSize, cursor }, ctx); } catch (e) {
        if (e.code !== 'invalid_cursor' || !half || cursor !== half.cursor) throw e;
        dropHalf(st, ts); // a place from before the stop, and Slack no longer knows it: read the thread from its start
        return fetchReplies(st, ts, ctx);
      }
      for (const m of j.messages || []) if (m.ts !== ts && !seen.has(m.ts)) { seen.add(m.ts); out.push(m); }
      cursor = nextPage(j, used);
      if (cursor) { st.threads[ts] = out; st.half = { ts, cursor }; await checkpoint(st, ctx); }
    } while (cursor);
    return out;
  };

  // Known threads whose last saved reply is from this time on are checked for new replies
  const recheckFrom = (since) => Math.min(Date.now() / 1000, since || Infinity) - Number(settings.recheckDays) * 86400;

  const fileRecord = (f, message_ts) => ({
    file_id: f.id, message_ts, name: f.name || f.title || f.id, mimetype: f.mimetype || '', size: f.size || 0,
    user: f.user || null, permalink: f.permalink || null, status: 'details_only', downloaded_as: null,
  });
  // The status of a file that is listed without being requested, or '' for one to download. mode: none, images or all
  const notWanted = (f, mode) => {
    if (f.mode === 'tombstone' || f.mode === 'hidden_by_limit') return `unavailable: ${f.mode}`;
    if (!wantFile(f, mode)) return mode === 'images' ? 'skipped_type' : 'details_only';
    if (isLinkedOnly(f)) return 'linked_only';
    return (f.size || 0) > Math.min(settings.maxFileMB, settings.maxRunMB) * 1048576 ? 'skipped_size' : '';
  };
  // Is an attachment recorded as downloaded really there? One saved on its own is recorded only once it is on
  // disk. One for a zip is there while this tab holds its bytes, or once that zip was saved. A reload loses the bytes.
  const isThere = (st, r) => {
    if (!r.zip_entry) return true;
    const held = r.downloaded_as === zipNameFor(st) && zipStore.get(r.downloaded_as);
    return !!(held && held.has(r.zip_entry)) || ((st.savedZips || {})[r.downloaded_as] || []).includes(r.zip_entry);
  };

  // hooks = { phase(name), progress(done,total,label), log(text), confirm(estimate) -> 'continue'|'skip_threads'|'cancel' }
  const runCapture = async (st, ctx, hooks) => {
    const { job } = st, { db } = ctx;
    const limitMsgs = Number(settings.maxMessages);
    const limitThreads = Number(settings.maxThreads);

    // 1. Look up conversation
    if (st.phase === 'lookup') {
      hooks.phase('Looking up conversation');
      const info = await api('conversations.info', { channel: job.channel }, ctx);
      st.conversation = info.channel;
      if (convType(st.conversation) === 'mpim') {
        try {
          const mem = await api('conversations.members', { channel: job.channel, limit: 50 }, ctx);
          st.members = mem.members || [];
        } catch (e) { if (e.kind !== 'api') throw e; st.errors.push(`members: ${e.code}`); }
      }
      st.phase = 'scan';
      await checkpoint(st, ctx);
    }

    // 2. Scan
    if (st.phase === 'scan') {
      hooks.phase(job.kind === 'thread' ? 'Fetching thread' : 'Scanning history');
      if (job.kind === 'thread') {
        // Resume can start this again after the last page. That loses nothing: there is no limit to stop it half way,
        // and a list with no place to carry on from can also be one that Slack cut short.
        let cursor = st.cursor;
        const used = new Set(cursor ? [cursor] : []);
        const parentTs = job.threadTs;
        do {
          const j = await api('conversations.replies', { channel: job.channel, ts: parentTs, limit: settings.pageSize, cursor }, ctx);
          for (const m of j.messages || []) {
            if (m.ts === parentTs) { if (!st.messages.length) st.messages.push(m); }
            else if (!(st.threads[parentTs] || []).some((x) => x.ts === m.ts)) (st.threads[parentTs] = st.threads[parentTs] || []).push(m); // a page can come twice after Resume
          }
          cursor = nextPage(j, used); // half a thread would look as if its other replies were deleted, so this stops the save
          st.cursor = cursor;
          hooks.progress(st.messages.length + (st.threads[parentTs] || []).length, null, 'messages');
          await checkpoint(st, ctx);
        } while (st.cursor);
        st.doneThreads = [parentTs];
        st.phase = 'names';
      } else {
        const seen = new Set(st.messages.map((m) => m.ts));
        let cursor = st.cursor;
        const used = new Set(cursor ? [cursor] : []);
        // A page was read, and there is none to carry on from: that was the last one, and the tab went away before the
        // next step. Reading the newest page again would put messages that came since next to the old ones, and with
        // the message limit reached nobody would see the hole between them. The next update gets what came since.
        const scanned = st.pageTop !== undefined && !st.cursor;
        if (!scanned) do {
          const j = await api('conversations.history', {
            channel: job.channel, limit: settings.pageSize, inclusive: 'true',
            oldest: st.range.oldest, latest: st.range.latest, cursor,
          }, ctx);
          for (const m of j.messages || []) if (!seen.has(m.ts)) { seen.add(m.ts); st.messages.push(m); }
          if (!st.pageTop) st.pageTop = Math.max(0, ...st.messages.map((m) => tsNum(m.ts)));
          try { cursor = nextPage(j, used); } catch (e) {
            cursor = null;
            st.partialReason = 'Slack said there are more messages, but not where they continue; older messages in the range were not saved';
            log(st.partialReason);
          }
          st.cursor = cursor;
          hooks.progress(st.messages.length, null, 'messages');
          await checkpoint(st, ctx);
          if (st.messages.length >= limitMsgs && st.cursor) {
            const reached = Math.min(...st.messages.map((m) => tsNum(m.ts)));
            const newest = Math.max(...st.messages.map((m) => tsNum(m.ts)));
            // Slack sends the newest first. Only then is everything new in; otherwise the run is partial.
            if (reached < sinceTs(st) && newest >= sinceTs(st) && newest === st.pageTop) {
              // Only the reading again stops early. The range says how far it got.
              st.range.oldest = reached.toFixed(6);
              log(`Messages per run limit (${limitMsgs}) reached while reading earlier messages again; everything new was collected`);
              break;
            }
            st.partialReason = `Messages per run limit (${limitMsgs}) reached; older messages in the range were not saved`;
            log(st.partialReason);
            break;
          }
        } while (st.cursor);
        st.messages.sort((a, b) => tsNum(a.ts) - tsNum(b.ts));
        const known = (await db.get(`threads:${job.channel}`)) || {};
        const missing = (await db.get(`missing:${job.channel}`)) || {};
        // New threads, plus threads on messages read again that were never saved or have newer replies. One that is
        // listed as missing waits until it is asked for, or is tried a few times if it failed.
        st.parents = st.messages.filter((m) => m.reply_count > 0 && (!m.thread_ts || m.thread_ts === m.ts)
          && (st.range.mode === 'since_last' && missing[m.ts] ? tryAgain(missing[m.ts])
            : !isReread(st, m) || !known[m.ts] || tsNum(m.latest_reply) > tsNum(known[m.ts]))).map((m) => m.ts);
        // Known threads from earlier captures that were active in the days before the last save, or since
        const cutoff = recheckFrom(sinceTs(st));
        const parentSet = new Set(st.parents);
        // A date range is only that: threads outside it wait for the next update.
        st.rechecks = st.range.mode === 'dates' ? [] : Number(settings.recheckDays) > 0
          ? Object.entries(known).filter(([ts, last]) => !parentSet.has(ts) && tsNum(last) >= cutoff).map(([ts]) => ts)
          : [];
        if (st.range.mode !== 'dates') for (const [ts, m] of Object.entries(missing)) if (tryAgain(m) && !parentSet.has(ts) && !st.rechecks.includes(ts)) st.rechecks.push(ts);
        // Attachments that failed before are tried again in the same way. An update leaves one that was given up on alone,
        // also when it is in a thread that is read again, or on the message that the update starts from. Only when somebody
        // shares it again later is it asked for.
        const lacking = st.range.mode === 'dates' ? {} : (await db.get(`files-missing:${job.channel}`)) || {};
        st.refetch = Object.values(lacking).filter((m) => fetchAgain(m, job.attachments)).map(({ f, ts }) => ({ f, ts }));
        st.givenUp = st.range.mode === 'since_last' ? Object.fromEntries(Object.entries(lacking).filter(([, m]) => !tryAgain(m)).map(([id, m]) => [id, m.ts])) : {};
        st.phase = 'estimate';
      }
      await checkpoint(st, ctx);
    }

    // 3. Estimate
    if (st.phase === 'estimate') {
      const files = fileList(st);
      const wanted = files.filter(({ f, mode }) => wantFile(f, mode) && !isLinkedOnly(f));
      const cachedUsers = new Set();
      for (const id of collectUserIds(allMessages(st), st.conversation)) {
        const u = await Names.user(db, id);
        if (u && (Date.now() - new Date(u.looked_up_at).getTime()) < NAME_TTL_DAYS * 86400000) cachedUsers.add(id);
      }
      const userIds = collectUserIds(allMessages(st), st.conversation);
      const est = {
        messages: st.messages.filter((m) => !isReread(st, m)).length,
        reread: st.messages.filter((m) => isReread(st, m)).length,
        threads: st.parents.length,
        rechecks: st.rechecks.length,
        replyCountHint: st.messages.filter((m) => st.parents.includes(m.ts)).reduce((a, m) => a + (m.reply_count || 0), 0),
        names: [...userIds].filter((id) => !cachedUsers.has(id)).length,
        filesSeen: files.length,
        filesWanted: wanted.length,
        filesBytes: wanted.reduce((a, x) => a + (x.f.size || 0), 0),
        days: perDay(st.messages.filter((m) => !isReread(st, m))),
        callsUsed: ctx.calls,
      };
      est.calls = est.threads + est.rechecks + Math.ceil(est.names * 1.0) + est.filesWanted;
      est.minutes = (est.calls * Number(settings.delayMs)) / 60000;
      est.runLeft = Math.max(0, settings.maxCallsRun - ctx.calls);
      est.dayLeft = Math.max(0, settings.maxCallsDay - (await Budget.today()));
      const choice = job.kind === 'thread' ? 'continue' : await hooks.confirm(est);
      if (choice === 'cancel') throw new CancelError();
      st.skipThreads = choice === 'skip_threads';
      st.phase = 'threads';
      await checkpoint(st, ctx);
    }

    // 4. Threads
    if (st.phase === 'threads') {
      if (!st.skipThreads && job.threads !== false && job.kind !== 'thread') {
        const queue = st.parents.concat(st.rechecks);
        const done = new Set(st.doneThreads);
        hooks.phase('Fetching thread replies');
        for (let i = 0; i < queue.length; i++) {
          const ts = queue[i];
          if (done.has(ts)) continue;
          if ((ctx.threads || 0) >= limitThreads) throw new LimitError(`Threads per run limit (${limitThreads}) reached`);
          ctx.threads = (ctx.threads || 0) + 1;
          try {
            st.threads[ts] = await fetchReplies(st, ts, ctx);
            st.half = null;
            if (st.rechecks.includes(ts)) st.counts.rechecked_threads++;
          } catch (e) {
            if (e.kind !== 'api') throw e;
            dropHalf(st, ts);
            st.errors.push(`replies ${ts}: ${e.code}`);
            st.failedThreads = { ...st.failedThreads, [ts]: e.code };
          }
          done.add(ts);
          st.doneThreads = [...done];
          hooks.progress(done.size, queue.length, 'threads');
          await checkpoint(st, ctx);
        }
      }
      st.phase = 'names';
      await checkpoint(st, ctx);
    }

    // 5. Names
    if (st.phase === 'names') {
      hooks.phase('Looking up names');
      const ids = [...collectUserIds(allMessages(st), st.conversation)];
      [...(st.members || []), ...(st.refetch || []).map(({ f }) => f.user)].forEach((m) => { if (m && !ids.includes(m)) ids.push(m); });
      let i = 0;
      for (const id of ids) {
        i++;
        if (st.users[id]) continue;
        let rec = await Names.user(db, id);
        const stale = !rec || (Date.now() - new Date(rec.looked_up_at).getTime()) > NAME_TTL_DAYS * 86400000;
        if (stale) {
          try {
            const j = await api('users.info', { user: id }, ctx);
            rec = userRecord(j.user);
            await Names.putUser(db, id, rec);
          } catch (e) {
            if (e.kind === 'limit') { st.errors.push('names incomplete: ' + e.reason); break; }
            if (e.kind !== 'api') throw e;
            st.errors.push(`users.info ${id}: ${e.code}`);
          }
        }
        if (rec) st.users[id] = rec;
        hooks.progress(i, ids.length, 'names');
      }
      const label = await convLabel(db, st.conversation, st.members);
      st.label = st.named = label; // one answer names the zip and the capture, whatever is stored about names meanwhile
      await Names.putConv(db, job.channel, { label, name: st.conversation.name || '', type: convType(st.conversation), looked_up_at: nowIso() });
      st.phase = 'files';
      await checkpoint(st, ctx);
    }

    // 6. Attachments. Also for a run that got as far as saving: a reload since then may have lost some.
    if (st.phase === 'files' || st.phase === 'save') {
      st.phase = 'files';
      const files = fileList(st);
      st.files = st.files || [];
      const curZip = zipNameFor(st);
      const lost = new Set(st.files.filter((r) => r.status === 'downloaded' && !isThere(st, r)).map((r) => r.file_id));
      if (lost.size) log(`${lost.size} attachment${lost.size === 1 ? ' was' : 's were'} lost before being saved (the tab was reloaded); downloading again`);
      // One that failed before the run was stopped is asked for again too: every save on record stands for one try
      const undone = new Set(st.files.filter((r) => lost.has(r.file_id) || /^failed/.test(r.status)).map((r) => r.file_id));
      st.files = st.files.filter((r) => !undone.has(r.file_id));
      st.filesDone = st.filesDone.filter((id) => !undone.has(id));
      const doneIds = new Set(st.filesDone);
      let runBytes = st.files.filter((x) => x.status === 'downloaded').reduce((a, x) => a + (x.size || 0), 0);
      if (files.length) hooks.phase('Attachments');
      let i = 0;
      for (const { f, message_ts, mode } of files) {
        i++;
        if (doneIds.has(f.id)) continue;
        const rec = fileRecord(f, message_ts);
        const why = notWanted(f, mode);
        if (why) rec.status = why;
        else if (runBytes + (f.size || 0) > settings.maxRunMB * 1048576) rec.status = 'skipped_size';
        else {
          const url = f.url_private_download || f.url_private;
          try {
            if (ctx.cancelled) throw new CancelError();
            await Budget.check();
            await pace(ctx);
            ctx.lastCall = Date.now();
            await Budget.add(1);
            // 'manual': a redirect is reported, not followed, so the request cannot end up at another site.
            const res = await fetch(url, { credentials: 'include', redirect: 'manual' });
            if (res.type === 'opaqueredirect') throw new Error('the address redirects, and was not followed');
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const blob = await res.blob();
            if (/text\/html/.test(blob.type) && !/html/.test(rec.mimetype)) throw new Error('got a web page, not the file');
            if (settings.zipAttachments || (batch && batch.live && batch.one)) { // a one-file update holds everything
              const entry = `${f.id}_${safeFile(rec.name)}`;
              await zipAdd(curZip, entry, blob);
              rec.status = 'downloaded';
              rec.downloaded_as = curZip;
              rec.zip_entry = entry;
            } else {
              const name = `chatexport-file_${st.captureId.slice(0, 8)}_${f.id}_${safeFile(rec.name)}`;
              rec.downloaded_as = await saveDownload(name, blob);
              rec.status = 'downloaded';
            }
            runBytes += blob.size;
          } catch (e) {
            if (e.kind === 'cancel' || e.kind === 'limit' || e.unsure) throw e; // stop here, so Resume can fetch this one again
            rec.status = `failed: ${e.kind === 'save' ? `not saved (${e.why})` : scrub(e.message)}`;
          }
        }
        st.files.push(rec);
        st.filesDone.push(f.id);
        hooks.progress(i, files.length, 'files');
        await checkpoint(st, ctx);
      }
      st.phase = 'save';
      await checkpoint(st, ctx);
    }
    return st;
  };

  // A file Slack does not hold, only links to (a Google Drive document, say), or one whose address is not
  // Slack's. It is listed with its details and never requested: that request would go to another site.
  const isLinkedOnly = (f) => f.mode === 'external' || !!f.is_external || !isSlackAddress(f.url_private_download || f.url_private);

  const wantFile = (f, mode) => {
    if (!f || f.mode === 'tombstone' || f.mode === 'hidden_by_limit') return false;
    if (!(f.url_private_download || f.url_private)) return false;
    if (mode === 'all') return true;
    if (mode === 'images') return /^image\//.test(f.mimetype || '');
    return false;
  };

  const perDay = (msgs) => {
    const m = new Map();
    for (const x of msgs) { const d = fmtDate(tsDate(x.ts)); m.set(d, (m.get(d) || 0) + 1); }
    return [...m.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  };

  // What the panel says about replies and attachments that were wanted and are not in a capture. Another try is promised
  // only when the next update makes one: the watch list may save no such files, and there is a last try.
  const saysMissing = async (db, st, files, status) => {
    const { channel, attachments } = st.job, w = ((await db.get('watch')) || []).find((x) => x.channel === channel);
    const threads = (await db.get(`missing:${channel}`)) || {}, had = (await db.get(`files-missing:${channel}`)) || {}, lacking = await missingFiles(db, st, files, status);
    const k = Object.keys(st.failedThreads || {}).map((ts) => ((threads[ts] || {}).tries || 0) + 1 < MAX_TRIES);
    const n = files.filter((r) => /^failed/.test(r.status)).map((r) => lacking[r.file_id]), gone = files.filter((r) => /^unavailable/.test(r.status) && had[r.file_id]).length;
    const say = (all, what, again, last, next) => (!all ? '' : ` ${what}${again ? `; ${next} tries ${again === all ? '' : `${again} `}again` : last ? '' : '; the capture file says why'}.${last ? ` ${last === all ? 'That' : `For ${last} that`} was the last try.` : ''}`);
    return say(k.length, `The replies of ${k.length} thread${k.length === 1 ? '' : 's'} could not be fetched`, k.filter((x) => x).length, k.filter((x) => !x).length, 'the next update')
      + say(n.length, `${n.length} attachment${n.length === 1 ? ' was' : 's were'} not downloaded`, n.filter((m) => m && fetchAgain(m, w ? w.attachments : attachments)).length, n.filter((m) => m && !tryAgain(m)).length, w ? 'the next update' : 'the next update with attachments')
      + (gone ? ` ${gone} attachment${gone === 1 ? ' that was missing is' : 's that were missing are'} no longer available in Slack.` : '');
  };

  // Every file in the capture, with what is true now: a run that was stopped, or a tab that was reloaded, may not
  // have what was asked for, and then the capture says so instead of naming a zip that does not have it.
  const filesNow = (st) => {
    const recs = new Map((st.files || []).map((r) => [r.file_id, r]));
    return fileList(st).map(({ f, message_ts, mode }) => {
      const r = recs.get(f.id);
      if (r && (r.status !== 'downloaded' || isThere(st, r))) return r;
      const why = r ? 'failed: downloaded, but lost before it was saved (the tab was reloaded)'
        : notWanted(f, mode) || 'failed: not downloaded, the capture was saved before its turn';
      return { ...fileRecord(f, message_ts), status: why };
    });
  };

  // Build the capture file from state
  const buildCapture = async (st, ctx, status, reason) => {
    const { db } = ctx;
    const who = st.who || whoNow(); // an unfinished save from before v1.5.4 does not say
    const finished = new Date();
    const msgs = st.messages.slice().sort((a, b) => tsNum(a.ts) - tsNum(b.ts));
    const threads = {};
    for (const [ts, list] of Object.entries(st.threads)) threads[ts] = list.slice().sort((a, b) => tsNum(a.ts) - tsNum(b.ts));
    const files = filesNow(st);
    const counts = {
      messages: msgs.length,
      reread_messages: msgs.filter((m) => isReread(st, m)).length,
      thread_parents: Object.keys(threads).length,
      replies: Object.values(threads).reduce((a, l) => a + l.length, 0),
      rechecked_threads: st.counts.rechecked_threads || 0,
      files_seen: files.length,
      files_downloaded: files.filter((x) => x.status === 'downloaded').length,
      api_calls: ctx.calls ? (st.counts.api_calls_base || 0) + ctx.calls : (st.counts.api_calls || 0),
      rate_limit_waits: ctx.calls ? (st.counts.waits_base || 0) + ctx.waits : (st.counts.rate_limit_waits || 0),
    };
    const conv = st.conversation || { id: st.job.channel };
    const label = st.named || (await Names.conv(db, st.job.channel) || {}).label || conv.name || st.job.channel;
    const directory = {
      users: st.users,
      bots: collectBots(allMessages(st)),
      conversations: {
        [st.job.channel]: { name: conv.name || '', label, type: st.conversation ? convType(st.conversation) : 'unknown', members: st.members || (conv.user ? [conv.user] : []), looked_up_at: nowIso() },
      },
    };
    const capture = {
      format: 'chat-export-capture',
      format_version: FORMAT_VERSION,
      capture: {
        id: st.captureId,
        resumed_from: st.resumedFrom || null,
        tool: 'panel.js',
        tool_version: TOOL_VERSION,
        status,
        partial_reason: reason || null,
        started_at: st.startedAt,
        finished_at: finished.toISOString(),
        duration_ms: finished.getTime() - new Date(st.startedAt).getTime(),
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        workspace: who.workspace,
        captured_by: who.captured_by,
        source_url: st.sourceUrl,
        target: { kind: st.job.kind, channel: st.job.channel, thread_ts: st.job.threadTs || null },
        range: { mode: st.range.mode, oldest: st.range.oldest, ...(st.range.since ? { since: st.range.since } : {}), latest: st.range.latest },
        saved: provenPeriod(st, status, reason),
        threads_missing: await missingThreads(db, st),
        options: { threads: st.job.threads !== false && !st.skipThreads, recheck_days: Number(settings.recheckDays), attachments: st.job.attachments || 'none' },
        limits: {
          max_messages: settings.maxMessages, max_threads: settings.maxThreads, max_calls_run: settings.maxCallsRun,
          max_calls_day: settings.maxCallsDay, max_file_mb: settings.maxFileMB, max_run_mb: settings.maxRunMB,
        },
        pacing: { delay_ms: Number(settings.delayMs), jitter: Number(settings.jitter) },
        counts,
        errors: st.errors.map(scrub),
      },
      conversation: conv,
      directory,
      messages: msgs,
      threads,
      files,
    };
    const name = `chatexport_${slug(label.replace(/^#/, ''))}_${st.job.channel}_${stamp(finished)}_${st.captureId.slice(0, 8)}.json`;
    return { capture, name, label, counts, missing: await saysMissing(db, st, files, status) }; // said before the save is on record
  };

  // ---------------- Is there anything new? ----------------
  // An update reads the days before the last save again, and often finds just what that save had. So every save leaves a
  // fingerprint beside the starting point, { hash, at }: a hash over what the next update reads if nothing changes in Slack,
  // and the time of that save, as in its file. An update that reads just that needs no file. A wrong "different" costs a
  // file, a wrong "the same" can lose the mark of a deleted message. So everything counts: all that Slack sent, the names,
  // and the choices and limits that decide what is read. Left out is only what belongs to the run, and `files`: when none was
  // downloaded or is missing, it says nothing that the messages and the choices do not. The version of the tool counts too:
  // with another one, these lines can be different.
  const OF_THE_RUN = ['id', 'resumed_from', 'started_at', 'finished_at', 'duration_ms', 'source_url', 'saved', 'pacing', 'counts', 'errors'];
  // Messages and replies are in the order of their times. Fields, reactions and the people behind them are as Slack sent them, in any order.
  const inOrder = (v) => JSON.stringify(v, (k, x) => (Array.isArray(x) ? (/^(reactions|users|reply_users)$/.test(k) ? x.map(inOrder).sort() : x)
    : x && typeof x === 'object' ? Object.fromEntries(Object.keys(x).sort().map((y) => [y, x[y]])) : x));
  const fingerprintOf = async ({ capture, conversation, directory, messages, threads }, range = capture.range) => {
    if (!crypto.subtle) return null;
    const about = { ...capture, range }, conv = { ...directory.conversations[capture.target.channel], looked_up_at: null };
    for (const k of OF_THE_RUN) delete about[k];
    const people = new Set([...collectUserIds([...messages, ...Object.values(threads).flat()], conversation), ...conv.members]);
    const names = [...people].sort().map((id) => [id, { ...directory.users[id], looked_up_at: null }]);
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(inOrder([about, conversation, conv, names, messages, threads])));
    return btoa(String.fromCharCode(...new Uint8Array(hash)));
  };
  // The fingerprint that a save leaves: of the part of it that the next update reads again, going by the records as this save
  // leaves them. None when it did not read all of that part, up to the present, itself.
  const nextFingerprint = async (capture, rec, known) => {
    const { status, target, range, options: { recheck_days: days } } = capture.capture, next = sinceLast(rec, days), since = tsNum(next.since);
    if (status !== 'complete' || target.kind !== 'conversation' || range.latest || !since || tsNum(range.oldest) > tsNum(next.oldest)) return null;
    const messages = capture.messages.filter((m) => tsNum(m.ts) >= tsNum(next.oldest));
    const again = [...Object.keys(known).filter((ts) => days && tsNum(known[ts]) >= since - days * 86400), ...messages.filter((m) => tsNum(m.ts) >= since && m.reply_count > 0 && (m.thread_ts || m.ts) === m.ts).map((m) => m.ts)];
    if (!again.every((ts) => capture.threads[ts])) return null;
    // The merge marks what is gone only up to the start of a save. With a clock that is behind, a message can be newer than that
    const began = new Date(capture.capture.started_at) / 1000;
    if ([next.since, ...Object.values(known)].some((ts) => tsNum(ts) > began)) return null;
    const hash = await fingerprintOf({ ...capture, messages, threads: Object.fromEntries(again.map((ts) => [ts, capture.threads[ts]])) }, next);
    return hash && { hash, at: capture.capture.finished_at };
  };
  // A run can leave a file that never comes on record: the tab closes, the storage fails, or the extension is loaded again and
  // its old panel saves an ordinary download. So every run takes the fingerprint away before it reads anything. The records it
  // leaves bring a new one, and an update that finds nothing new puts this one back.
  const takeFingerprint = async (db, channel) => {
    const { fingerprint, ...rec } = (await db.get(`conv:${channel}`)) || {};
    if (fingerprint) await db.set(`conv:${channel}`, rec);
    return fingerprint;
  };
  // Did an update read just what the last save had, which left this fingerprint, and does the archive have that save? In any
  // doubt it did not: a thread or an attachment was or is missing, one was downloaded, or the list that the last merge left
  // beside this file does not have that very save as the newest of this conversation. A newer one, whoever made it, can have
  // brought back an old text or taken a mark away, and only one more file puts that right.
  const nothingNew = async (db, st, { capture }, fingerprint) => {
    const { channel } = st.job, { status, threads_missing: threads } = capture.capture;
    if (!fingerprint || status !== 'complete' || capture.files.some((f) => /^(downloaded|failed)/.test(f.status))) return false;
    const missing = [threads, await db.get(`missing:${channel}`), await db.get(`files-missing:${channel}`)];
    if (missing.some((x) => Object.keys(x || {}).length) || fingerprint.hash !== await fingerprintOf(capture)) return false;
    const time = (t) => new Date(t || NaN).getTime(), last = time(fingerprint.at);
    const here = ((await readRestore()) || { items: [] }).items.filter((it) => it && it.channel === channel);
    return here.some((it) => whose(db, it) === 'mine' && time(it.lastSavedAt) === last) && here.every((it) => time(it.lastSavedAt) <= last)
      && !(await archiveSays(db, [{ channel }])).length;
  };

  // ---------------- Zip of attachments ----------------
  // One zip per capture instead of one download per file. Files are stored, not compressed
  // (images and documents are compressed already). Kept in memory until the capture is saved.
  const zipStore = new Map(); // zip name -> Map(entry name -> { blob, crc, size })
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
    return t;
  })();
  const crc32 = (bytes) => {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  // Named like the capture file (conversation name, ID, code). Fixed on first use so a rename mid-run cannot split the zip.
  const zipNameFor = (st) => (st.zipName = st.zipName || `chatexport-files_${slug(String(st.label || '').replace(/^#/, '') || st.job.channel)}_${st.job.channel}_${st.captureId.slice(0, 8)}.zip`);
  const zipEntry = async (blob) => {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    return { blob, crc: crc32(bytes), size: bytes.length };
  };
  const zipAdd = async (zipName, entry, blob) => {
    const e = await zipEntry(blob);
    if (!zipStore.has(zipName)) zipStore.set(zipName, new Map());
    zipStore.get(zipName).set(entry, e);
  };
  const buildZip = (entries) => {
    const enc = new TextEncoder();
    const d = new Date();
    const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
    const dosDate = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    const parts = []; const central = []; let offset = 0;
    for (const [name, e] of entries) {
      const nb = enc.encode(name);
      const lh = new DataView(new ArrayBuffer(30));
      lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true); lh.setUint16(8, 0, true);
      lh.setUint16(10, dosTime, true); lh.setUint16(12, dosDate, true); lh.setUint32(14, e.crc, true);
      lh.setUint32(18, e.size, true); lh.setUint32(22, e.size, true); lh.setUint16(26, nb.length, true); lh.setUint16(28, 0, true);
      parts.push(lh.buffer, nb, e.blob);
      const ch = new DataView(new ArrayBuffer(46));
      ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true); ch.setUint16(10, 0, true);
      ch.setUint16(12, dosTime, true); ch.setUint16(14, dosDate, true); ch.setUint32(16, e.crc, true);
      ch.setUint32(20, e.size, true); ch.setUint32(24, e.size, true); ch.setUint16(28, nb.length, true);
      ch.setUint16(30, 0, true); ch.setUint16(32, 0, true); ch.setUint16(34, 0, true); ch.setUint16(36, 0, true);
      ch.setUint32(38, 0, true); ch.setUint32(42, offset, true);
      central.push(ch.buffer, nb);
      offset += 30 + nb.length + e.size;
    }
    const cdSize = central.reduce((a, b) => a + (b.byteLength !== undefined ? b.byteLength : b.length), 0);
    // Without ZIP64 the format holds no more. Past it the numbers above are cut short, and nothing could open the file
    if (entries.length >= 0xffff || offset + cdSize >= 0xffffffff) throw new Error('This is too much for one zip file, so it was not written and nothing is recorded as saved. Discard it, then save a shorter date range or fewer conversations at a time.');
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true); end.setUint16(8, entries.length, true); end.setUint16(10, entries.length, true);
    end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
    return new Blob([...parts, ...central, end.buffer], { type: 'application/zip' });
  };
  // manifest.json and README.txt at the top of the zip, so it explains itself without the capture file:
  // which conversation or thread, which range, who captured it, and for each file who posted it and when.
  // An earlier zip of a resumed run can have had the same name, so what is in this one goes by its entries.
  const zipMeta = (zipName, built, entries) => {
    const here = new Set(entries.map(([entry]) => entry)), isIn = (f) => f.downloaded_as === zipName && here.has(f.zip_entry);
    const cap = built.capture;
    const c = cap.capture;
    const users = (cap.directory && cap.directory.users) || {};
    const uname = (u) => (u && users[u] ? (users[u].display_name || users[u].real_name || users[u].name || u) : (u || ''));
    const conv = cap.conversation || {};
    const dconv = ((cap.directory && cap.directory.conversations) || {})[c.target.channel] || {};
    const inZip = cap.files.filter(isIn);
    const notInZip = cap.files.filter((f) => !isIn(f));
    const fileOut = (f) => ({
      entry: f.zip_entry || null, file_id: f.file_id, name: f.name, mimetype: f.mimetype, size: f.size,
      posted_by: f.user || null, posted_by_name: uname(f.user), message_ts: f.message_ts,
      posted_at: f.message_ts ? tsDate(f.message_ts).toISOString() : null, permalink: f.permalink || null,
      ...(isIn(f) ? {} : { status: f.status, downloaded_as: f.downloaded_as || null }),
    });
    const manifest = {
      format: 'chat-export-files', format_version: 1,
      zip: zipName, capture_file: built.name, capture_id: c.id, resumed_from: c.resumed_from || null,
      tool: c.tool, tool_version: c.tool_version, status: c.status, partial_reason: c.partial_reason,
      finished_at: c.finished_at, timezone: c.timezone, workspace: c.workspace, captured_by: c.captured_by,
      conversation: { id: c.target.channel, label: built.label, type: dconv.type || null, name: conv.name || dconv.name || null,
        members: dconv.members || null, topic: (conv.topic && conv.topic.value) || null, purpose: (conv.purpose && conv.purpose.value) || null },
      target: c.target, range: c.range, options: c.options,
      counts: { files_in_zip: inZip.length, files_not_in_zip: notInZip.length, messages: c.counts.messages, replies: c.counts.replies },
      files: inZip.map(fileOut),
      not_in_zip: notInZip.map(fileOut),
      people: Object.fromEntries([...new Set(cap.files.map((f) => f.user).filter(Boolean))].map((u) => [u, uname(u)])),
    };
    const when = (ts) => (ts ? fmtDateTime(tsDate(ts)) : '');
    const lines = [
      'Message Archive - attachments',
      '',
      `${c.target.kind === 'thread' ? 'Thread in' : 'Conversation'}: ${built.label} (${c.target.channel})${c.target.thread_ts ? `, thread ${c.target.thread_ts} started ${when(c.target.thread_ts)}` : ''}`,
      `Workspace: ${(c.workspace && c.workspace.name) || ''}`,
      `Range: ${rangeText(c.range)}`,
      `Captured: ${fmtDateTime(new Date(c.finished_at))} (${c.timezone}) by ${(c.captured_by && c.captured_by.name) || ''}, ${c.status}${c.partial_reason ? ` (${c.partial_reason})` : ''}`,
      `Capture file (messages and threads): ${built.name}`,
      `Files in this zip: ${inZip.length}${notInZip.length ? `; ${notInZip.length} more listed in manifest.json under not_in_zip with the reason or the zip that has them` : ''}`,
      '',
      'Posted            By                    File',
      ...inZip.map((f) => `${when(f.message_ts).padEnd(17)} ${uname(f.user).slice(0, 20).padEnd(21)} ${f.zip_entry}`),
      '',
      'manifest.json has the same list with Slack IDs, sizes, types and links. merge.py uses the capture file to put each file next to its message.',
    ];
    const enc = new TextEncoder();
    const entry = (name, text) => { const bytes = enc.encode(text); return [name, { blob: new Blob([bytes]), crc: crc32(bytes), size: bytes.length }]; };
    return [entry('README.txt', lines.join('\n') + '\n'), entry('manifest.json', JSON.stringify(manifest, null, 1))];
  };
  // The files one capture saves: its attachments zip (if any), then the capture file itself.
  const captureFile = (built) => [built.name, new Blob([JSON.stringify(built.capture, null, 1)], { type: 'application/json' })];
  const captureFiles = (st, built) => {
    const zipName = zipNameFor(st);
    const claimed = new Set(built.capture.files.filter((f) => f.downloaded_as === zipName).map((f) => f.zip_entry));
    const entries = [...(zipStore.get(zipName) || [])].filter(([entry]) => claimed.has(entry));
    const out = [];
    if (entries.length) out.push([zipName, buildZip([...zipMeta(zipName, built, entries), ...entries])]);
    out.push(captureFile(built));
    return out;
  };
  // Once the zip is on disk the run remembers what it holds, so it still counts if the capture file then fails.
  // checkpointed: write that into the unfinished run too, for after a reload.
  const saveCaptureDownloads = async (db, st, built, checkpointed) => {
    for (const [name, blob] of captureFiles(st, built)) {
      // The capture is written out only now, so that it names the zip as it is on disk
      if (name === built.name) { built.name = await saveDownload(...captureFile(built)); continue; }
      const saved = await saveDownload(name, blob);
      // Only what this zip holds: an earlier one of this run can have had the same name, and its files are still in it
      const held = built.capture.files.filter((f) => f.downloaded_as === name && zipStore.get(name).has(f.zip_entry));
      held.forEach((f) => { f.downloaded_as = saved; });
      st.savedZips = { ...st.savedZips, [saved]: [...((st.savedZips || {})[saved] || []), ...held.map((f) => f.zip_entry)] };
      zipStore.delete(name);
      if (checkpointed) await putUnfinished(db, st);
    }
  };

  const saveDownload = async (name, blob) => {
    if (EXT) {
      // Saved by the extension into <downloads>/chat-export/, with no Save dialog. It answers once the file is
      // written. Anything else stops the save here, so nothing is recorded for messages that may not be on disk.
      try {
        await RAW.get('settings'); // a quick question first: a silent extension shows in seconds, not after the long wait for a download
        return await Ext.download(name, blob);
      } catch (e) {
        const why = scrub(e.message).replace(/^download /, '');
        if (/^download /.test(e.message)) throw new SaveError(`${name} was not saved (${why}). Nothing was recorded; save again.`, why, false);
        throw new SaveError(`The extension did not confirm that ${name} was saved (${why}). Nothing was recorded; save again. If the extension was just updated or reloaded, press its toolbar button first.`, why, true);
      }
    }
    pageDownload(name, blob); // outside the extension: the mock page, development
    return name;
  };
  // An ordinary download from the page, with no way to know how it ended
  const pageDownload = (name, blob) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name; a.style.display = 'none';
    document.body.appendChild(a); a.click(); a.remove();
    // Keep the file available for an hour: a browser that asks where to save each download may not
    // get to this one for a while, and once the link is released the download can no longer complete.
    setTimeout(() => URL.revokeObjectURL(url), 3600000);
  };

  // An export (watch list or history): listed only once it is saved
  const saveExport = async (kind, name, data) => {
    try {
      await recordExport(kind, await saveDownload(name, new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' })));
      render(true);
    } catch (e) { flash(scrub(e.message), 'err'); }
  };

  // merge.py reads each capture ID once, so a fuller file under an ID already used would be ignored. Before a run
  // that can still grow is saved, its unfinished copy gets a new ID, for when the tab closes during that save.
  const setAside = async (db, st) => {
    const next = { ...st, captureId: uuid(), zipName: null };
    await putUnfinished(db, next);
    return next;
  };
  // Once a save is done its unfinished copy goes, if it is still the one of this tab
  const dropUnfinished = async (db) => { if (((await db.get('checkpoint')) || {}).tab === TAB_ID) await db.del('checkpoint'); };
  // The same for the run in this tab when its save was not confirmed: the file may exist after all.
  const renewId = (st) => {
    const was = zipNameFor(st);
    const held = zipStore.get(was);
    st.captureId = uuid(); st.zipName = null;
    if (!held) return;
    const now = zipNameFor(st);
    zipStore.delete(was); zipStore.set(now, held);
    for (const r of st.files) if (r.downloaded_as === was && held.has(r.zip_entry)) r.downloaded_as = now;
  };

  // After a save: history, per-conversation state, known threads, watch list. All in one write: a starting point that
  // moved without the threads and attachments still missing before it would leave them behind for good.
  const recordSaved = async (db, st, built, status, reason, batchName = null) => {
    const { capture, name, label, counts } = built;
    const { channel } = st.job, proven = capture.capture.saved;
    const savedAt = nowIso(); // the file is on disk now. In a one-file update that can be long after the capture finished
    const { fingerprint: old, checkedAt, ...rec } = await savedOf(db, channel); // before this run is in the history
    const hist = (await db.get('history')) || [];
    const missing = (await db.get(`missing:${channel}`)) || {};
    const known = (await db.get(`threads:${channel}`)) || {};
    const watch = (await db.get('watch')) || [];
    const lacking = await missingFiles(db, st, capture.files, status), failed = capture.files.filter((f) => /^failed/.test(f.status)).map((f) => lacking[f.file_id]);
    hist.unshift({
      id: capture.capture.id, at: capture.capture.finished_at, status, reason: reason || null,
      channel, label, kind: st.job.kind, range: capture.capture.range,
      counts, duration_ms: capture.capture.duration_ms, file: name, errors: capture.capture.errors.length,
      attachments: [...new Set(capture.files.filter((f) => f.downloaded_as).map((f) => f.downloaded_as))],
      ...(failed.length ? { files_failed: failed.length, files_given_up: failed.filter((m) => m && !tryAgain(m)).length } : {}),
      ...(batchName ? { batch: batchName } : {}),
    });
    const items = [['history', hist.slice(0, 500)]];
    if (Object.keys(lacking).length || await db.get(`files-missing:${channel}`)) items.push([`files-missing:${channel}`, lacking]);
    // A save that a limit stopped can prove nothing, and was still asked for. Without that on record, a later save of
    // other dates would leave no gap before it. One that the person cancelled has the status cancelled: they called it off.
    const stopped = status === 'partial' && st.job.kind === 'conversation';
    let after = rec; // the record as this save leaves it
    if (proven || stopped) {
      const r = st.range, from = askedFrom(r), began = new Date(st.startedAt).getTime() / 1000;
      const until = Math.max(tsNum(from), Math.min(tsNum(r.latest) || Infinity, began)).toFixed(6);
      const asked = [from, stopped ? until : proven.to];
      after = settled({
        ...rec, ...(proven ? { lastSavedAt: savedAt, saved: joinPeriods([...rec.saved, [proven.from, proven.to]]) } : {}),
        asked: joinPeriods([...rec.asked, asked]),
        leftOut: without(rec.leftOut, [asked]), // what is asked for now is no longer left out
      });
    }
    for (const [ts, why] of Object.entries(capture.capture.threads_missing)) {
      if (/^failed/.test(why) && (st.failedThreads || {})[ts]) missing[ts] = { why, tries: ((missing[ts] || {}).tries || 0) + 1 };
      else if (why === PARTLY) missing[ts] = { why, tries: 0 };
      else if (proven && !missing[ts]) missing[ts] = { why, tries: 0 };
    }
    for (const [ts, list] of Object.entries(capture.threads)) {
      if (!readToEnd(st, ts)) continue;
      delete missing[ts];
      const last = list.length ? list[list.length - 1].ts : ts;
      known[ts] = tsNum(last) > tsNum(known[ts]) ? last : (known[ts] || last);
    }
    items.push([`missing:${channel}`, missing], [`threads:${channel}`, known]);
    // A file that was kept and is saved late does not speak for a run that came after it, which may have written one of its own
    const later = hist.some((h) => h.channel === channel && h.at > capture.capture.finished_at);
    const fingerprint = later ? null : await nextFingerprint(capture, after, known);
    if (proven || stopped || fingerprint || old || checkedAt) items.push([`conv:${channel}`, { ...after, ...(fingerprint ? { fingerprint } : {}) }]); // also to take away the old ones
    const w = watch.find((x) => x.channel === channel);
    if (w) {
      Object.assign(w, { label, lastSavedAt: savedAt, runs: (w.runs || 0) + 1 });
      if (proven && tsNum(proven.to) > tsNum(w.lastLatestTs)) w.lastLatestTs = proven.to;
      items.push(['watch', watch]);
    }
    await db.setMany(items);
  };

  // ------------------------------------------------------------------
  // Cross-tab lock
  // ------------------------------------------------------------------
  // There is one unfinished save for each person, so one tab at a time works for them. It holds a Web Lock, which the
  // browser takes back the moment that tab is closed, reloaded or crashes, and not before: also a tab in the background,
  // whose timers hardly run, keeps it. The heartbeat in the page's storage stands in for it where a browser has no such
  // locks, and in a tab that still runs version 1.7.0 or before.
  // Code in the page can reach both. It can make this panel wait, and nothing more: when it takes the lock away, the tab
  // asks for it again, and it still holds what it has collected.
  const TAB_ID = uuid();
  const LOCK_KEY = 'chatexport:lock', SAVING = 'chatexport:saving:';
  const BEAT_LASTS = 75000; // the browser can slow a tab in the background down to one beat a minute
  // Gives a function that lets go of the lock, or null when another tab has it
  const holdLock = (name) => new Promise((res) => {
    let drop;
    const until = new Promise((r) => { drop = r; });
    if (!navigator.locks) { res(drop); return; }
    const ask = (how) => navigator.locks.request(name, how, (got) => { res(got ? drop : null); return got && until; })
      .catch((e) => { if (e.name === 'AbortError') ask({}); else res(drop); }); // taken away: wait in line for it
    ask({ ifAvailable: true });
  });
  const Lock = {
    held: new Map(), // for whom this tab works: { n: how many parts of it do, got: what holdLock() gave }
    timer: null,
    // The last heartbeat of another tab, or null
    beat: () => {
      try { const l = JSON.parse(localStorage.getItem(LOCK_KEY) || 'null'); return l && l.tab !== TAB_ID ? l : null; } catch (e) { return null; }
    },
    // A tab that has only its heartbeat to show that it is at work
    byBeat: () => { const l = Lock.beat(); return !!l && !l.locks && Math.abs(Date.now() - l.t) < BEAT_LASTS; },
    // For whom other tabs work now. '' is a tab that does not say
    others: async () => {
      const all = navigator.locks ? (await navigator.locks.query()).held.map((l) => l.name).filter((n) => n.startsWith(SAVING)) : [];
      return [...(Lock.byBeat() ? [''] : []), ...all.map((n) => n.slice(SAVING.length)).filter((id) => !Lock.held.has(id))];
    },
    take: async (owner) => {
      const l = Lock.held.get(owner) || { n: 0, got: Lock.byBeat() ? Promise.resolve(null) : holdLock(SAVING + owner) };
      l.n++; Lock.held.set(owner, l);
      if (!await l.got) { Lock.release(owner); return false; }
      const beat = () => { try { localStorage.setItem(LOCK_KEY, JSON.stringify({ tab: TAB_ID, t: Date.now(), locks: !!navigator.locks })); } catch (e) { /* the lock itself holds */ } };
      if (!Lock.timer) { beat(); Lock.timer = setInterval(beat, 4000); }
      return true;
    },
    release: (owner) => {
      const l = Lock.held.get(owner);
      if (--l.n) return;
      Lock.held.delete(owner);
      l.got.then((drop) => drop && drop());
      if (Lock.held.size) return;
      clearInterval(Lock.timer); Lock.timer = null;
      try { if (localStorage.getItem(LOCK_KEY) && !Lock.beat()) localStorage.removeItem(LOCK_KEY); } catch (e) { /* ignore */ }
    },
  };

  // ------------------------------------------------------------------
  // UI
  // ------------------------------------------------------------------
  const CSS = `
  :host { all: initial; }
  * { box-sizing: border-box; }
  .panel { position: fixed; right: 16px; bottom: 16px; width: 400px; max-height: calc(100vh - 32px); display: flex; flex-direction: column;
    background: #fff; color: #191919; color-scheme: light; font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    border: 1px solid #d9d9d9; border-radius: 10px; box-shadow: 0 8px 28px rgba(0,0,0,.18); z-index: 2147483000; overflow: hidden; }
  .panel.min .body, .panel.min .tabs, .panel.min .meta { display: none; }
  .panel.asking .tabs, .panel.asking .meta, .panel.asking .viewerbtn, .panel.asking [data-act=dock], .panel.asking .grip { display: none !important; }
  .said { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .panel.docked { top: 0; right: 0; bottom: 0; left: auto; height: 100vh; max-height: 100vh; border-radius: 0; border-width: 0 0 0 1px; box-shadow: -2px 0 10px rgba(0,0,0,.08); }
  .panel.docked .head { cursor: default; }
  .panel.docked.min { bottom: auto; height: auto; width: auto !important; border-width: 0 0 1px 1px; border-radius: 0 0 0 8px; }
  .grip { display: none; position: absolute; left: 0; top: 0; bottom: 0; width: 6px; cursor: ew-resize; z-index: 2; }
  .grip:hover, .grip.on { background: rgba(37,125,224,.25); }
  .panel.docked:not(.min) .grip { display: block; }
  .head { display: flex; align-items: center; gap: 8px; padding: 8px 10px; background: #f6f7f9; border-bottom: 1px solid #e5e5e5; cursor: move; user-select: none; }
  .head b { font-size: 14px; }
  .head .sp { flex: 1; }
  .iconbtn { border: 0; background: transparent; font-size: 16px; cursor: pointer; color: #555; padding: 0 4px; }
  .viewerbtn { border: 0; background: transparent; font: inherit; font-size: 12px; cursor: pointer; color: #1b64be; padding: 2px 4px; white-space: nowrap; }
  .viewerbtn:hover { text-decoration: underline; }
  .stale { background: #fff4d6; border: 1px solid #e8c766; border-radius: 6px; padding: 6px 8px; color: #4a3800; line-height: 1.4; }
  .meta { padding: 6px 10px; border-bottom: 1px solid #eee; font-size: 12px; color: #555; display: grid; gap: 4px; }
  .meter { height: 6px; background: #eee; border-radius: 3px; overflow: hidden; }
  .meter > i { display: block; height: 100%; background: #257de0; }
  .meter.warn > i { background: #f2a600; } .meter.full > i { background: #dc3c3d; }
  .tabs { display: flex; border-bottom: 1px solid #e5e5e5; }
  .tabs button { flex: 1 1 auto; border: 0; background: #fff; padding: 7px 5px; cursor: pointer; font: inherit; color: #555; border-bottom: 2px solid transparent; white-space: nowrap; }
  .tabs button.on { color: #191919; border-bottom-color: #257de0; font-weight: 600; }
  .body { overflow: auto; padding: 10px; display: grid; gap: 10px; align-content: start; flex: 1 1 auto; min-height: 0; }
  .card { border: 1px solid #e5e5e5; border-radius: 8px; padding: 8px 10px; display: grid; gap: 6px; }
  .card h4 { margin: 0; font-size: 12px; color: #666; font-weight: 600; text-transform: uppercase; letter-spacing: .03em; }
  .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  label { display: flex; gap: 6px; align-items: center; cursor: pointer; }
  input[type=text], input[type=date], input[type=number], select { font: inherit; padding: 4px 6px; border: 1px solid #ccc; border-radius: 6px; background: #fff; color: #191919; }
  input[type=text] { width: 100%; }
  input[type=number] { width: 90px; }
  .btn { font: inherit; padding: 5px 10px; border-radius: 6px; border: 1px solid #c8c8c8; background: #fff; cursor: pointer; color: #191919; }
  .btn:hover { background: #f3f3f3; }
  .btn.primary { background: #1b64be; border-color: #1b64be; color: #fff; }
  .btn.primary:hover { background: #164f99; }
  :is(button, input, select, a, [tabindex]):focus-visible { outline: 2px solid #1b64be; outline-offset: 1px; }
  .btn.danger { color: #b42828; border-color: #e3b4b4; }
  .btn:disabled { opacity: .5; cursor: default; }
  .muted { color: #666; font-size: 12px; }
  .runs { display: grid; gap: 8px; }
  .run { border: 1px solid #ececec; border-radius: 8px; padding: 7px 9px; display: grid; gap: 4px; min-width: 0; overflow-wrap: anywhere; }
  .run-top { display: flex; align-items: baseline; gap: 6px; min-width: 0; }
  .run-top b { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .run-top .when { color: #666; font-size: 11px; white-space: nowrap; }
  .st { font-size: 11px; font-weight: 600; white-space: nowrap; }
  .chips { display: flex; flex-wrap: wrap; gap: 4px; }
  .chip { background: #f3f5f8; border-radius: 9px; padding: 0 7px; font-size: 11px; color: #444; }
  .chip b { color: #191919; }
  details.files summary { cursor: pointer; font-size: 12px; color: #1b64be; }
  details.files[open] summary { margin-bottom: 4px; }
  .file { display: flex; align-items: center; gap: 6px; font: 11px/1.35 ui-monospace, Menlo, monospace; color: #333; padding: 2px 0; border-top: 1px solid #f2f2f2; }
  .file span { flex: 1; min-width: 0; overflow-wrap: anywhere; }
  .file .tag { font: 10px -apple-system, sans-serif; color: #666; flex: none; }
  .btn.sm { padding: 1px 7px; font-size: 11px; flex: none; }
  .target { font-weight: 600; }
  .pill { display: inline-block; padding: 0 6px; border-radius: 9px; background: #eef4fc; color: #1b64be; font-size: 11px; font-weight: 600; }
  .bar { height: 8px; background: #eee; border-radius: 4px; overflow: hidden; }
  .bar > i { display: block; height: 100%; width: 0; background: #257de0; transition: width .3s; }
  .bar.indet > i { width: 30% !important; animation: slide 1.2s infinite linear; }
  @keyframes slide { from { margin-left: -30%; } to { margin-left: 100%; } }
  .stats { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px; }
  .stat { background: #f6f7f9; border-radius: 6px; padding: 4px 6px; }
  .stat b { display: block; font-size: 15px; }
  .stat span { font-size: 11px; color: #666; }
  .log { font: 11px/1.4 ui-monospace, Menlo, monospace; color: #444; max-height: 110px; overflow: auto; background: #fafafa; border-radius: 6px; padding: 4px 6px; white-space: pre-wrap; }
  .banner { padding: 8px 10px; border-radius: 8px; background: #fff7e0; border: 1px solid #f2d27a; display: grid; gap: 6px; }
  .banner.err { background: #fdecec; border-color: #efb4b4; }
  .banner.ok { background: #e9f7ec; border-color: #a8dcb3; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; }
  td, th { text-align: left; padding: 4px 4px; border-bottom: 1px solid #eee; vertical-align: top; }
  th { color: #666; font-weight: 600; }
  .st-complete { color: #0a7a1e; } .st-partial { color: #9a6700; } .st-cancelled, .st-failed { color: #b42828; }
  svg text { font: 10px -apple-system, BlinkMacSystemFont, sans-serif; fill: #666; }
  .tip { position: fixed; pointer-events: none; background: #191919; color: #fff; font-size: 12px; padding: 4px 7px; border-radius: 5px; z-index: 2147483001; display: none; white-space: nowrap; }
  .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 6px 10px; }
  .grid2 label { justify-content: space-between; }
  .hidden { display: none !important; }
  .finder { margin-top: 6px; border: 1px solid #e3e3e3; border-radius: 8px; padding: 6px; background: #fafafa; }
  .finder input { width: 100%; }
  [data-id=finder-results] { max-height: 220px; overflow: auto; margin-top: 6px; }
  .pick { display: block; width: 100%; text-align: left; font: inherit; font-size: 12.5px; border: 0; border-radius: 6px; background: none; padding: 5px 6px; cursor: pointer; color: inherit; }
  .pick:hover { background: #e8f1fc; }
  .listbar { display: flex; align-items: center; gap: 8px; }
  .listbar .sp { flex: 1; }
  .linkbtn { border: 0; background: none; padding: 0; font: inherit; font-size: 12px; color: #1b64be; cursor: pointer; }
  .linkbtn:hover { text-decoration: underline; }
  .wlist { display: grid; gap: 6px; }
  .wcard { border: 1px solid #e3e3e3; border-radius: 8px; background: #fff; min-width: 0; }
  .wcard.open { border-color: #b9d3f3; box-shadow: 0 1px 4px rgba(37,125,224,.10); }
  .whead { display: flex; align-items: center; gap: 8px; width: 100%; border: 0; background: none; padding: 7px 8px; text-align: left; font: inherit; color: inherit; cursor: pointer; border-radius: 8px; min-width: 0; }
  .whead:hover { background: #f3f7fd; }
  .caret { flex: none; width: 12px; color: #777; font-size: 11px; transition: transform .15s; }
  .wcard.open .caret { transform: rotate(90deg); }
  .wname { flex: 1; min-width: 0; display: grid; }
  .wname b, .wname .muted { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .wtag { flex: none; font-size: 11px; color: #444; background: #f3f5f8; border-radius: 9px; padding: 0 7px; }
  .wtag.blue { background: #eef4fc; color: #1b64be; }
  .wbody { display: none; padding: 4px 10px 10px 28px; gap: 8px; }
  .wcard.open .wbody { display: grid; }
  .kv { display: grid; grid-template-columns: 1fr 1fr; gap: 6px 12px; }
  .kv div { min-width: 0; overflow-wrap: anywhere; }
  .kv i { display: block; font-style: normal; font-size: 11px; color: #666; }
  .crow { display: flex; align-items: center; gap: 6px; border-top: 1px solid #f0f0f0; padding: 6px 2px; min-width: 0; }
  .crow:first-child { border-top: 0; }
  .copen { flex: 1; min-width: 0; display: grid; border: 0; background: none; padding: 3px 4px; margin: -3px 0; text-align: left; font: inherit; color: inherit; cursor: pointer; border-radius: 6px; }
  .copen:hover { background: #eef4fc; }
  .copen b { color: #1b64be; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .copen .muted { overflow-wrap: anywhere; }
  .fchips { display: flex; flex-wrap: wrap; gap: 4px; }
  .fchip { border: 1px solid #d9d9d9; background: #fff; border-radius: 12px; padding: 1px 9px; font: inherit; font-size: 12px; cursor: pointer; color: #444; }
  .fchip.on { background: #1b64be; border-color: #1b64be; color: #fff; }
  .batch { border-color: #b9d3f3; }
  .blist { display: grid; gap: 0; margin: 0; padding: 0; list-style: none; max-height: 520px; overflow: auto; }
  .bitem { display: grid; grid-template-columns: 16px minmax(0, 1fr) auto; gap: 0 8px; align-items: baseline; padding: 5px 2px; border-top: 1px solid #f0f0f0; }
  .bitem:first-child { border-top: 0; }
  .bitem .bi { text-align: center; color: #777; }
  .bitem b { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .bitem .bs { font-size: 11px; font-weight: 600; white-space: nowrap; color: #666; }
  .bitem .bd { grid-column: 2 / -1; color: #666; font-size: 12px; overflow-wrap: anywhere; }
  .bitem .bar { grid-column: 2 / -1; height: 5px; margin-top: 3px; }
  .bitem.waiting b, .bitem.notrun b, .bitem.skipped b { font-weight: 400; color: #666; }
  .bitem.running .bi, .bitem.running .bs { color: #1b64be; }
  .bitem.saved .bi, .bitem.saved .bs { color: #0a7a1e; }
  .bitem.partial .bi, .bitem.partial .bs { color: #9a6700; }
  .bitem.failed .bi, .bitem.failed .bs, .bitem.cancelled .bi, .bitem.cancelled .bs { color: #b42828; }
  details.how summary { cursor: pointer; font-size: 12px; color: #1b64be; }
  details.how ul { margin: 6px 0 0; padding-left: 18px; font-size: 12px; color: #333; display: grid; gap: 4px; }
  `;

  const host = document.createElement('div');
  host.id = HOST_ID;
  // Closed, so that the page's code cannot walk from the host to the buttons in it. On the mock page it stays open for the tests.
  const root = host.attachShadow({ mode: EXT ? 'closed' : 'open' });
  root.innerHTML = `<style>${CSS}</style>
  <div class="panel asking" part="panel">
    <div class="said" role="status"></div>
    <div class="grip" data-grip title="Drag to change the panel's width"></div>
    <div class="head" data-drag>
      <b>Message Archive</b><span class="pill">v${TOOL_VERSION}</span><span class="sp"></span>
      ${EXT ? '<button class="viewerbtn" data-act="viewer" title="Open your merged archive in a new tab">Open viewer &#8599;</button>' : ''}
      <button class="iconbtn" data-act="dock" title="Dock on the right" aria-label="Dock on the right">&#8677;</button>
      <button class="iconbtn" data-act="min" title="Minimise" aria-label="Minimise">&#8211;</button>
      <button class="iconbtn" data-act="close" title="Close (keeps any run going)" aria-label="Close, keeping any run going">&#215;</button>
    </div>
    <div class="meta">
      <div class="row"><span data-id="who">Not connected</span><span class="sp" style="flex:1"></span><button class="btn" data-act="connect">Test connection</button></div>
      <div class="row" style="gap:6px"><span class="muted" style="min-width:120px" data-id="budgetText">Requests today: -</span><div class="meter" style="flex:1" data-id="budget"><i style="width:0"></i></div></div>
      ${staleExtension() ? `<div class="stale" data-id="stale"><b>Reload the extension to finish updating.</b> The browser is still running version ${esc(staleExtension())}; this panel is ${TOOL_VERSION}. Open <code>${EXT_PAGE}</code>, press <b>Reload</b> on Message Export &amp; Archive for Slack, then reload this tab and click the toolbar button.</div>` : ''}
    </div>
    <div class="tabs" role="tablist" aria-label="Message Archive">
      <button role="tab" id="tab-save" aria-controls="pane-save" aria-selected="true" class="on" data-tab="save">Save</button>
      <button role="tab" id="tab-watch" aria-controls="pane-watch" aria-selected="false" tabindex="-1" data-tab="watch">Watch list</button>
      <button role="tab" id="tab-convs" aria-controls="pane-convs" aria-selected="false" tabindex="-1" data-tab="convs">Conversations</button>
      <button role="tab" id="tab-history" aria-controls="pane-history" aria-selected="false" tabindex="-1" data-tab="history">History</button>
      <button role="tab" id="tab-settings" aria-controls="pane-settings" aria-selected="false" tabindex="-1" data-tab="settings">Settings</button>
    </div>
    <div class="body" role="tabpanel" id="pane-save" aria-labelledby="tab-save" data-pane="save"></div>
    <div class="body hidden" role="tabpanel" id="pane-watch" aria-labelledby="tab-watch" data-pane="watch"></div>
    <div class="body hidden" role="tabpanel" id="pane-convs" aria-labelledby="tab-convs" data-pane="convs"></div>
    <div class="body hidden" role="tabpanel" id="pane-history" aria-labelledby="tab-history" data-pane="history"></div>
    <div class="body hidden" role="tabpanel" id="pane-settings" aria-labelledby="tab-settings" data-pane="settings"></div>
  </div>
  <div class="tip" data-id="tip"></div>`;
  document.documentElement.appendChild(host);

  // Slack moves typing and pastes that do not land in a text box into its own message box. Inside the
  // panel's shadow DOM Slack only sees this host element, so while a panel field has focus the host is
  // marked editable (its own content stays read-only), and key, paste and input events stop at the panel.
  const isField = (el) => !!el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) && !/^(radio|checkbox|button|file)$/.test(el.type || '');
  root.addEventListener('focusin', (e) => { if (isField(e.target)) host.setAttribute('contenteditable', 'true'); else host.removeAttribute('contenteditable'); });
  root.addEventListener('focusout', () => host.removeAttribute('contenteditable'));
  const KEY_EVENTS = ['keydown', 'keypress', 'keyup', 'paste', 'copy', 'cut', 'beforeinput', 'input', 'compositionstart', 'compositionupdate', 'compositionend'];
  KEY_EVENTS.forEach((t) => host.addEventListener(t, (e) => e.stopPropagation()));
  // Listeners Slack adds in the capture phase below the window never see an event typed into a panel field.
  // Outside a closed root an event names the host only, so the root is asked which field has the focus.
  const fieldGuard = (e) => { if (e.target === host && isField(root.activeElement)) e.stopImmediatePropagation(); };
  const GUARD_EVENTS = ['keydown', 'keypress', 'keyup', 'paste'];
  GUARD_EVENTS.forEach((t) => window.addEventListener(t, fieldGuard, true));

  const $ = (sel, el = root) => el.querySelector(sel);
  const $$ = (sel, el = root) => [...el.querySelectorAll(sel)];
  const panel = $('.panel');
  const tip = $('[data-id=tip]');
  const showTip = (e, html) => { tip.innerHTML = html; tip.style.display = 'block'; tip.style.left = `${Math.min(e.clientX + 12, innerWidth - tip.offsetWidth - 8)}px`; tip.style.top = `${e.clientY - 30}px`; };
  const hideTip = () => { tip.style.display = 'none'; };
  const bindTips = (el) => {
    $$('[data-tip]', el).forEach((n) => {
      n.addEventListener('mousemove', (e) => showTip(e, n.getAttribute('data-tip')));
      n.addEventListener('mouseleave', hideTip);
    });
  };

  // Floating or docked on the right. Docked can also narrow Slack so the panel does not cover it:
  // the page body gets a transform, which makes it the containing block for Slack's fixed-position
  // layout, and a width that leaves room for the panel. The panel's own element hangs off <html>,
  // outside <body>, so it is not affected. Closing, minimising, floating or unloading the panel
  // removes that style again.
  const DOCK_STYLE_ID = 'chat-export-dock-style';
  const dockWidth = () => Math.round(Math.min(Math.max(Number(settings.dockWidth) || 420, 320), Math.max(320, innerWidth - 360)));
  // Narrowing the body is not enough on a page that sizes parts of itself to the window (width:100vw,
  // or a width worked out from the window): those still reach under the panel. So, while docked, any
  // large element that still crosses into the panel's strip is capped at the width of its container
  // (data-chat-export-fit), looking again every 1.5 s because Slack redraws parts of the page.
  const FIT = 'data-chat-export-fit';
  let fitTimer = null;
  let roomPx = 0;
  const fitToRoom = () => {
    if (!roomPx || !document.body) return;
    const edge = innerWidth - roomPx + 1;
    const big = innerWidth * 0.25;
    let level = [...document.body.children];
    for (let depth = 0; depth < 12 && level.length && level.length < 600; depth++) {
      const next = [];
      for (const el of level) {
        if (el === host || /^(SCRIPT|STYLE|LINK|META|NOSCRIPT|TEMPLATE)$/.test(el.tagName)) continue;
        const r = el.getBoundingClientRect();
        if (r.width < big) continue;
        if (r.right > edge && !el.hasAttribute(FIT)) el.setAttribute(FIT, '');
        next.push(...el.children);
      }
      level = next;
    }
  };
  const setRoom = (px) => {
    let s = document.getElementById(DOCK_STYLE_ID);
    const css = px ? `body{transform:translateZ(0)!important;width:calc(100vw - ${px}px)!important;min-width:0!important;max-width:none!important;height:100vh!important;overflow:hidden!important;}
      [${FIT}]{max-width:100%!important;box-sizing:border-box!important;}` : '';
    roomPx = px;
    if (px && !fitTimer) fitTimer = setInterval(fitToRoom, 1500);
    if (!px && fitTimer) { clearInterval(fitTimer); fitTimer = null; }
    if ((s ? s.textContent : '') === css) { fitToRoom(); return; }
    if (css) {
      if (!s) { s = document.createElement('style'); s.id = DOCK_STYLE_ID; (document.head || document.documentElement).appendChild(s); }
      s.textContent = css;
    } else {
      if (s) s.remove();
      document.querySelectorAll(`[${FIT}]`).forEach((el) => el.removeAttribute(FIT));
    }
    fitToRoom();
    window.dispatchEvent(new Event('resize')); // let Slack re-measure its lists
    setTimeout(fitToRoom, 300); // and fit what it drew after re-measuring
  };
  const applyLayout = () => {
    if (lost) return;
    const docked = settings.panelMode === 'dock';
    const shown = host.style.display !== 'none';
    const min = panel.classList.contains('min');
    panel.classList.toggle('docked', docked);
    const db = $('[data-act=dock]');
    db.innerHTML = docked ? '&#8689;' : '&#8677;';
    db.title = docked ? 'Float the panel' : 'Dock on the right';
    if (docked) {
      ['left', 'top', 'right', 'bottom'].forEach((k) => { panel.style[k] = ''; });
      panel.style.width = `${dockWidth()}px`;
    } else panel.style.width = '';
    setRoom(docked && shown && !min && settings.dockPush !== false ? dockWidth() : 0);
  };
  const setPanelMode = async (mode) => { if (!agreed) return; settings.panelMode = mode; await saveSettings(); applyLayout(); render(true); };
  const onResize = () => { if (settings.panelMode === 'dock') applyLayout(); };
  window.addEventListener('resize', onResize);

  // Drag the left edge to change the docked width
  (() => {
    const grip = $('[data-grip]');
    let on = false;
    grip.addEventListener('mousedown', (e) => { on = true; grip.classList.add('on'); e.preventDefault(); });
    window.addEventListener('mousemove', (e) => {
      if (!on) return;
      settings.dockWidth = Math.round(innerWidth - e.clientX);
      panel.style.width = `${dockWidth()}px`;
    });
    window.addEventListener('mouseup', async () => {
      if (!on) return;
      on = false; grip.classList.remove('on');
      settings.dockWidth = dockWidth(); await saveSettings(); applyLayout();
    });
  })();

  // Drag to move (floating only)
  (() => {
    let sx, sy, ox, oy, drag = false;
    $('[data-drag]').addEventListener('mousedown', (e) => {
      if (e.target.closest('button') || settings.panelMode === 'dock') return;
      drag = true; const r = panel.getBoundingClientRect(); sx = e.clientX; sy = e.clientY; ox = r.left; oy = r.top;
      panel.style.right = 'auto'; panel.style.bottom = 'auto'; panel.style.left = `${ox}px`; panel.style.top = `${oy}px`;
      e.preventDefault();
    });
    window.addEventListener('mousemove', (e) => { if (drag) { panel.style.left = `${ox + e.clientX - sx}px`; panel.style.top = `${Math.max(0, oy + e.clientY - sy)}px`; } });
    window.addEventListener('mouseup', () => { drag = false; });
  })();

  let me = null; // auth.test result (no token)
  let legacy = null; // data from before v1.5.4 that nobody has claimed yet: { channels: [{ channel, label }], rest }
  let running = null; // { st, ctx }
  let lookAgain = false; // is this still the same person's tab? Checked when the tab moves, and after every save
  let currentTab = 'save';

  const setTab = (t) => {
    currentTab = t;
    if (t === 'watch') restoreOffer.at = 0; // look for a newer restore file each time the tab is opened
    $$('.tabs button').forEach((b) => { const on = b.dataset.tab === t; b.classList.toggle('on', on); b.setAttribute('aria-selected', String(on)); b.tabIndex = on ? 0 : -1; });
    $$('[data-pane]').forEach((p) => p.classList.toggle('hidden', p.dataset.pane !== t));
    render(true);
  };
  $$('.tabs button').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.tab)));
  $('.tabs').addEventListener('keydown', (e) => {
    const all = $$('.tabs button'), at = all.indexOf(e.target);
    const to = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: all.length - 1 }[e.key];
    if (at < 0 || to === undefined) return;
    e.preventDefault();
    const b = all[(to + all.length) % all.length];
    b.click(); b.focus();
  });

  $('[data-act=min]').addEventListener('click', () => { panel.classList.toggle('min'); applyLayout(); });
  // Open the archive's viewer.html. Only the extension can: a web page may not open a local file.
  const openViewer = async () => {
    const say = (text, act) => { if (panel.classList.contains('min')) { panel.classList.remove('min'); applyLayout(); } flash(text, 'err', act || null); };
    if (staleExtension()) { say(`Reload the extension first (see the note at the top): the version still running, ${staleExtension()}, cannot open the viewer.`); return; }
    let r;
    try { r = await Ext.viewer(); } catch (e) { r = { why: e.message }; }
    if (r.ok) { if (flashMsg && flashMsg.viewer) { flashMsg = null; render(true); } return; }
    if (r.why === 'merge') say('There is no viewer to open yet. It appears after the next merge with merge.py 1.4.0 or later.');
    else if (r.why === 'access') {
      say('The browser does not let this extension open files on your computer yet. In its settings, turn on "Allow access to file URLs", then come back here, click the Message Archive toolbar button and try again.',
        { label: 'Open its settings', fn: () => Ext.viewer(true).catch(() => {}) });
    } else say(`Could not open the viewer: ${r.why}.`);
    if (flashMsg) flashMsg.viewer = true;
  };
  { const v = $('[data-act=viewer]'); if (v) v.addEventListener('click', openViewer); }
  $('[data-act=close]').addEventListener('click', () => { host.style.display = 'none'; applyLayout(); });
  $('[data-act=dock]').addEventListener('click', () => setPanelMode(settings.panelMode === 'dock' ? 'float' : 'dock'));
  $('[data-act=connect]').addEventListener('click', () => { if (agreed) connect(); });

  const connect = async () => {
    const who = $('[data-id=who]');
    who.textContent = 'Connecting...';
    try {
      const made = forgotten, j = await Session.connect();
      const moved = !me || me.user_id !== j.user_id || me.team_id !== j.team_id;
      me = { user_id: j.user_id, user: j.user, team: j.team, team_id: j.team_id, url: j.url };
      if (moved) { await ownerChanged(); await render(true); }
      if (made !== forgotten) return false; // the same: forgotten while their data was being shown
      who.innerHTML = `Signed in as <b>${esc(j.user)}</b> on ${esc(j.team || '')}`; // once what the panel shows is theirs
      await refreshBudget();
      return true;
    } catch (e) {
      if (e.kind === 'cancel') return false; // the local data was forgotten meanwhile, and the first question is up
      who.innerHTML = `<span style="color:#b42828">Not connected</span>`;
      flash(scrub(e.message), 'err');
      return false;
    }
  };

  // Show this person's own data, and nothing left on screen from someone else's
  const ownerChanged = async () => {
    const db = myStore(), here = Session.info().teamId, made = forgotten;
    // Before anything that waits, so that no button on the screen can still use what is the last person's
    finder.list = null; finder.q = ''; finder.error = ''; finder.loading = false; finder.asked = new Set(); lookedUp.clear();
    saveForm.pick = null; saveForm.range = null; saveForm.link = '';
    openCards.clear();
    restoreOffer.value = null; restoreOffer.at = 0;
    if (!isBusy()) { afterCancel = null; resumeOffer = null; elsewhere = null; if (!(batch && batch.held.length)) batch = null; }
    legacy = null;
    if (flashMsg && flashMsg.act) flashMsg = null; // an Undo, for example
    const owners = (await DB.get('owners')) || {};
    if (made !== forgotten) return;
    if (owners[here] !== db.owner) await DB.set('owners', { ...owners, [here]: db.owner });
    const old = await findLegacy(db);
    if (db.owner !== Owner.id) return; // it changed again meanwhile, and that change does the rest
    legacy = old;
    if (legacy) legacy.unticked = new Set(); // kept here, because the Save and the Watch list tab each draw this card
    await lookElsewhere();
  };

  // What other tabs do: 'mine' is a save for this person, 'theirs' one for another account, '' none. null: not looked yet.
  // An unfinished save is offered only while no other tab is at work on it, and then as far as that tab got. What this tab
  // offers stays meanwhile, out of sight: it can be all there is.
  let elsewhere = null;
  const lookElsewhere = async () => {
    if (!Owner.sure || isBusy()) return;
    const db = myStore(), who = await Lock.others(), was = elsewhere;
    const now = !who.length ? '' : who.includes(db.owner) || who.includes('') ? 'mine' : 'theirs';
    if (now === was || isBusy() || db.owner !== Owner.id) return;
    if (now !== 'mine' && (was === 'mine' || was === null)) { // before anything changes, so that the next second tries again when this fails
      const cp = await readUnfinished(db), st = resumeOffer || afterCancel;
      if (elsewhere !== was || isBusy() || Lock.held.has(db.owner) || db.owner !== Owner.id) return;
      // Not as this tab's own work, even if it once was: it can come from an import, and a file with its ID was saved since
      if (!st || !upToDate(st, cp)) { afterCancel = null; resumeOffer = cp && { ...cp, tab: null }; }
    }
    elsewhere = now;
    render();
  };
  // Does something while no other tab works for this person, or says why not
  const alone = async (db, work) => {
    if (!await Lock.take(db.owner)) {
      elsewhere = null; await lookElsewhere();
      const cp = await db.get('checkpoint').catch(() => null), l = Lock.beat();
      flash(`Another Slack tab is saving ${cp && cp.label && l && cp.tab === l.tab ? `${cp.label} ` : ''}now. Wait until it is done.`);
      return false;
    }
    try { return await work(); } finally { Lock.release(db.owner); }
  };

  // ---------------- Data from before v1.5.4 ----------------
  // It does not say whose it is, so the person does. It is copied, never changed or removed: going back to an
  // older version finds it as it was. `assigned` remembers which conversations were claimed, and by whom.
  // `checkpoint` in it stands for the unfinished save.
  const LEFT = 'not mine:';
  const isFree = (assigned, what, owner) => !assigned[what] || (String(assigned[what]).startsWith(LEFT) && !assigned[what].split(' ').includes(owner));
  const findLegacy = async (db) => {
    const keys = (await RAW.keys()).filter((k) => OWNED.test(k));
    if (!keys.length) return null;
    const assigned = (await DB.get('assigned')) || {};
    const watch = (await RAW.get('watch')) || [];
    const hist = (await RAW.get('history')) || [];
    const found = new Map();
    const add = (channel, label) => { if (channel && !found.has(channel)) found.set(channel, label || channel); };
    watch.forEach((w) => add(w.channel, w.label));
    hist.forEach((h) => add(h.channel, h.label));
    for (const k of keys) if (/^(conv|threads):/.test(k)) add(k.slice(k.indexOf(':') + 1), '');
    // An unfinished save says which workspace it was made in, so it is offered only there. Not by whom: it holds what
    // they collected, so that is part of the question.
    const cp = keys.includes('checkpoint') && isFree(assigned, 'checkpoint', db.owner) && !(await db.get('checkpoint')) ? await RAW.get('checkpoint') : null;
    const team = cp && (parseClientPath((cp.sourceUrl || '').replace(/^[a-z]+:\/\/[^/]+/, '')) || {}).teamOrEnt;
    const here = db.ids.map((x) => x.split('/')[0]);
    const unfinished = cp && cp.job && here.includes(team) ? { label: cp.label || cp.job.channel, messages: (cp.messages || []).length } : null;
    const channels = [...found].filter(([c]) => isFree(assigned, c, db.owner)).map(([channel, label]) => ({ channel, label }));
    return channels.length || unfinished ? { channels, unfinished } : null;
  };

  // shown: what the question listed. mine: what the person says is theirs, by conversation ID. The rest is offered again
  // to the next person.
  const claimLegacy = async (db, shown, mine) => {
    const who = whoNow(), wanted = new Set(mine);
    const kindOfKey = (k) => k.slice(0, k.indexOf(':')), idOf = (k) => k.slice(k.indexOf(':') + 1);
    const mayTake = (k) => /^(conv|threads|conv-name)$/.test(kindOfKey(k)) ? wanted.has(idOf(k)) : kindOfKey(k) === 'user' && wanted.size > 0;
    const old = [];
    for (const k of (await RAW.keys()).filter((x) => OWNED.test(x) && mayTake(x))) old.push([k, await RAW.get(k)]); // can take seconds
    const [oldWatch, oldHist, oldSave] = await Promise.all(['watch', 'history', 'checkpoint'].map((k) => RAW.get(k)));
    // Another tab can show the same question to someone else, who answered it since. So what is still free is looked up
    // last, right before writing.
    const [was, myWatch, myHist, mySave, keys] = await Promise.all([DB.get('assigned'), db.get('watch'), db.get('history'), db.get('checkpoint'), RAW.keys()]);
    const assigned = was || {}, watch = myWatch || [], hist = myHist || [], have = new Set(keys);
    const asked = [...shown.channels.map((c) => c.channel), ...(shown.unfinished && !mySave ? ['checkpoint'] : [])];
    const taken = asked.filter((x) => wanted.has(x) && !isFree(assigned, x, db.owner));
    for (const x of mine) if (taken.includes(x) || !asked.includes(x)) wanted.delete(x);
    for (const x of asked) if (!taken.includes(x)) assigned[x] = wanted.has(x) ? db.owner : `${assigned[x] || LEFT} ${db.owner}`;
    for (const w of oldWatch || []) if (wanted.has(w.channel) && !watch.some((x) => x.channel === w.channel)) watch.push(w);
    const ids = new Set(hist.map((h) => h.id));
    for (const h of oldHist || []) if (wanted.has(h.channel) && !ids.has(h.id)) hist.push(h);
    hist.sort((a, b) => String(b.at).localeCompare(String(a.at)));
    const save = wanted.has('checkpoint') && oldSave ? { ...oldSave, who, mark: uuid() } : null; // from now on it says whose it is
    await db.setMany([...old.filter(([k]) => mayTake(k) && !have.has(db.key(k))), ['watch', watch], ['history', hist.slice(0, 500)], ['assigned', assigned], ...(save ? [['checkpoint', save]] : [])]);
    if (db.owner === Owner.id) { legacy = null; if (save && !isBusy()) resumeOffer = save; }
    return { got: [...wanted].filter((x) => x !== 'checkpoint').length, save: !!save, taken: taken.length };
  };

  const legacyHtml = () => {
    if (!legacy) return '';
    const n = legacy.channels.length, u = legacy.unfinished, ticked = (id) => (legacy.unticked.has(id) ? '' : 'checked');
    return `<div class="card" data-legacy><h4>Whose are these?</h4>
      <div>This browser holds a watch list, history and starting points from an earlier version, for ${n} conversation${n === 1 ? '' : 's'}${u ? ', and an unfinished save' : ''}. They do not say which workspace or person they belong to. From now on each has its own.</div>
      <div class="muted">Tick the ones from <b>${esc(me.team || me.team_id)}</b>, saved as <b>${esc(me.user)}</b>:</div>
      <div class="finder">${legacy.channels.map((c) => `<label><input type="checkbox" data-legacy-pick="${esc(c.channel)}" ${ticked(c.channel)}> ${esc(c.label)}${c.label === c.channel ? '' : ` <span class="muted">${esc(c.channel)}</span>`}</label>`).join('')}
        ${u ? `<label><input type="checkbox" data-legacy-pick="checkpoint" ${ticked('checkpoint')}> Unfinished save of ${esc(u.label)} <span class="muted">${nf(u.messages)} message${u.messages === 1 ? '' : 's'}</span></label>` : ''}</div>
      <div class="row"><button class="btn primary" data-act="legacy-mine">The ticked ones are mine here</button><button class="btn" data-act="legacy-none">None of them</button></div>
      <div class="muted">The rest are offered again when you open the panel in another workspace. Nothing is deleted.</div></div>`;
  };
  const bindLegacy = (db, pane) => {
    const shown = legacy;
    const done = async (mine) => {
      if (db.owner !== Owner.id || !shown) { render(true); return; } // the question was put to someone else
      try {
        const claim = () => { notWhileSaving(); return claimLegacy(db, shown, mine); };
        const r = await (mine.includes('checkpoint') ? alone(db, claim) : claimLegacy(db, shown, mine)); // the unfinished one takes the place where a save that runs keeps its own
        if (!r) return;
        const { got, save, taken } = r;
        const what = [got || !save ? `${got} conversation${got === 1 ? '' : 's'}` : '', save ? 'the unfinished save' : ''].filter(Boolean).join(' and ');
        flash(`${got || save ? `Took over ${what} from the earlier version.` : 'Left as they are.'}${taken ? ` Left out ${taken} that someone else took over in another tab.` : ''}`, taken ? 'info' : 'ok');
      } catch (e) { flash(scrub(e.message), 'err'); }
    };
    $$('[data-legacy-pick]', pane).forEach((x) => x.addEventListener('change', () => shown.unticked[x.checked ? 'delete' : 'add'](x.dataset.legacyPick)));
    // What was chosen, on this tab or the other one. What this tab shows can be from before
    const chosen = () => [...shown.channels.map((c) => c.channel), ...(shown.unfinished ? ['checkpoint'] : [])].filter((x) => !shown.unticked.has(x));
    const y = $('[data-act=legacy-mine]', pane); if (y) y.addEventListener('click', () => done(chosen()));
    const no = $('[data-act=legacy-none]', pane); if (no) no.addEventListener('click', () => done([]));
  };

  const refreshBudget = async () => {
    const used = await Budget.today();
    const cap = Number(settings.maxCallsDay);
    const pct = Math.min(100, (used / cap) * 100);
    const m = $('[data-id=budget]');
    m.firstElementChild.style.width = `${pct}%`;
    m.classList.toggle('warn', pct >= 75 && pct < 100);
    m.classList.toggle('full', pct >= 100);
    $('[data-id=budgetText]').textContent = `Requests today: ${used} / ${cap}`;
  };

  let flashMsg = null;
  // act: optional { label, fn } shown as a second button (for example Undo or Open in a new tab)
  // Messages are drawn with the rest of the tab, which a screen reader does not notice. This line it reads out.
  const announce = (text) => { const s = $('.said'); s.textContent = ''; setTimeout(() => { s.textContent = text; }, 100); };
  const flash = (text, kind = 'info', act = null) => { flashMsg = { text, kind, act }; announce(text); render(true); };

  // ---------------- Save tab ----------------
  const SAVE_FORM = { scope: 'conversation', range: null, from: '', to: '', threads: true, attachments: 'none', link: '', pick: null };
  const saveForm = { ...SAVE_FORM };
  // Conversation finder: the conversations you are in, from users.conversations, kept for this page load.
  // asked: the people it has looked up since the list was read. naming: the `asked` that a look-up is going on for.
  // cut: Slack gave no way to read the rest of the list.
  const finder = { open: false, q: '', list: null, loading: false, error: '', at: null, asked: new Set(), naming: null, cut: false };
  const loadConversations = async (refresh) => {
    if (finder.loading || (finder.list && !refresh && !finder.error)) return; // a Reload that failed is tried again
    const ctx = makeCtx(), { db } = ctx;
    const gone = () => db.owner !== Owner.id; // someone else's list now, and theirs to load
    finder.loading = true; finder.error = '';
    try {
      const out = new Map(), used = new Set();
      let cursor = '', cut = false;
      do {
        const r = await api('users.conversations', { types: 'public_channel,private_channel,mpim,im', exclude_archived: 'true', limit: '999', cursor }, ctx);
        for (const c of r.channels || []) out.set(c.id, c);
        cursor = (r.response_metadata && r.response_metadata.next_cursor) || '';
        cut = used.has(cursor); // the same page again, and so for ever
        used.add(cursor);
      } while (cursor && !cut);
      const self = me ? me.user : '';
      const list = [];
      for (const c of out.values()) {
        const type = convType(c);
        let label;
        if (type === 'im') label = `DM with ${await Names.label(db, c.user)}`;
        else if (type === 'mpim') label = mpimLabel(c.name, self) || `Group DM ${c.id}`;
        else label = `#${c.name || c.id}`;
        list.push({ id: c.id, type, label, user: c.user || null, name: c.name || '' });
      }
      if (gone()) return;
      finder.list = list; finder.at = nowIso(); finder.asked = new Set(); finder.cut = cut;
      refreshBudget();
    } catch (e) { if (gone()) return; finder.error = e.message; }
    finder.loading = false;
  };
  const TYPE_WORD = { channel: 'channel', private: 'private channel', mpim: 'group DM', im: 'DM' };
  const finderMatches = () => {
    const q = finder.q.trim().toLowerCase();
    if (!finder.list || q.length < 2) return [];
    const words = q.split(/\s+/);
    return finder.list.filter((c) => words.every((w) => `${c.label} ${c.name} ${c.id}`.toLowerCase().includes(w)))
      .sort((a, b) => (a.label.toLowerCase().startsWith(q) ? 0 : 1) - (b.label.toLowerCase().startsWith(q) ? 0 : 1) || a.label.localeCompare(b.label))
      .slice(0, 25);
  };
  // DMs whose person is not in the names cache yet: look up a few shown ones. Each person is asked for once until the
  // list is read again, and one look-up at a time for each list: one that still waits for Slack must not hold up the
  // next. The results are drawn again after it and at every key, so somebody Slack cannot name would be asked for
  // without end.
  const resolveShownDMs = async (shown) => {
    const { asked } = finder;
    const todo = shown.filter((c) => c.type === 'im' && c.user && /^DM with [UW][A-Z0-9]+$/.test(c.label) && !asked.has(c.user)).slice(0, 8);
    if (!todo.length || running || finder.naming === asked) return;
    const ctx = makeCtx(), { db } = ctx;
    finder.naming = asked;
    for (const c of todo) {
      if (finder.asked !== asked) break; // that list is gone
      asked.add(c.user);
      try {
        const u = await api('users.info', { user: c.user }, ctx);
        await Names.putUser(db, c.user, userRecord(u.user));
        c.label = `DM with ${await Names.label(db, c.user)}`;
      } catch (e) { /* keep the ID */ }
    }
    if (finder.naming === asked) finder.naming = null;
    refreshBudget();
    paintFinder();
  };
  let paintFinder = () => {};
  let estimateResolver = null;
  let lastEstimate = null;
  let progress = { phase: '', done: 0, total: null, unit: '', log: [] };
  let resumeOffer = null; // checkpoint found at start
  let afterCancel = null; // st waiting for a decision

  const BAD_LINK = 'That is not a link to a Slack message or conversation. In Slack, use Copy link on a message, or press Clear to use the open conversation.';
  const detectTarget = () => {
    if (saveForm.pick && !saveForm.link) return { kind: 'conversation', channel: saveForm.pick, from: 'finder' };
    if (saveForm.link) { // nothing else is chosen instead of a link that is wrong
      const linked = parseMessageLink(saveForm.link);
      if (!linked) return null;
      if (linked.threadTs) return { kind: 'thread', channel: linked.channel, threadTs: linked.threadTs, from: 'link' };
      return { kind: 'conversation', channel: linked.channel, from: 'link' };
    }
    const p = parseClientPath();
    if (!p) return null;
    if (saveForm.scope === 'thread' && p.threadTs) return { kind: 'thread', channel: p.threadChannel, threadTs: p.threadTs, from: 'tab' };
    if (p.channel) return { kind: 'conversation', channel: p.channel, from: 'tab', threadOpen: !!p.threadTs };
    if (p.threadTs) return { kind: 'thread', channel: p.threadChannel, threadTs: p.threadTs, from: 'tab' };
    return null;
  };

  const lookedUp = new Set();
  const lookupName = async (channel) => {
    if (!channel || lookedUp.has(channel) || running || !Session.get()) return;
    lookedUp.add(channel);
    const ctx = makeCtx(), { db } = ctx;
    if (await Names.conv(db, channel)) return;
    try {
      const info = await api('conversations.info', { channel }, ctx);
      if (info.channel.is_im && info.channel.user && !(await Names.user(db, info.channel.user))) {
        const u = await api('users.info', { user: info.channel.user }, ctx);
        await Names.putUser(db, info.channel.user, userRecord(u.user));
      }
      await Names.putConv(db, channel, { label: await convLabel(db, info.channel, null), name: info.channel.name || '', type: convType(info.channel), looked_up_at: nowIso() });
      refreshBudget();
      render();
    } catch (e) { /* the name shows as the ID until the first save */ }
  };

  const renderSave = async (pane) => {
    const db = myStore(); // whose data is on the screen, and so whose a button here changes
    const t = detectTarget();
    if (t) lookupName(t.channel);
    const p = parseClientPath();
    const label = t ? await Names.label(db, t.channel) : '';
    const convState = t ? await savedOf(db, t.channel) : null;
    const holes = convState && t.kind === 'conversation' ? gapsOf(convState) : [];
    const badLink = !t && !!saveForm.link; // the range chosen stays while the link is being put right
    if (!saveForm.range && !badLink) saveForm.range = convState && convState.lastLatestTs ? 'since_last' : 'dates';
    if (saveForm.range === 'since_last' && !(convState && convState.lastLatestTs) && !badLink) saveForm.range = 'dates';
    const watch = (await db.get('watch')) || [];
    const inWatch = t && watch.some((w) => w.channel === t.channel);
    const busy = isBusy();

    let html = '';
    html += bannersHtml();
    html += legacyHtml();
    html += batchHtml();
    if (lastEstimate && estimateResolver) html += estimateHtml(lastEstimate);
    if (busy || progress.phase) html += progressHtml();

    html += `<div class="card"><h4>What to save</h4>`;
    if (t) {
      html += `<div><span class="target">${esc(label)}</span> <span class="muted">${esc(t.channel)}${t.kind === 'thread' ? ' / thread ' + esc(t.threadTs) : ''}</span></div>`;
      if (p && p.threadTs && !saveForm.link) {
        html += `<div class="row"><label><input type="radio" name="scope" value="conversation" ${saveForm.scope === 'conversation' ? 'checked' : ''}> Whole conversation</label>
          <label><input type="radio" name="scope" value="thread" ${saveForm.scope === 'thread' ? 'checked' : ''}> Just the open thread</label></div>`;
      }
      if (t.from === 'finder') html += `<div class="row muted">Chosen with Find. <button class="btn" data-act="unpick">Use the open conversation instead</button></div>`;
    } else if (badLink) {
      html += `<div class="banner err">${esc(BAD_LINK)}</div>`;
    } else {
      html += `<div class="muted">Open a channel, DM or thread in Slack, use <b>Find a conversation</b>, or paste a message link below.${p && !p.channel ? ' Slack\'s DMs list does not show which conversation is open: use Find.' : ''}</div>`;
    }
    html += `<div class="row" style="flex-wrap:nowrap"><input type="text" data-in="link" aria-label="Slack message or thread link" style="flex:1;min-width:0" placeholder="Or paste a Slack message or thread link" value="${esc(saveForm.link)}">
      <button class="btn" data-act="paste-link" title="Paste the link from the clipboard (Chrome may ask to allow clipboard access)">Paste</button>
      ${saveForm.link ? '<button class="btn" data-act="clear-link">Clear</button>' : ''}</div>`;
    html += `<div class="row"><button class="btn" data-act="find">${finder.open ? 'Close Find' : 'Find a conversation'}</button></div>`;
    if (finder.open) {
      html += `<div class="finder"><input type="text" data-in="find" aria-label="Find a conversation" placeholder="Type 2+ letters: a channel, a person or group DM members" value="${esc(finder.q)}" autocomplete="off">
        <div data-id="finder-results"></div></div>`;
    }
    if (t && t.kind === 'conversation') {
      html += `<button class="btn" data-act="watch-add" ${inWatch ? 'disabled' : ''}>${inWatch ? 'On watch list' : 'Add to watch list'}</button>`;
    }
    html += `</div>`;

    if (!t || t.kind === 'conversation') {
      html += `<div class="card"><h4>Date range</h4>
        <label><input type="radio" name="range" value="since_last" ${saveForm.range === 'since_last' ? 'checked' : ''} ${convState && convState.lastLatestTs ? '' : 'disabled'}>
          Since last save ${convState && convState.lastLatestTs ? `<span class="muted">(${fmtDateTime(tsDate(convState.lastLatestTs))})</span>` : '<span class="muted">(not saved yet)</span>'}</label>
        <label><input type="radio" name="range" value="dates" ${saveForm.range === 'dates' ? 'checked' : ''}> From
          <input type="date" data-in="from" aria-label="From date" value="${esc(saveForm.from)}"> to <input type="date" data-in="to" aria-label="To date" value="${esc(saveForm.to)}"></label>
        <div class="row muted">Quick: <button class="btn" data-preset="7">7 days</button><button class="btn" data-preset="30">30 days</button><button class="btn" data-preset="90">90 days</button><button class="btn" data-preset="365">1 year</button></div>
        <label><input type="radio" name="range" value="all" ${saveForm.range === 'all' ? 'checked' : ''}> Everything</label>
        ${holes.length ? `<div data-holes><b>Not saved yet:</b>${holes.map((g, i) => `<div class="row"><span>${esc(periodText(g))}</span><button class="btn sm" data-gap="${i}" ${busy ? 'disabled' : ''}>Save this</button></div>`).join('')}</div>` : ''}
      </div>`;
    }
    html += `<div class="card"><h4>Options</h4>
      ${!t || t.kind === 'conversation' ? `<label><input type="checkbox" data-in="threads" ${saveForm.threads ? 'checked' : ''}> Include thread replies</label>` : ''}
      <label>Attachments <select data-in="attachments">
        <option value="none" ${saveForm.attachments === 'none' ? 'selected' : ''}>Details only (no download)</option>
        <option value="images" ${saveForm.attachments === 'images' ? 'selected' : ''}>Download images</option>
        <option value="all" ${saveForm.attachments === 'all' ? 'selected' : ''}>Download all files</option></select></label>
      <div class="muted">Limits: ${settings.maxMessages} messages, ${settings.maxThreads} threads, ${settings.maxCallsRun} calls per run; ${settings.maxFileMB} MB per file. Change in Settings.</div>
    </div>
    <div class="row"><button class="btn primary" data-act="start" ${busy || !t ? 'disabled' : ''}>${t && t.kind === 'thread' ? 'Save thread' : 'Scan and estimate'}</button>
      ${busy ? '<button class="btn danger" data-act="cancel">Cancel</button>' : ''}</div>`;
    pane.innerHTML = html; drawnSave = saveState();
    bindTips(pane);
    bindLegacy(db, pane);

    $$('input[name=scope]', pane).forEach((r) => r.addEventListener('change', () => { saveForm.scope = r.value; render(true); }));
    $$('input[name=range]', pane).forEach((r) => r.addEventListener('change', () => { saveForm.range = r.value; }));
    const li = $('[data-in=link]', pane);
    li.addEventListener('change', () => { saveForm.link = li.value.trim(); if (saveForm.link) { saveForm.pick = null; if (!parseMessageLink(saveForm.link)) announce(BAD_LINK); } render(true); });
    const pl = $('[data-act=paste-link]', pane); if (pl) pl.addEventListener('click', async () => {
      try {
        const text = (await navigator.clipboard.readText()).trim();
        if (!parseMessageLink(text)) { flash('The clipboard does not hold a Slack link. In Slack, use Copy link on a message, then press Paste.', 'err'); return; }
        saveForm.link = text; saveForm.pick = null; render(true);
      } catch (e) { flash(`Could not read the clipboard (${e.message}). Click in the box and paste with the keyboard instead.`, 'err'); }
    });
    const cl = $('[data-act=clear-link]', pane); if (cl) cl.addEventListener('click', () => { saveForm.link = ''; saveForm.range = null; render(true); });
    const up = $('[data-act=unpick]', pane); if (up) up.addEventListener('click', () => { saveForm.pick = null; saveForm.range = null; render(true); });
    const fb = $('[data-act=find]', pane); if (fb) fb.addEventListener('click', async () => {
      finder.open = !finder.open; finder.focus = finder.open; render(true);
      if (finder.open) { await loadConversations(); paintFinder(); }
    });
    const fq = $('[data-in=find]', pane);
    paintFinder = () => {
      const box = root.querySelector('[data-id=finder-results]');
      if (!box) return;
      if (finder.loading) { box.innerHTML = '<div class="muted">Loading your conversations...</div>'; return; }
      if (finder.error) { box.innerHTML = `<div class="muted">Could not load conversations: ${esc(finder.error)}</div>`; return; }
      if (!finder.list) { box.innerHTML = ''; return; }
      const shown = finderMatches();
      const head = `<div class="muted">${nf(finder.list.length)} conversations you are in. <button class="btn sm" data-act="find-refresh">Reload</button></div>${finder.cut ? '<div class="muted">Slack sent the same part of the list twice, so it may be incomplete. Press Reload to try again.</div>' : ''}`;
      box.innerHTML = head + (finder.q.trim().length < 2 ? ''
        : shown.length ? shown.map((c) => `<button class="pick" data-pick="${esc(c.id)}"><b>${esc(c.label)}</b> <span class="muted">${esc(TYPE_WORD[c.type] || c.type)} ${esc(c.id)}</span></button>`).join('')
        : '<div class="muted">No match.</div>');
      $$('[data-pick]', box).forEach((b) => b.addEventListener('click', async () => {
        const c = finder.list.find((x) => x.id === b.dataset.pick);
        await Names.putConv(db, c.id, { label: c.label, name: c.name, type: c.type, looked_up_at: nowIso() });
        saveForm.pick = c.id; saveForm.link = ''; saveForm.range = null; finder.open = false; finder.q = '';
        render(true);
      }));
      const rf = $('[data-act=find-refresh]', box); if (rf) rf.addEventListener('click', async () => { await loadConversations(true); paintFinder(); });
      resolveShownDMs(shown);
    };
    if (fq) {
      fq.addEventListener('input', () => { finder.q = fq.value; paintFinder(); });
      paintFinder();
      if (finder.focus) { finder.focus = false; fq.focus(); fq.setSelectionRange(fq.value.length, fq.value.length); }
    }
    const fi = $('[data-in=from]', pane); if (fi) fi.addEventListener('change', () => { saveForm.from = fi.value; saveForm.range = 'dates'; render(true); });
    const ti = $('[data-in=to]', pane); if (ti) ti.addEventListener('change', () => { saveForm.to = ti.value; saveForm.range = 'dates'; render(true); });
    $$('[data-preset]', pane).forEach((b) => b.addEventListener('click', () => {
      const d = new Date(); d.setDate(d.getDate() - Number(b.dataset.preset) + 1);
      saveForm.from = fmtDate(d); saveForm.to = fmtDate(new Date()); saveForm.range = 'dates'; render(true);
    }));
    const th = $('[data-in=threads]', pane); if (th) th.addEventListener('change', () => { saveForm.threads = th.checked; });
    const at = $('[data-in=attachments]', pane); at.addEventListener('change', () => { saveForm.attachments = at.value; });
    $$('[data-gap]', pane).forEach((b) => b.addEventListener('click', () => startJob(gapJob(t.channel, saveForm.attachments, holes[Number(b.dataset.gap)], saveForm.threads), { confirmAlways: true })));
    const wa = $('[data-act=watch-add]', pane); if (wa) wa.addEventListener('click', () => addToWatch(db, t, label));
    const sb = $('[data-act=start]', pane); if (sb) sb.addEventListener('click', () => startFromForm());
    const cb = $('[data-act=cancel]', pane); if (cb) cb.addEventListener('click', () => cancelRun());
    bindEstimate(pane);
    bindBanners(pane);
    bindBatch(pane);
  };

  const bannersHtml = () => {
    let h = '';
    if (flashMsg) h += `<div class="banner ${flashMsg.kind === 'err' ? 'err' : flashMsg.kind === 'ok' ? 'ok' : ''}"><div>${esc(flashMsg.text)}</div><div class="row">${flashMsg.act ? `<button class="btn primary" data-act="flash-act">${esc(flashMsg.act.label)}</button>` : ''}<button class="btn" data-act="flash-x">OK</button></div></div>`;
    if (elsewhere && !running) h += `<div class="banner">${elsewhere === 'mine' ? 'A capture is running in another Slack tab. You can save here again when it is done.' : 'A capture is running for another account in another Slack tab. Wait for it to finish, or run here anyway (both share the same Slack limits).'}</div>`;
    const offers = !running && elsewhere !== 'mine';
    if (resumeOffer && offers) {
      const c = resumeOffer;
      h += `<div class="banner"><div><b>Unfinished capture:</b> ${esc(c.label || c.job.channel)}, stopped at "${esc(c.phase)}" with ${c.messages.length} messages${Object.keys(c.threads).length ? ` and ${Object.keys(c.threads).length} threads` : ''}.</div>
        <div class="row"><button class="btn primary" data-act="resume">Resume</button><button class="btn" data-act="save-collected">Save what was collected</button><button class="btn danger" data-act="discard">Discard</button></div></div>`;
    }
    if (afterCancel && offers) {
      h += `<div class="banner"><div><b>Cancelled.</b> ${afterCancel.messages.length} messages collected so far.</div>
        <div class="row"><button class="btn" data-act="save-collected">Save what was collected</button><button class="btn" data-act="keep">Keep to resume later</button><button class="btn danger" data-act="discard">Discard</button></div></div>`;
    }
    return h;
  };

  const bindBanners = (pane) => {
    const x = $('[data-act=flash-x]', pane); if (x) x.addEventListener('click', () => { flashMsg = null; render(); });
    const fa = $('[data-act=flash-act]', pane); if (fa) fa.addEventListener('click', () => { const a = flashMsg && flashMsg.act; flashMsg = null; render(); if (a) a.fn(); });
    const r = $('[data-act=resume]', pane); if (r) r.addEventListener('click', () => takeUp(async (db, st) => { await makeOurs(db, st); return execute(st, { resumed: true, db }); }));
    $$('[data-act=save-collected]', pane).forEach((b) => b.addEventListener('click', () => takeUp(async (db, st) => {
      await makeOurs(db, st);
      await saveCollected(db, st, 'cancelled', 'Saved after cancel or interruption');
    })));
    const k = $('[data-act=keep]', pane); if (k) k.addEventListener('click', async () => { resumeOffer = afterCancel; afterCancel = null; flash('Kept. Resume it from this panel any time.', 'ok'); });
    $$('[data-act=discard]', pane).forEach((b) => b.addEventListener('click', () => takeUp(async (db) => {
      if (!confirm('Discard the collected messages from this unfinished capture?')) return false;
      await db.del('checkpoint');
      return true;
    })));
  };
  // Goes on with the unfinished save that this tab offers. Another tab can have worked on it since, or on a new one: then
  // that is offered instead, or nothing. work gives false when nothing was done, and the offer stays, also when another
  // tab has the lock.
  const takeUp = async (work) => {
    const st = resumeOffer || afterCancel, offer = [resumeOffer, afterCancel], db = myStore();
    if (!st || running) return;
    resumeOffer = null; afterCancel = null; flashMsg = null; // a second click finds nothing to do
    const back = () => { if (db.owner === Owner.id) [resumeOffer, afterCancel] = offer; };
    try {
      const done = await alone(db, async () => {
        const now = await readUnfinished(db);
        if (upToDate(st, now)) return work(db, st);
        resumeOffer = now;
        flash(now ? 'Another Slack tab has worked on this since. Now you see what it left unfinished.' : 'Another Slack tab has finished or discarded this since, so there is nothing left to do here.');
      });
      if (done === false) back();
    } catch (e) { back(); flash(stopText(e), 'err'); }
    render();
  };
  // The stored copy is this tab's from here on. One that another tab worked on gets a new ID: that tab may have saved a
  // file under the old one, and merge.py reads each ID once.
  const makeOurs = async (db, st) => {
    if (st.tab !== TAB_ID) renewId(st);
    await putUnfinished(db, st);
  };

  // While a save runs, redraw its numbers only, not the whole Save tab: Cancel stays clickable and keeps the keyboard.
  // Anything else on the tab that has changed since it was drawn needs all of it.
  let drawnSave = [];
  const saveState = () => [running && running.st, estimateResolver, flashMsg, resumeOffer, afterCancel, batch, location.pathname];
  const paintProgress = () => {
    const el = currentTab === 'save' && agreed && !lost && $('[data-pane=save] [data-progress]');
    if (!el || !running || saveState().some((x, i) => x !== drawnSave[i])) return false;
    el.outerHTML = progressHtml();
    return true;
  };

  const progressHtml = () => {
    const pct = progress.total ? Math.min(100, (progress.done / progress.total) * 100) : 0;
    const st = running && running.st;
    const ctx = running && running.ctx;
    return `<div class="card" data-progress><h4>${running ? 'Running' : 'Last run'}</h4>
      <div class="row"><b>${esc(progress.phase)}</b><span class="muted">${progress.total ? `${progress.done} / ${progress.total} ${esc(progress.unit)}` : progress.done ? `${progress.done} ${esc(progress.unit)}` : ''}</span></div>
      <div class="bar ${running && !progress.total ? 'indet' : ''}"><i style="width:${pct}%"></i></div>
      ${st ? `<div class="stats">
        <div class="stat"><b>${st.messages.length}</b><span>messages</span></div>
        <div class="stat"><b>${Object.keys(st.threads).length}</b><span>threads</span></div>
        <div class="stat"><b>${(st.counts.api_calls_base || 0) + (ctx ? ctx.calls : 0)}</b><span>API calls</span></div>
        <div class="stat"><b>${(st.counts.waits_base || 0) + (ctx ? ctx.waits : 0)}</b><span>slow-downs</span></div></div>` : ''}
      <div class="log">${progress.log.slice(-40).map(esc).join('\n')}</div></div>`;
  };

  const histogramSvg = (days, w = 360, h = 70) => {
    if (!days.length) return '<div class="muted">No messages in range.</div>';
    // Fill gaps so the time axis is honest
    const start = new Date(`${days[0][0]}T12:00:00`);
    const end = new Date(`${days[days.length - 1][0]}T12:00:00`);
    const map = new Map(days);
    const all = [];
    for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) all.push([fmtDate(d), map.get(fmtDate(d)) || 0]);
    let series = all;
    let unit = 'day';
    if (all.length > 120) { // weekly buckets
      unit = 'week';
      series = [];
      for (let i = 0; i < all.length; i += 7) series.push([all[i][0], all.slice(i, i + 7).reduce((a, x) => a + x[1], 0)]);
    }
    const max = Math.max(...series.map((x) => x[1]), 1);
    const bw = w / series.length;
    const gap = bw > 4 ? 1 : 0;
    let bars = '';
    series.forEach(([d, n], i) => {
      const bh = n ? Math.max(2, (n / max) * (h - 16)) : 0;
      bars += `<rect x="${(i * bw).toFixed(2)}" y="${(h - 14 - bh).toFixed(2)}" width="${Math.max(1, bw - gap).toFixed(2)}" height="${bh.toFixed(2)}" rx="${bw > 6 ? 2 : 0}" fill="#257de0"></rect>`;
      bars += `<rect x="${(i * bw).toFixed(2)}" y="0" width="${bw.toFixed(2)}" height="${h - 14}" fill="transparent" data-tip="${esc(`${unit === 'week' ? 'Week of ' : ''}${d}: ${n} message${n === 1 ? '' : 's'}`)}"></rect>`;
    });
    return `<svg viewBox="0 0 ${w} ${h}" style="width:100%;height:auto;display:block;overflow:visible" role="img" aria-label="Messages per ${unit}">
      <line x1="0" y1="${h - 14}" x2="${w}" y2="${h - 14}" stroke="#ddd"></line>${bars}
      <text x="0" y="${h - 2}">${esc(series[0][0])}</text><text x="${w}" y="${h - 2}" text-anchor="end">${esc(series[series.length - 1][0])}</text></svg>
      <div class="muted">Messages per ${unit}, highest ${max}. Hover a bar for the count.</div>`;
  };

  const estimateHtml = (e) => {
    const over = e.calls - e.filesWanted > e.runLeft || e.calls > e.dayLeft; // attachments count for the day, not for the run
    return `<div class="card" style="border-color:#257de0"><h4>Estimate</h4>
      <div class="stats">
        <div class="stat"><b>${e.messages}</b><span>messages</span></div>
        <div class="stat"><b>${e.threads}</b><span>threads</span></div>
        <div class="stat"><b>${e.rechecks}</b><span>re-checks</span></div>
        <div class="stat"><b>${e.filesWanted}</b><span>files${e.filesWanted ? ' (' + fmtMB(e.filesBytes) + ')' : ''}</span></div>
      </div>
      ${histogramSvg(e.days)}
      <div>About <b>${e.calls}</b> more requests to Slack (${e.replyCountHint} replies in ${e.threads} threads, ${e.names} new names), roughly <b>${Math.max(1, Math.round(e.minutes))} min</b>.</div>
      ${e.reread ? `<div class="muted">Also read again: ${nf(e.reread)} message${e.reread === 1 ? '' : 's'} from the ${esc(settings.recheckDays)} days before the last save, to catch first replies, edits and deletions.</div>` : ''}
      ${e.filesSeen && !e.filesWanted ? `<div class="muted">${e.filesSeen} files found; details only will be saved.</div>` : ''}
      ${over ? `<div class="banner">This is more than what is left (${nf(e.runLeft)} API calls for this run, ${nf(e.dayLeft)} requests today). It will stop at the limit and save a partial file you can resume.</div>` : ''}
      <div class="row"><button class="btn primary" data-est="continue">Continue</button>
        ${e.threads + e.rechecks ? '<button class="btn" data-est="skip_threads">Save without threads</button>' : ''}
        <button class="btn danger" data-est="cancel">Cancel</button></div></div>`;
  };

  const bindEstimate = (pane) => {
    $$('[data-est]', pane).forEach((b) => b.addEventListener('click', () => {
      const r = estimateResolver; estimateResolver = null; lastEstimate = null;
      if (r) r(b.dataset.est);
      render();
    }));
  };

  const log = (text) => { progress.log.push(`${new Date().toLocaleTimeString()}  ${text}`); if (progress.log.length > 200) progress.log.shift(); };

  const startFromForm = async () => {
    const t = detectTarget();
    if (!t) return;
    if (t.kind === 'conversation' && saveForm.range === 'dates' && !saveForm.from && !saveForm.to) {
      flash('Pick a from or to date, a quick range, or Everything.', 'err');
      return;
    }
    const job = {
      kind: t.kind, channel: t.channel, threadTs: t.threadTs || null,
      range: t.kind === 'thread' ? 'thread' : saveForm.range, from: saveForm.from, to: saveForm.to,
      threads: saveForm.threads, attachments: saveForm.attachments,
    };
    await startJob(job, { confirmAlways: true });
  };

  const startJob = async (job, opts = {}) => {
    if (running) return false;
    if (batch && batch.live && opts.batch !== batch) { flash('A watch-list update is running. Wait for it to finish first.', 'info'); return false; }
    if (Session.changed() && !(await connect())) return false;
    const db = myStore(); // from here on this save is this person's
    return alone(db, async () => {
      if (!opts.batch && (await Lock.others()).length && !confirm('A capture is running for another account in another Slack tab. Run here anyway? Both share the same Slack limits.')) return false;
      const existing = await db.get('checkpoint');
      if (existing && !confirm('There is an unfinished capture. Starting a new one discards it. Continue?')) return false;
      resumeOffer = null; afterCancel = null; flashMsg = null;
      const range = await resolveRange(db, job);
      const st = newState(job, range);
      st.label = await Names.label(db, job.channel);
      if (existing) await db.del('checkpoint');
      return execute(st, { ...opts, db });
    });
  };

  const execute = async (st, opts) => {
    const { db } = opts;
    // After the tab moved on: the save is the person's it began with, so stay with them or stop
    if ((Session.changed() && !(await connect())) || Owner.id !== db.owner) {
      flash('This tab is signed in to another workspace or account now. Open the first one again to carry on.', 'err');
      return false;
    }
    const ctx = makeCtx(db);
    if (opts.resumed) {
      st.counts.api_calls_base = st.counts.api_calls || 0;
      st.counts.waits_base = st.counts.rate_limit_waits || 0;
    }
    running = { st, ctx }; lookAgain = true;
    if (elsewhere === 'mine') elsewhere = ''; // that tab has just finished, and what is unfinished from here on is this tab's
    progress = { phase: 'Starting', done: 0, total: null, unit: '', log: [] };
    log(`${opts.resumed ? 'Resuming' : 'Starting'}: ${st.label || st.job.channel} (${st.job.kind}, ${st.range.mode})`);
    let lastRender = 0;
    const item = opts.item || null; // this conversation's row in a watch-list update
    const tick = (msg) => {
      if (msg) log(msg);
      if (item) Object.assign(item, { phase: progress.phase, done: progress.done, total: progress.total, unit: progress.unit });
      if (Date.now() - lastRender > 400) { lastRender = Date.now(); if (!(item ? paintBatch() : paintProgress())) render(); refreshBudget(); }
    };
    // Save now, or in a one-file update keep it until the batch file is written (see saveBatch)
    const keep = async (built, status, reason) => {
      if (item) {
        item.fresh = (item.fresh || 0) + await countNew(db, st, built.capture); // an update can take more than one save, to fill gaps
        item.files = (item.files || 0) + built.counts.files_downloaded;
        item.ms = (item.ms || 0) + built.capture.capture.duration_ms;
        item.note = [item.note, reason, built.missing.trim().replace(/\.$/, '')].filter(Boolean).join('. ');
      }
      if (opts.batch && opts.batch.one) {
        const files = captureFiles(st, built);
        zipStore.delete(zipNameFor(st)); // the built zip now holds its blobs
        opts.batch.held.push({ db, st, built, status, reason, files, item });
      } else {
        await saveCaptureDownloads(db, st, built, status === 'complete' || !!st.partialReason);
        await recordSaved(db, st, built, status, reason);
      }
      if (item) item.state = status === 'partial' ? 'partial' : opts.batch.one ? 'held' : 'saved';
    };
    ctx.onTick = tick;
    const hooks = {
      phase: (p) => { progress.phase = p; progress.done = 0; progress.total = null; log(p); tick(); },
      progress: (d, t, u) => { progress.done = d; progress.total = t; progress.unit = u; tick(); },
      confirm: (est) => {
        const quiet = !opts.confirmAlways && est.minutes <= Number(settings.confirmMinutes) && est.calls <= Math.min(est.runLeft, est.dayLeft);
        if (quiet) return Promise.resolve('continue');
        lastEstimate = est;
        progress.phase = 'Waiting for your go-ahead';
        announce('The estimate is ready. The save waits for your go-ahead.');
        render(true);
        const from = currentTab;
        if (currentTab !== 'save') setTab('save');
        return new Promise((res) => { estimateResolver = res; }).then((v) => { if (item && from === 'watch' && currentTab === 'save') setTab(from); return v; });
      },
    };
    let outcome = 'complete';
    try {
      const fingerprint = await takeFingerprint(db, st.job.channel);
      await runCapture(st, ctx, hooks);
      const status = st.partialReason ? 'partial' : 'complete';
      outcome = status;
      const built = await buildCapture(st, ctx, status, st.partialReason || null);
      // Only in a watch-list update, and not when it fills gaps too: a save by hand always writes its file
      const same = !!item && !item.gaps.length && await nothingNew(db, st, built, fingerprint);
      if (same) { // the records stay as they are, so the next update starts from the same place
        await db.set(`conv:${st.job.channel}`, { ...await db.get(`conv:${st.job.channel}`), fingerprint, checkedAt: nowIso() });
        Object.assign(item, { state: 'same', note: 'No file was saved' });
      } else await keep(built, status, st.partialReason || null);
      await dropUnfinished(db);
      log(same ? 'Nothing new, so no file was saved' : `${item && opts.batch.one ? 'Collected' : 'Saved'} ${built.name}`);
      progress.phase = 'Done';
      if (!item) {
        const rest = await restAction(db, st).catch(() => null); // the save is done, with or without the button
        flash(`Saved ${built.counts.messages - built.counts.reread_messages} messages and ${built.counts.replies} replies to ${built.name} in ${EXT ? 'Downloads/chat-export' : 'Downloads'}.${st.partialReason ? ' Note: ' + st.partialReason + '.' : ''}${built.missing}`, st.partialReason || built.missing ? 'info' : 'ok', rest);
      }
    } catch (stop) {
      let e = stop;
      if (e.kind === 'limit') {
        outcome = 'partial';
        log(`Stopped: ${e.reason}`);
        progress.phase = 'Stopped at a limit';
        try {
          // The resumed run gets its own capture ID so each file stands alone; merge.py removes the overlap
          const cp = st.phase === 'lookup' ? null : await setAside(db, st);
          const built = await buildCapture(st, ctx, 'partial', e.reason);
          await keep(built, 'partial', e.reason);
          if (cp) { cp.resumedFrom = st.captureId; await putUnfinished(db, cp); }
          resumeOffer = cp;
          if (!item) flash(`${e.reason}. Saved a partial file (${built.name}).${built.missing} Resume later from this panel; merge.py removes the overlap.`, 'info');
        } catch (e2) { // the partial file was not saved, or not confirmed: keep the run, to resume or save again
          e = e2;
          renewId(st);
          await putUnfinished(db, st).catch(() => {});
        }
      }
      if (e.kind === 'cancel') {
        outcome = 'cancelled';
        if (item) Object.assign(item, { state: 'cancelled', note: 'Cancelled before it finished; nothing from it is in the file.' });
        log('Cancelled');
        progress.phase = 'Cancelled';
        afterCancel = st;
      } else if (e.kind !== 'limit') {
        outcome = 'failed';
        const msg = e.kind === 'api' ? friendlyApiError(e) : stopText(e);
        if (item) Object.assign(item, { state: 'failed', note: msg });
        log(`Error: ${msg}`);
        progress.phase = 'Failed';
        // Offer what this tab holds. The stored copy can be older, when the extension's storage is what failed.
        resumeOffer = st.messages.length || Object.keys(st.threads).length ? st : null;
        try {
          if (resumeOffer) await putUnfinished(db, st); else await dropUnfinished(db);
          const hist = (await db.get('history')) || [];
          hist.unshift({ id: st.captureId, at: nowIso(), status: 'failed', reason: msg, channel: st.job.channel, label: st.label, kind: st.job.kind, range: st.range, counts: { messages: st.messages.length }, duration_ms: Date.now() - new Date(st.startedAt).getTime(), file: null, errors: 1 });
          await db.set('history', hist.slice(0, 500));
        } catch (e2) { log(`The failed run could not be added to the history: ${scrub(e2.message)}`); }
        if (!item) flash(msg, 'err');
      }
    } finally {
      running = null;
      estimateResolver = null; lastEstimate = null;
      await refreshBudget().catch(() => {});
      render(true);
    }
    return outcome;
  };

  // For a save that the message limit stopped: a button that saves what it left, with the same choices. The message
  // stays while Slack moves on, so the button carries the conversation and the person with it.
  const restAction = async (db, st) => {
    if (!String(st.partialReason).startsWith('Messages per run limit')) return null;
    // Between what this save asked for and the oldest message it got. Other periods that are missing are not its own
    const from = askedFrom(st.range), upTo = st.messages[0].ts;
    const left = gapsOf(await savedOf(db, st.job.channel)).filter(([a, b]) => tsNum(b) > tsNum(from) && tsNum(a) < tsNum(upTo));
    if (!left.length) return null;
    const end = left[left.length - 1][1];
    const gap = [tsNum(left[0][0]) > tsNum(from) ? left[0][0] : from, tsNum(end) < tsNum(upTo) ? end : upTo];
    return { label: 'Get the rest', fn: async () => {
      if (Session.changed() && !(await connect())) return;
      if (db.owner !== Owner.id) { flash('This tab is signed in to another workspace or account now. Open the first one again to carry on.', 'err'); return; }
      await startJob(gapJob(st.job.channel, st.job.attachments, gap, st.job.threads !== false && !st.skipThreads), { confirmAlways: true });
    } };
  };

  const stopText = (e) => (/^the extension did not answer/.test(e.message)
    ? 'The extension stopped answering, so this stopped too. What was collected is still in this tab: press the extension\'s toolbar button, then try again.' : scrub(e.message));

  const friendlyApiError = (e) => {
    const map = {
      no_next_page: 'Slack said there is more, but not where it continues. Nothing was saved. Try again in a few minutes.',
      invalid_auth: 'Slack says the session is not valid. Reload Slack, sign in again, then Test connection.',
      not_authed: 'Slack did not accept the session. Reload Slack and Test connection.',
      channel_not_found: 'Slack cannot find that conversation, or you do not have access to it.',
      not_in_channel: 'You are not a member of that channel.',
      thread_not_found: 'That thread was not found.',
      enterprise_is_restricted: 'Your Slack organisation restricts this kind of access.',
      missing_scope: 'This session cannot call that Slack method.',
    };
    return map[e.code] || `Slack error on ${e.method}: ${e.code}`;
  };

  const cancelRun = () => {
    if (!running) return;
    running.ctx.cancelled = true;
    if (estimateResolver) { const r = estimateResolver; estimateResolver = null; lastEstimate = null; r('cancel'); }
    log('Cancelling after the current call...');
    render();
  };

  const saveCollected = async (db, st, status, reason) => {
    const ctx = makeCtx(db);
    running = { st, ctx }; lookAgain = true; // no other run may start and take the place of the unfinished one
    progress = { phase: 'Saving what was collected', done: 0, total: null, unit: '', log: [] };
    render(true);
    let said;
    try {
      await setAside(db, st);
      const built = await buildCapture(st, ctx, status, reason);
      await saveCaptureDownloads(db, st, built);
      await recordSaved(db, st, built, status, reason);
      await dropUnfinished(db);
      progress.phase = 'Done';
      said = [`Saved what was collected to ${built.name}.${built.missing}`, built.missing ? 'info' : 'ok'];
    } catch (e) {
      progress.phase = 'Failed';
      renewId(st); // it can still be resumed and grow
      await putUnfinished(db, st).catch(() => {}); // this tab still has it if the extension does not answer
      resumeOffer = st;
      said = [stopText(e), 'err'];
    } finally { running = null; }
    flash(...said);
  };

  // ---------------- Watch list ----------------
  const addToWatch = async (db, t, label) => {
    if (Session.changed()) { // the conversation is the new workspace's, and the list on the screen is not
      if (await connect()) flash('This tab is signed in to another workspace or account now. Press the button again to add it there.');
      return;
    }
    const watch = (await db.get('watch')) || [];
    if (watch.some((w) => w.channel === t.channel)) return;
    const convState = await db.get(`conv:${t.channel}`);
    watch.push({ channel: t.channel, label, attachments: saveForm.attachments, addedAt: nowIso(), lastSavedAt: convState ? convState.lastSavedAt : null, runs: 0 });
    await db.set('watch', watch);
    flash(`Added ${label} to the watch list.`, 'ok');
  };

  // A whole-conversation job that carries on from the newest saved message (or saves everything
  // when this browser has no starting point for it yet).
  const sinceLastJob = (channel, attachments, cs) => ({
    kind: 'conversation', channel, threadTs: null,
    // Asked for, and nothing of it saved: everything since the first moment that was asked for
    ...(startsOver(cs) ? { range: 'gap', gap: [cs.asked[0][0], null] } : { range: cs && cs.lastLatestTs ? 'since_last' : 'all' }),
    from: '', to: '', threads: true, attachments: attachments || 'none',
  });
  const startsOver = (cs) => !!cs && !cs.lastLatestTs && cs.asked.length > 0 && tsNum(cs.asked[0][0]) > 0;

  const gapJob = (channel, attachments, gap, threads = true) => ({
    kind: 'conversation', channel, threadTs: null, range: 'gap', gap, from: '', to: '', threads, attachments: attachments || 'none',
  });
  // The periods an update has to fill. What was asked for before, such as the rest of a save that reached the message
  // limit, is simply finished. What nobody ever asked for, the person says once. A gap can hold some of both.
  const gapsToFill = async (db, w, rec) => {
    const open = without(gapsOf(rec), rec.leftOut);
    const fresh = without(open, rec.asked);
    if (!fresh.length) return open.reverse();
    const yes = confirm(`${w.label}: these messages were never saved:\n\n${fresh.map((g) => `- ${periodText(g)}`).join('\n')}\n\nSave them with this update?\n(Cancel leaves them out. The watch list keeps a button to get them later.)`);
    rec[yes ? 'asked' : 'leftOut'] = joinPeriods([...rec[yes ? 'asked' : 'leftOut'], ...fresh]);
    await putSaved(db, w.channel, rec);
    return (yes ? open : without(open, fresh)).reverse();
  };
  // Get what was left out: the periods, the threads and the attachments
  const wantAll = async (db, channel) => {
    const rec = await savedOf(db, channel);
    const missing = (await db.get(`missing:${channel}`)) || {}, lacking = await db.get(`files-missing:${channel}`);
    for (const m of [...Object.values(missing), ...Object.values(lacking || {})]) m.want = true;
    await db.setMany([[`conv:${channel}`, settled({ ...rec, asked: joinPeriods([...rec.asked, ...gapsOf(rec)]), leftOut: [] })], [`missing:${channel}`, missing], ...(lacking ? [[`files-missing:${channel}`, lacking]] : [])]);
  };

  // ---------------- Does the archive agree? ----------------
  // The panel knows what it saved; the last merge knows what arrived. When the merge is newer than the last save and
  // lacks a period, the file was lost or never merged. The panel offers to go by the archive, which can only make it read more.
  //
  // An archive can hold captures of several people, with one item for each. Whose an item is:
  //   mine     it names this person and nobody else, or it was written before v1.5.4, when nothing said whose it was
  //   unsaid   its captures do not say who saved them, or it puts several people's together
  //   others   it names only other people
  // Slack shows people different messages, so what an unsaid item holds is never taken as saved here. A period in it is
  // not reported as lost either: it may well be this person's.
  const whose = (db, it) => {
    if (!Array.isArray(it.accounts)) return 'mine';
    const n = it.accounts.filter((a) => db.ids.includes(a)).length;
    return n && n === it.accounts.length ? 'mine' : n || !it.accounts.length ? 'unsaid' : 'others';
  };
  // The parts of these periods that the others lack. Unlike without(), also a period that is a single moment
  const lacking = (list, others) => [...without(list, others),
    ...joinPeriods(list).filter(([a, b]) => tsNum(b) - tsNum(a) <= 0.0000015 && !others.some(([x, y]) => tsNum(x) <= tsNum(a) && tsNum(b) <= tsNum(y)))].sort(byTime);
  const archiveSays = async (db, watch) => {
    const r = restoreOffer.value, out = [];
    if (!r || !r.exported_at) return out;
    const items = r.items.filter((it) => it && it.channel && whose(db, it) !== 'others');
    // An archive that names this person nowhere says nothing about what they saved
    const namesMe = items.some((it) => (it.accounts || []).some((a) => db.ids.includes(a)));
    for (const w of watch) {
      const here = items.filter((it) => it.channel === w.channel);
      if (here.length ? !here.every((it) => goodPeriods(it.saved)) : !namesMe) continue;
      const rec = await savedOf(db, w.channel);
      if (!rec.lastLatestTs || !(new Date(r.exported_at) > new Date(rec.lastSavedAt || 0))) continue; // saved since that merge
      const own = here.filter((it) => whose(db, it) === 'mine');
      const saved = joinPeriods(own.flatMap((it) => it.saved)), any = joinPeriods(here.flatMap((it) => it.saved)), asked = own.flatMap(askedIn);
      // A record without periods still claims everything up to its starting point, and here is an archive with nothing
      const lacks = rec.saved.length || any.length ? lacking(rec.saved, any) : [['0', rec.lastLatestTs]];
      if (rec.unsure && !lacks.length) { // the record claims nothing it would have to give up: simply learn from the archive
        if (!saved.length) continue;
        // ... also where the next update starts. The old starting point was only a guess, and the archive ends before it
        const all = joinPeriods([...rec.saved, ...saved]);
        await putSaved(db, w.channel, { ...rec, saved: all, asked: joinPeriods([...rec.asked, ...asked]), lastLatestTs: all[all.length - 1][1], unsure: false });
      } else if (lacks.length && rec.keepMine !== JSON.stringify(lacks)) out.push({ channel: w.channel, label: w.label, lacks, saved, asked });
    }
    return out;
  };
  // What somebody asked for, as far as the archive knows: its periods, and what is missing before the first
  const askedIn = (it) => {
    const from = String(it.from), first = it.saved.length ? it.saved[0][0] : from;
    return [...it.saved, ...(goodTime(from) && tsNum(from) <= tsNum(first) ? [[from, first]] : [])];
  };
  const archiveHtml = (list) => (!list.length ? '' : `<div class="card" data-archive><h4>Not in your archive</h4>
    <div>These were saved, but your last merge (${esc(fmtDateTime(new Date(restoreOffer.value.exported_at)))}) did not have them. The file may have been deleted, moved, or left out of the merge.</div>
    <ul>${list.map(({ label, channel, lacks }) => `<li><b>${esc(label || channel)}</b>: ${lacks.map((g) => esc(periodText(g))).join('; ')}</li>`).join('')}</ul>
    <div class="row"><button class="btn primary" data-act="arch-use">Save them again with the next update</button><button class="btn" data-act="arch-keep">They are fine</button></div></div>`);
  const bindArchive = (db, pane, list) => {
    const go = (use) => async () => {
      for (const { channel, lacks, saved, asked } of list) {
        const rec = await savedOf(db, channel);
        if (use) await db.set(`conv:${channel}`, { ...rec, saved, asked: joinPeriods([...rec.asked, ...rec.saved, ...lacks, ...asked]), leftOut: [], unsure: false, fingerprint: null, lastLatestTs: saved.length ? saved[saved.length - 1][1] : null });
        else await db.set(`conv:${channel}`, { ...rec, keepMine: JSON.stringify(lacks) });
      }
      flash(use ? 'The next update saves them again.' : 'Left as they are.', 'ok');
    };
    const u = $('[data-act=arch-use]', pane); if (u) u.addEventListener('click', go(true));
    const k = $('[data-act=arch-keep]', pane); if (k) k.addEventListener('click', go(false));
  };

  // ---------------- Watch-list updates: progress per conversation, one file ----------------
  // batch is the update running now, or the last one (on screen until dismissed). items has one row per
  // conversation, in order. held has the finished conversations whose files are not on disk yet: their
  // history and since-last-save points are written only once the one batch file holding them has finished
  // downloading, so a cancelled or failed save never moves a starting point past messages not saved.
  // item.state: waiting, running, held, saved, same, partial, failed, cancelled, skipped, notrun
  const BATCH_MAX_MB = 500; // save what is held and carry on in another file past this size
  let batch = null;
  let batchStop = false;
  const isBusy = () => !!running || !!(batch && batch.live);
  const notWhileSaving = () => { if (isBusy()) throw new Error('A capture is running. Wait for it to finish'); };
  const notWhileAnyTabSaves = async () => { notWhileSaving(); if ((await Lock.others()).length) throw new Error('A capture is running in another Slack tab. Wait for it to finish'); };
  const keepTabOpen = (e) => { e.preventDefault(); e.returnValue = ''; };

  // Messages and replies this capture has that were not saved before
  const countNew = async (db, st, capture) => {
    const from = sinceTs(st);
    const known = (await db.get(`threads:${st.job.channel}`)) || {};
    const fresh = new Set(capture.messages.filter((m) => tsNum(m.ts) > from).map((m) => m.ts));
    for (const [parent, list] of Object.entries(capture.threads)) list.forEach((r) => { if (tsNum(r.ts) > tsNum(known[parent])) fresh.add(r.ts); });
    return fresh.size;
  };

  // One zip with everything held: each capture file and attachments zip, as it would have been
  // saved on its own, plus batch.json saying what is inside. merge.py opens it.
  const batchFile = async (held) => {
    const id = uuid();
    const entries = [];
    for (const h of held) for (const [n, blob] of h.files) entries.push([n, await zipEntry(blob)]);
    entries.push(['batch.json', await zipEntry(new Blob([JSON.stringify({
      format: 'chat-export-batch', format_version: 1, id, saved_at: nowIso(), tool_version: TOOL_VERSION,
      captures: held.map((h) => ({ id: h.built.capture.capture.id, channel: h.st.job.channel, label: h.built.label, status: h.status, files: h.files.map(([n]) => n) })),
    }, null, 1)]))]);
    return [`chatexport-batch_${stamp()}_${id.slice(0, 8)}.zip`, buildZip(entries)];
  };
  const saveBatch = async () => {
    const b = batch;
    if (!b || !b.held.length || b.saving) return false;
    b.saving = true; b.error = ''; render(true);
    // What was collected may be written at any time, so this goes on also when another tab has the lock
    const { owner } = b.held[0].db, locked = await Lock.take(owner);
    try {
      const held = b.held.slice();
      const [name, zip] = await batchFile(held);
      const saved = await saveDownload(name, zip);
      for (const h of held) {
        await recordSaved(h.db, h.st, h.built, h.status, h.reason, saved);
        if (h.item && h.item.state === 'held') h.item.state = 'saved';
        b.held.splice(b.held.indexOf(h), 1);
      }
      b.files.push(saved);
      return true;
    } catch (e) {
      b.error = scrub(e.message);
      return false;
    } finally {
      b.saving = false;
      if (locked) Lock.release(owner);
      if (!b.live && !b.held.length) window.removeEventListener('beforeunload', keepTabOpen);
      if (!b.live) announceBatch(b);
      render(true);
    }
  };

  // Save what is new in these watched conversations, one after another
  const runWatch = async (db, list) => {
    if (isBusy()) { flash('A capture is running. Wait for it to finish first.', 'info'); return; }
    if (batch && batch.held.length) { flash('The last update is collected but not saved. Press Save the file again, or Discard, first.', 'err'); return; }
    await alone(db, () => updateThese(db, list));
  };
  const updateThese = async (db, list) => {
    const items = [];
    for (const w of list) {
      const cs = await savedOf(db, w.channel);
      const item = { channel: w.channel, label: w.label, attachments: w.attachments, cs, state: 'waiting', note: '', gaps: await gapsToFill(db, w, cs) };
      // Asked for all of them before starting, so an update never stops halfway to ask
      if (!(cs && cs.lastLatestTs) && !confirm(`${w.label} has not been saved in this browser yet. Save ${startsOver(cs) ? `everything since ${fmtDateTime(tsDate(cs.asked[0][0]))}` : 'its whole history'} now?${list.length > 1 ? ' (Cancel skips it.)' : ''}`)) {
        item.state = 'skipped'; item.note = 'Never saved; you chose to skip it.';
      }
      items.push(item);
    }
    if (!items.some((i) => i.state === 'waiting')) return;
    if (db.owner !== Owner.id) { flash('This tab is signed in to another workspace or account now, so nothing was updated.', 'err'); return; }
    batchStop = false;
    const b = batch = { live: true, one: settings.batchZip !== false, items, held: [], files: [], saving: false, error: '', startedAt: Date.now(), ms: 0 };
    window.addEventListener('beforeunload', keepTabOpen);
    flashMsg = null;
    render(true);
    try {
      for (const item of items) {
        if (item.state !== 'waiting') continue;
        if (batchStop) break;
        item.state = 'running';
        let out = 'complete';
        const jobs = [sinceLastJob(item.channel, item.attachments, item.cs), ...item.gaps.map((gap) => gapJob(item.channel, item.attachments, gap))];
        for (const job of jobs) {
          item.state = 'running';
          out = await startJob(job, { batch: b, item });
          if (out !== 'complete') break;
          // After every save, not only every conversation: one with gaps takes several, and together they may not fit a zip
          if (b.held.reduce((n, h) => n + h.files.reduce((m, [, f]) => m + f.size, 0), 0) > BATCH_MAX_MB * 1048576 && !(await saveBatch())) {
            // Saving the file again records what it holds. That is not all of this conversation if more of it was to come
            if (job !== jobs[jobs.length - 1]) Object.assign(item, { state: 'partial', note: [item.note, 'Stopped before all its missing periods were fetched. The next update gets them'].filter(Boolean).join('. ') });
            break;
          }
        }
        if (out === false) { item.state = 'notrun'; item.note = 'Could not start.'; break; }
        if (out !== 'complete' || b.error) break; // b.error: the file so far could not be saved
      }
      items.forEach((i) => { if (i.state === 'waiting') i.state = 'notrun'; });
      if (b.held.length && !b.error) await saveBatch();
    } catch (e) {
      b.error = scrub(e.message);
      items.forEach((i) => { if (i.state === 'waiting' || i.state === 'running') i.state = 'notrun'; });
    } finally {
      b.live = false; b.ms = Date.now() - b.startedAt;
      announceBatch(b);
      if (!b.held.length) window.removeEventListener('beforeunload', keepTabOpen);
      render(true);
    }
  };
  const updateAll = async (db) => { const watch = (await db.get('watch')) || []; if (watch.length) await runWatch(db, watch); };

  const BATCH_STATE = {
    waiting: ['&#9675;', 'waiting'], running: ['&#9679;', 'working'], held: ['&#10003;', 'collected'], saved: ['&#10003;', 'saved'], same: ['&#10003;', 'nothing new'],
    partial: ['&#9888;', 'partial'], failed: ['&#10005;', 'failed'], cancelled: ['&#10005;', 'cancelled'], skipped: ['&#8211;', 'skipped'], notrun: ['&#8211;', 'not reached'],
  };
  const plural = (n, one, many = `${one}s`) => `${nf(n)} ${n === 1 ? one : many}`;
  const isDone = (i) => /^(held|saved|same|partial|skipped)$/.test(i.state);
  const batchEnd = (b, done = b.items.filter(isDone).length) => (b.held.length ? 'Collected, not saved yet' : done === b.items.length ? `All ${b.items.length} done` : `Stopped after ${done} of ${b.items.length}`);
  const leftOutText = (b) => {
    const n = b.items.filter((i) => i.state === 'same').length, others = b.items.some((i) => i.state !== 'same');
    return n ? `Nothing new in ${plural(n, 'conversation')}. No file was saved${others ? ` for ${n === 1 ? 'it' : 'them'}` : ''}.` : '';
  };
  const announceBatch = (b) => announce([`Update: ${batchEnd(b)}.`, leftOutText(b), b.error].filter(Boolean).join(' '));
  const batchBody = () => {
    const b = batch;
    const frac = (i) => (i.state === 'running' ? (i.total ? Math.min(1, i.done / i.total) * 0.9 : 0.1) : isDone(i) ? 1 : 0);
    const done = b.items.filter((i) => frac(i) === 1).length;
    const pct = Math.round((b.items.reduce((n, i) => n + frac(i), 0) / b.items.length) * 100);
    const fresh = b.items.reduce((n, i) => n + (i.fresh || 0), 0);
    const word = b.saving ? (b.one ? 'Saving the file...' : 'Saving...') : b.live ? `${done} of ${b.items.length} done` : batchEnd(b, done);
    const rows = b.items.map((i) => {
      const [icon, text] = BATCH_STATE[i.state];
      let d = esc(i.note || '');
      if (i.state === 'running') d = `${esc(i.phase || 'Starting')}${i.total ? `, ${nf(i.done)} of ${nf(i.total)} ${esc(i.unit)}` : i.done ? `, ${nf(i.done)} ${esc(i.unit)}` : ''}`;
      else if (i.fresh !== undefined) d = `${i.fresh ? plural(i.fresh, 'new message') : 'No new messages'}${i.files ? `, ${plural(i.files, 'file')}` : ''}, ${esc(fmtDuration(i.ms))}${i.note ? `. ${esc(i.note)}` : ''}`;
      return `<li class="bitem ${i.state}" data-bitem="${esc(i.channel)}" data-state="${i.state}"><span class="bi" aria-hidden="true">${icon}</span><b title="${esc(i.label)}">${esc(i.label)}</b><span class="bs">${text}</span>
        ${d ? `<span class="bd">${d}</span>` : ''}${i.state === 'running' ? `<div class="bar ${i.total ? '' : 'indet'}"><i style="width:${i.total ? Math.min(100, (i.done / i.total) * 100) : 0}%"></i></div>` : ''}</li>`;
    }).join('');
    return `<div class="row"><b>${word}</b><span class="muted">${plural(fresh, 'new message')}${b.live ? '' : `, ${esc(fmtDuration(b.ms))}`}</span></div>
      <div class="bar" role="progressbar" aria-label="Update progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><i style="width:${pct}%"></i></div>
      <ul class="blist">${rows}</ul>
      ${!b.live && leftOutText(b) ? `<div class="muted">${leftOutText(b)}</div>` : ''}
      ${b.files.map((f) => `<div class="muted">Saved as one file: <code>${esc(f)}</code></div>`).join('')}
      ${b.error ? `<div class="banner err" data-batch-error>${esc(b.error)}${b.held.length ? ' What was collected is still here: save it again before closing or reloading this tab.' : ''}</div>` : ''}
      ${b.live && b.one ? '<div class="muted">Everything is saved as one file at the end. Keep this tab open until then; if it closes first, nothing is marked as saved and the next update collects it again.</div>' : ''}`;
  };
  const batchHtml = () => {
    if (!batch) return '';
    const b = batch;
    const actions = b.live
      ? `<button class="btn" data-act="b-stop" ${batchStop ? 'disabled' : ''}>${batchStop ? 'Stopping after this one' : 'Stop after this one'}</button><button class="btn danger" data-act="b-cancel">Cancel this one and stop</button>`
      : b.held.length ? `<button class="btn primary" data-act="b-again" ${b.saving ? 'disabled' : ''}>Save the file again</button><button class="btn danger" data-act="b-discard" ${b.saving ? 'disabled' : ''}>Discard</button>`
      : '<button class="btn" data-act="b-close">Dismiss</button>';
    return `<div class="card batch" data-batch><h4>${b.live ? 'Updating' : 'Last update'}</h4><div data-batch-body style="display:grid;gap:6px;min-width:0">${batchBody()}</div><div class="row">${actions}</div></div>`;
  };
  // While an update runs, redraw only its progress, not the whole Watch list tab (so its buttons stay clickable)
  const paintBatch = () => {
    if (currentTab !== 'watch' || !batch) return false;
    const el = $('[data-pane=watch] [data-batch-body]');
    if (!el) return false;
    const top = el.querySelector('.blist') ? el.querySelector('.blist').scrollTop : 0;
    el.innerHTML = batchBody();
    const l = el.querySelector('.blist'); l.scrollTop = top;
    const now = el.querySelector('.bitem.running');
    if (now && batch.shown !== now.dataset.bitem) { // keep a long list on the conversation it has reached
      batch.shown = now.dataset.bitem;
      const by = now.getBoundingClientRect().bottom - l.getBoundingClientRect().bottom; if (by > 0) l.scrollTop += by + 4;
    }
    return true;
  };
  const bindBatch = (pane) => {
    const on = (act, fn) => { const el = $(`[data-act=${act}]`, pane); if (el) el.addEventListener('click', fn); };
    on('b-stop', () => { batchStop = true; render(true); });
    on('b-cancel', () => { batchStop = true; cancelRun(); render(true); });
    on('b-again', () => saveBatch());
    on('b-discard', () => {
      if (!confirm('Discard what this update collected? Nothing was marked as saved, so the next update collects it again.')) return;
      batch = null; window.removeEventListener('beforeunload', keepTabOpen); render(true);
    });
    on('b-close', () => { batch = null; render(true); });
  };

  // What has been saved for each conversation, from the History tab's saved runs (whole-conversation runs only).
  const savedByConv = (hist) => {
    const out = new Map();
    for (const h of hist) {
      if (h.kind !== 'conversation' || !h.file || !(h.status === 'complete' || h.status === 'partial')) continue;
      const o = out.get(h.channel) || { channel: h.channel, label: h.label || h.channel, runs: 0, fromStart: false, oldest: null, last: null, files: false };
      o.runs++;
      if (!o.last || h.at > o.last) { o.last = h.at; o.label = h.label || o.label; }
      const r = h.range || {};
      if (r.mode === 'all' || (r.mode === 'dates' && !r.oldest)) o.fromStart = true;
      else if (r.oldest && (!o.oldest || tsNum(r.oldest) < tsNum(o.oldest))) o.oldest = r.oldest;
      if ((h.attachments && h.attachments.length) || (h.counts && h.counts.files_downloaded)) o.files = true;
      out.set(h.channel, o);
    }
    return out;
  };
  const savedText = (o) => !o ? 'not saved yet'
    : `${o.runs} save${o.runs === 1 ? '' : 's'}, ${o.fromStart ? 'from the start' : `from ${fmtDate(tsDate(o.oldest))}`}`;

  // Add a saved conversation to the watch list, keeping its starting point
  const addWatched = async (db, list, channel, label, o) => {
    if (list.some((x) => x.channel === channel)) return false;
    const cs = await db.get(`conv:${channel}`);
    list.push({ channel, label, attachments: o && o.files ? 'images' : 'none', addedAt: nowIso(), runs: o ? o.runs : 0, lastLatestTs: cs && cs.lastLatestTs, lastSavedAt: o ? o.last : null });
    return true;
  };

  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const shortWhen = (d) => {
    if (!d) return '';
    const now = new Date();
    const t = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const diff = Math.round((day(now) - day(d)) / 86400000);
    if (diff === 0) return `today ${t}`;
    if (diff === 1) return `yesterday ${t}`;
    if (d.getFullYear() === now.getFullYear()) return `${MONTHS[d.getMonth()]} ${d.getDate()} ${t}`;
    return fmtDate(d);
  };
  const TYPE_SHORT = { channel: 'Channel', private: 'Private channel', mpim: 'Group DM', im: 'DM' };
  const kindOf = async (db, channel, label) => {
    const c = await Names.conv(db, channel);
    if (c && c.type) return c.type;
    if (/^D/.test(channel) || /^DM with /.test(label || '')) return 'im';
    if (/^Group DM/.test(label || '')) return 'mpim';
    return 'channel';
  };
  const FILES_WORD = { none: 'Details', images: 'Images', all: 'All files' };

  // ---------------- Open a conversation in Slack ----------------
  // In this tab: change the address the way Slack's back and forward buttons do, without reloading
  // (a reload would remove the panel). If Slack does not switch, put the address back and offer a new tab.
  const slackPath = (channel) => {
    const p = parseClientPath();
    const info = Session.info();
    const team = (p && p.teamOrEnt) || (info && info.teamId);
    return team ? `/client/${team}/${channel}` : null;
  };
  const openNewTab = (channel) => {
    const path = slackPath(channel);
    if (!path) { flash('Could not tell which workspace this tab is on. Open any conversation in Slack first.', 'err'); return; }
    window.open(location.origin + path, '_blank', 'noopener');
  };
  const openHere = async (channel, label) => {
    const path = slackPath(channel);
    if (!path) { flash('Could not tell which workspace this tab is on. Open any conversation in Slack first.', 'err'); return; }
    if (location.pathname.split('/').includes(channel)) { flash(`${label} is already open in Slack.`, 'info'); return; }
    const before = document.title;
    history.pushState(null, '', path);
    window.dispatchEvent(new PopStateEvent('popstate', { state: null }));
    for (let i = 0; i < 12; i++) { await sleep(250); if (document.title !== before) return; }
    if (location.pathname === path) history.back(); // so the panel does not take the address for the open conversation
    flash(`Slack did not switch to ${label} in this tab.`, 'info', { label: 'Open in a new tab', fn: () => openNewTab(channel) });
  };
  const bindOpen = (pane) => {
    $$('[data-open]', pane).forEach((b) => b.addEventListener('click', () => openHere(b.dataset.open, b.dataset.label || b.dataset.open)));
    $$('[data-opentab]', pane).forEach((b) => b.addEventListener('click', () => openNewTab(b.dataset.opentab)));
  };

  // ---------------- Watch list tab ----------------
  // Adds watch-list items (from Import JSON or the restore file merge.py writes) and, where an item
  // says where its conversation left off, uses that only where this browser knows less.
  // A conversation can have several items, one for each person who saved it (see whose()). One that belongs only to
  // others is left out. One that does not say whose it is only puts the conversation on the list: with someone else's
  // starting point the messages before it would be skipped for good, and reading them again costs only requests.
  const importWatchItems = async (db, items, writtenAt) => {
    const list = (await db.get('watch')) || [], put = [];
    let added = 0, restored = 0, others = 0, unsaid = 0, odd = 0;
    const rows = (items || []).filter((it) => it && it.channel);
    for (const channel of new Set(rows.map((it) => it.channel))) {
      const here = rows.filter((it) => it.channel === channel && whose(db, it) !== 'others');
      if (!here.length) { others++; continue; }
      const own = here.filter((it) => whose(db, it) === 'mine'), first = own[0] || here[0];
      const was = await savedOf(db, channel);
      const known = (await db.get(`threads:${channel}`)) || {}, missing = (await db.get(`missing:${channel}`)) || {};
      if (!list.some((x) => x.channel === channel)) { list.push({ channel, label: first.label || channel, attachments: first.attachments || 'none', addedAt: nowIso(), lastSavedAt: first.lastSavedAt || null, runs: 0 }); added++; }
      if (!own.length && !was.lastLatestTs) unsaid++;
      let rec = was;
      for (const it of own) {
        if (it.saved != null ? !goodPeriods(it.saved) : it.lastLatestTs && !goodTime(it.lastLatestTs)) { odd++; continue; }
        const lastSavedAt = rec.lastSavedAt || (new Date(it.lastSavedAt) <= Date.now() ? it.lastSavedAt : null);
        if (it.saved != null) { // written since v1.5.4: which periods were saved. lastLatestTs beside them is for earlier versions, and can be another person's
          const asked = askedIn(it);
          if (asked.length) rec = settled({ ...rec, saved: joinPeriods([...rec.saved, ...it.saved]), asked: joinPeriods([...rec.asked, ...asked]), lastSavedAt, unsure: !!rec.unsure });
        } else if (it.lastLatestTs && tsNum(it.lastLatestTs) > tsNum(rec.lastLatestTs)) {
          const asked = goodTime(it.from) && tsNum(it.from) <= tsNum(it.lastLatestTs) ? [[it.from, it.lastLatestTs]] : [];
          rec = { ...rec, asked: joinPeriods([...rec.asked, ...asked]), lastLatestTs: it.lastLatestTs, lastSavedAt, unsure: true };
        }
        // A thread can be missing replies although some are known. Only a save made here after the file was written, with
        // newer replies than the file knows, says otherwise.
        const threads = it.threads && typeof it.threads === 'object' ? it.threads : {}, savedSince = new Date(was.lastSavedAt) > new Date(writtenAt);
        for (const [ts, why] of Object.entries(it.missing_threads && typeof it.missing_threads === 'object' ? it.missing_threads : {})) {
          if (goodTime(ts) && !missing[ts] && !(savedSince && tsNum(known[ts]) > tsNum(threads[ts]))) missing[ts] = { why: String(why), tries: 0 };
        }
        for (const [ts, last] of Object.entries(threads)) if (goodTime(ts) && goodTime(last) && tsNum(last) > tsNum(known[ts])) known[ts] = last;
      }
      if (rec !== was) put.push([`conv:${channel}`, rec]);
      if (rec.lastLatestTs && (tsNum(rec.lastLatestTs) > tsNum(was.lastLatestTs) || without(rec.saved, was.saved).length)) restored++;
      if (own.length) put.push([`threads:${channel}`, known], [`missing:${channel}`, missing]);
    }
    await db.setMany([...put, ['watch', list]]); // a starting point without the threads missing before it would skip them
    return { added, restored, others, unsaid, odd };
  };
  const importedText = ({ added, restored, others, unsaid, odd }) => `${added} conversation${added === 1 ? '' : 's'}${restored ? `; since last save restored for ${restored}` : ''}${others ? `. Left out ${others} from another workspace or account` : ''}${
    unsaid ? `. ${unsaid} without a starting point, because the file does not say who saved ${unsaid === 1 ? 'it' : 'them'}: the first update saves everything` : ''}${odd ? `. Left out the starting point of ${odd}: it has a date that cannot be right` : ''}`;

  const restoreOffer = { value: null, why: '', at: 0, busy: false };
  // Reads the list that the last merge left in the extension's folder, and gives it, or null
  const readRestore = async () => (!EXT ? null
    : Promise.race([Ext.restore(), new Promise((r) => setTimeout(() => r({ value: null, why: 'the extension did not answer within 10 seconds' }), 10000))])
      .catch((e) => ({ value: null, why: `the extension could not be asked (${e.message})` }))
      .then((r) => {
        restoreOffer.busy = false; restoreOffer.at = Date.now();
        const v = r && r.value;
        const before = JSON.stringify([restoreOffer.value && restoreOffer.value.exported_at, restoreOffer.why]);
        restoreOffer.value = v && Array.isArray(v.items) ? v : null;
        restoreOffer.why = restoreOffer.value ? '' : staleExtension() ? `the browser is still running version ${staleExtension()} of the extension (see the note at the top)` : ((r && r.why) || 'nothing to restore');
        if (restoreOffer.why) console.warn('Message Archive: no restore offer:', restoreOffer.why);
        if (currentTab === 'watch' && before !== JSON.stringify([restoreOffer.value && restoreOffer.value.exported_at, restoreOffer.why])) render();
        return restoreOffer.value;
      }));
  const checkRestore = () => {
    if (!EXT || restoreOffer.busy || Date.now() - restoreOffer.at < 5000) return;
    restoreOffer.busy = true;
    readRestore();
  };

  const openCards = new Set(); // kept outside the pane: it is redrawn often while a run is going
  let howOpen = false;
  const renderWatch = async (pane) => {
    const db = myStore();
    const watch = (await db.get('watch')) || [];
    const hist = (await db.get('history')) || [];
    const saved = savedByConv(hist);
    const unwatchedN = [...saved.values()].filter((o) => !watch.some((w) => w.channel === o.channel)).length;
    const lost = await archiveSays(db, watch);
    let cards = ''; let never = 0; let rechecks = 0; let groups = 0;
    for (const w of watch) {
      const cs = await savedOf(db, w.channel);
      const o = saved.get(w.channel);
      const holes = gapsOf(cs);
      const noReplies = Object.values((await db.get(`missing:${w.channel}`)) || {});
      const retried = noReplies.filter(tryAgain).length;
      const noFiles = Object.values((await db.get(`files-missing:${w.channel}`)) || {}).filter((m) => !notWanted(m.f, 'all')); // not one that is over a limit now
      const refetched = noFiles.filter((m) => fetchAgain(m, w.attachments)).length;
      const newest = cs && cs.lastLatestTs ? tsDate(cs.lastLatestTs) : null;
      if (!newest) never++;
      else if (Number(settings.recheckDays) > 0) {
        const known = (await db.get(`threads:${w.channel}`)) || {};
        const cutoff = recheckFrom(tsNum(cs.lastLatestTs));
        rechecks += Object.values(known).filter((last) => tsNum(last) >= cutoff).length;
      }
      const type = await kindOf(db, w.channel, w.label);
      if (type === 'mpim') groups++;
      const lastH = hist.find((h) => h.channel === w.channel);
      const open = openCards.has(w.channel);
      const ch = esc(w.channel);
      cards += `<div class="wcard${open ? ' open' : ''}">
        <button class="whead" data-wtoggle="${ch}" aria-expanded="${open}" title="${open ? 'Hide details' : 'Show details and actions'}">
          <span class="caret">&#9654;</span>
          <span class="wname"><b>${esc(w.label)}</b><span class="muted">${esc(TYPE_SHORT[type] || 'Conversation')} &middot; ${newest ? `newest ${esc(shortWhen(newest))}` : 'not saved yet'}${holes.length ? ' &middot; has gaps' : ''}</span></span>
          <span class="wtag" title="Files saved by updates">${esc(FILES_WORD[w.attachments] || 'Details')}</span>
        </button>
        <div class="wbody">
          <div class="kv">
            <div><i>Saved up to</i>${newest ? esc(fmtDateTime(newest)) : 'none yet'}</div>
            <div><i>Last run</i>${lastH ? `${esc(fmtDateTime(new Date(lastH.at)))} <span class="st st-${esc(lastH.status)}">${esc(lastH.status)}</span>` : 'none yet'}</div>
            <div><i>Saved so far</i>${esc(savedText(o))}</div>
            <div><i>Slack ID</i>${ch}</div>
          </div>
          ${cs.checkedAt ? `<div class="muted" data-checked="${ch}">Checked ${esc(shortWhen(new Date(cs.checkedAt)).replace(/ (?=\d\d:)/, ' at '))}: nothing new, so no file was saved.</div>` : ''}
          ${holes.length ? `<div data-gaps="${ch}"><b>Not saved:</b> ${holes.map((g) => `${esc(periodText(g))}${without([g], cs.leftOut).length ? '' : ' <span class="muted">(left out)</span>'}`).join('; ')}</div>` : ''}
          ${cs.unsure ? `<div class="muted" data-unsure="${ch}">What was saved before the last update is not known here: it was saved by an earlier version. Your next merge settles it.</div>` : ''}
          ${noReplies.length ? `<div data-noreplies="${ch}"><b>Without their replies:</b> ${nf(noReplies.length)} thread${noReplies.length === 1 ? '' : 's'}${retried ? ` (the next update tries ${nf(retried)} again)` : ''}</div>` : ''}
          ${noFiles.length ? `<div data-nofiles="${ch}"><b>Not downloaded:</b> ${nf(noFiles.length)} attachment${noFiles.length === 1 ? '' : 's'}${refetched ? ` (the next update tries ${nf(refetched)} again)` : ''}</div>` : ''}
          ${holes.length || noReplies.length > retried || noFiles.length > refetched ? `<div class="row"><button class="btn sm" data-wget="${ch}" ${isBusy() ? 'disabled' : ''}>Get them</button></div>` : ''}
          <label style="display:grid;gap:2px;justify-content:start"><span class="muted">Files to save with updates</span>
            <select data-watt="${ch}" aria-label="Attachments">
              <option value="none" ${w.attachments === 'none' ? 'selected' : ''}>Details only</option>
              <option value="images" ${w.attachments === 'images' ? 'selected' : ''}>Images</option>
              <option value="all" ${w.attachments === 'all' ? 'selected' : ''}>All files</option></select></label>
          <div class="row">
            <button class="btn sm primary" data-wsave="${ch}" ${isBusy() ? 'disabled' : ''}>${newest ? 'Save new messages' : startsOver(cs) ? `Save from ${fmtDate(tsDate(cs.asked[0][0]))}` : 'Save whole history'}</button>
            <button class="btn sm" data-open="${ch}" data-label="${esc(w.label)}" title="Show this conversation in Slack, in this tab">Open in Slack</button>
            <button class="btn sm" data-opentab="${ch}" title="Open in a new browser tab (the panel is not loaded there)" aria-label="Open in a new browser tab">New tab &#8599;</button>
            <span style="flex:1"></span>
            <button class="btn sm danger" data-wdel="${ch}">Remove</button>
          </div>
        </div></div>`;
    }
    const n = watch.length;
    const minCalls = 2 * (n - never) + groups + rechecks; // conversations.info + one page of history each, members for group DMs, one call per thread re-check
    const pace = Number(settings.delayMs) / 1000;
    const secs = (minCalls * Number(settings.delayMs)) / 1000;
    const dur = secs < 60 ? 'under a minute' : `roughly ${Math.round(secs / 60)} min`;
    const left = Math.max(0, Number(settings.maxCallsDay) - (await Budget.today()));
    // Empty list inside the extension: offer the copy of the restore file merge.py keeps in the extension
    // folder. Asked in the background (never holds up drawing the list); the tab redraws when it answers.
    if (!n || Date.now() - restoreOffer.at > 30000) checkRestore();
    const restore = !n ? restoreOffer.value : null;
    const rn = restore ? new Set(restore.items.filter((it) => it && it.channel && whose(db, it) !== 'others').map((it) => it.channel)).size : 0;
    const restoreCard = rn ? `<div class="card"><h4>Restore from your last merge</h4>
      <div class="muted">Your last merge${restore.exported_at ? ` (${esc(fmtDateTime(new Date(restore.exported_at)))})` : ''} lists ${rn} conversation${rn === 1 ? '' : 's'} and where each one left off. Restoring adds them to this list, so <b>Update all since last save</b> carries on from there instead of saving whole histories again.</div>
      <div class="row"><button class="btn primary" data-act="w-restore">Restore ${rn} conversation${rn === 1 ? '' : 's'}</button></div></div>` : '';
    const how = n ? `<div class="muted">Saves what is new in each of these ${n} conversation${n === 1 ? '' : 's'}, one after another${settings.batchZip !== false ? ', into one zip file' : '. Each one writes its own files'}. No file is saved for a conversation with nothing new, once your archive has its last save.</div>
      <details class="how" data-how ${howOpen ? 'open' : ''}><summary>What to expect</summary><ul>
        <li><b>Where each starts:</b> at its newest saved message, shown on each card.${Number(settings.recheckDays) > 0 ? ` The ${esc(settings.recheckDays)} days before it are read again, which catches first replies, edits and deletions on messages already saved.` : ' That message is fetched again as an overlap.'}</li>
        <li><b>Nothing new:</b> when all it reads is the same as at the last save, and your last merge had that save, no file is saved for that conversation. Its card says when it was checked. A new message or reply counts, and so does an edit, a deletion, a reaction or a new name. A save from the Save tab always writes its file.</li>
        <li><b>Threads:</b> ${Number(settings.recheckDays) > 0 ? `new replies are fetched for threads active in those ${esc(settings.recheckDays)} days or since (${nf(rechecks)} thread${rechecks === 1 ? '' : 's'} now). Replies, edits and deletions in anything older` : 'replies, edits and deletions on messages already saved'} are not picked up; save the whole conversation again for those, or raise the number of days in Settings.</li>
        ${never ? `<li><b>Not saved yet (${never}):</b> asks first, then saves the whole history, which takes longer.</li>` : ''}
        <li><b>Time and API calls:</b> at least about ${nf(minCalls)} calls, ${dur} at the current pace (${pace}s between calls)${never ? ', plus the whole-history saves' : ''}; busy conversations need more. ${nf(left)} calls are left today. It asks first only when one conversation would take over ${esc(settings.confirmMinutes)} min or hit a limit.</li>
        <li><b>Stopping:</b> it stops at the first conversation that ends partial, cancelled or failed; the rest wait for the next update, and what was already collected is still saved. <b>Stop after this one</b> ends it cleanly.</li>
        <li><b>While it runs:</b> keep this Slack tab open. Each conversation's progress shows here.</li>
        <li><b>Afterwards:</b> ${settings.batchZip !== false ? 'leave the zip as it is; merge.py opens it. If automatic merging watches the folder it lands in, there is nothing to do.' : 'move the new files next to the earlier ones (never replace or rename earlier files), then run merge.py.'}</li>
        <li><b>This browser only:</b> the starting points are kept in this browser profile. In another browser or on another computer, the first update saves everything from the start.</li>
      </ul></details>` : '';
    pane.innerHTML = `${bannersHtml()}${legacyHtml()}${batchHtml()}${restoreCard}${isBusy() ? '' : archiveHtml(lost)}<div class="card">
      <div class="listbar"><h4>Watch list (${n})</h4><span class="sp"></span>${n ? '<button class="linkbtn" data-act="w-expand">Expand all</button><span class="muted">&middot;</span><button class="linkbtn" data-act="w-collapse">Collapse all</button>' : ''}</div>
      ${n ? `<div class="wlist">${cards}</div>` : '<div class="muted">Empty. Open a conversation and use "Add to watch list" on the Save tab, or add saved ones from the Conversations tab.</div>'}
      <div class="row"><button class="btn primary" data-act="update-all" ${!n || isBusy() || (batch && batch.held.length) ? 'disabled' : ''}>Update all since last save</button></div>
      ${how}
      ${unwatchedN ? `<div class="muted">${unwatchedN} saved conversation${unwatchedN === 1 ? ' is' : 's are'} not on this list. <button class="linkbtn" data-act="to-unwatched">Show in Conversations</button></div>` : ''}</div>
      <div class="card"><h4>Back up the list</h4><div class="row"><button class="btn" data-act="w-export">Export JSON</button>
      <label class="btn">Import JSON<input type="file" accept="application/json" data-act="w-import" style="display:none"></label></div>
      ${!n && EXT && !rn ? `<div class="muted" data-restore-why>Restore from your last merge: ${restoreOffer.busy || !restoreOffer.at ? 'checking...' : `not offered, ${esc(restoreOffer.why || 'nothing to restore')}`}. Import JSON with <code>archive/restore-watchlist.json</code> does the same.</div>` : ''}</div>`;
    bindBanners(pane);
    bindLegacy(db, pane);
    bindArchive(db, pane, lost);
    bindBatch(pane);
    bindOpen(pane);
    $$('[data-wget]', pane).forEach((b) => b.addEventListener('click', async () => {
      const w = watch.find((x) => x.channel === b.dataset.wget); if (!w || isBusy()) return;
      await alone(db, async () => { await wantAll(db, w.channel); await runWatch(db, [w]); });
    }));
    $$('[data-wtoggle]', pane).forEach((b) => b.addEventListener('click', () => {
      const id = b.dataset.wtoggle; const card = b.closest('.wcard');
      if (openCards.has(id)) openCards.delete(id); else openCards.add(id);
      card.classList.toggle('open', openCards.has(id)); b.setAttribute('aria-expanded', String(openCards.has(id)));
    }));
    const ex = $('[data-act=w-expand]', pane); if (ex) ex.addEventListener('click', () => { watch.forEach((w) => openCards.add(w.channel)); render(true); });
    const co = $('[data-act=w-collapse]', pane); if (co) co.addEventListener('click', () => { openCards.clear(); render(true); });
    const hw = $('[data-how]', pane); if (hw) hw.addEventListener('toggle', () => { howOpen = hw.open; });
    const tu = $('[data-act=to-unwatched]', pane); if (tu) tu.addEventListener('click', () => { convFilter.type = 'unwatched'; setTab('convs'); });
    $$('[data-watt]', pane).forEach((s) => s.addEventListener('change', async () => {
      const list = (await db.get('watch')) || []; const w = list.find((x) => x.channel === s.dataset.watt); if (w) { w.attachments = s.value; await db.set('watch', list); }
      render(true);
    }));
    $$('[data-wsave]', pane).forEach((b) => b.addEventListener('click', () => {
      const w = watch.find((x) => x.channel === b.dataset.wsave); if (w) runWatch(db, [w]);
    }));
    $$('[data-wdel]', pane).forEach((b) => b.addEventListener('click', async () => {
      const list = (await db.get('watch')) || [];
      const idx = list.findIndex((x) => x.channel === b.dataset.wdel); if (idx < 0) return;
      const [item] = list.splice(idx, 1);
      await db.set('watch', list); openCards.delete(item.channel);
      flash(`Removed ${item.label} from the watch list.`, 'info', { label: 'Undo', fn: async () => {
        const l = (await db.get('watch')) || [];
        if (!l.some((x) => x.channel === item.channel)) l.splice(Math.min(idx, l.length), 0, item);
        await db.set('watch', l); render(true);
      } });
    }));
    const ua = $('[data-act=update-all]', pane); if (ua) ua.addEventListener('click', () => updateAll(db));
    $('[data-act=w-export]', pane).addEventListener('click', async () => {
      const list = (await db.get('watch')) || [];
      const wname = `chatexport-watchlist_${stamp()}.json`;
      await saveExport('Watch list', wname, { format: 'chat-export-watchlist', format_version: 1, exported_at: nowIso(), items: await Promise.all(list.map(async (w) => {
        const rec = await savedOf(db, w.channel);
        const from = [...rec.saved, ...rec.asked].sort(byTime).map((g) => g[0])[0];
        // lastLatestTs alone is what earlier versions read, so there it is the end of the unbroken part
        const whole = rec.unsure ? { lastLatestTs: rec.lastLatestTs || null }
          : { saved: rec.saved, lastLatestTs: rec.saved.length && tsNum(rec.saved[0][0]) <= tsNum(from) ? rec.saved[0][1] : null };
        const missing = Object.entries((await db.get(`missing:${w.channel}`)) || {}).map(([ts, m]) => [ts, m.why]);
        return { ...w, ...whole, from, lastSavedAt: rec.lastSavedAt || null, accounts: [db.owner], threads: (await db.get(`threads:${w.channel}`)) || {}, missing_threads: Object.fromEntries(missing) };
      })) });
    });
    const rb = $('[data-act=w-restore]', pane);
    if (rb) rb.addEventListener('click', async () => {
      rb.disabled = true;
      try {
        const a = restoreOffer.value ? null : await Ext.restore();
        const j = restoreOffer.value || (a && a.value);
        if (!j) throw new Error('the restore file is gone; run a merge, or use Import JSON');
        notWhileSaving();
        const r = await importWatchItems(db, j.items, j.exported_at);
        flash(`Restored ${importedText(r)}.`, 'ok');
      } catch (err) { flash(`Could not restore: ${err.message}`, 'err'); }
    });
    $('[data-act=w-import]', pane).addEventListener('change', async (e) => {
      const f = e.target.files[0]; if (!f) return;
      try {
        notWhileSaving();
        const j = JSON.parse(await f.text());
        notWhileSaving(); // one can have started while the file was read
        const r = await importWatchItems(db, Array.isArray(j) ? j : j.items, j.exported_at);
        flash(`Imported ${importedText(r)}.`, 'ok');
      } catch (err) { flash(`Could not read that file: ${err.message}`, 'err'); }
    });
  };

  // ---------------- Conversations tab ----------------
  // Every conversation with a run in History (saved, partial, cancelled or failed; thread saves count
  // under their conversation), plus anything on the watch list. Click a name to open it in Slack.
  const convFilter = { q: '', type: 'all' };
  const CAT = { channel: 'channels', private: 'channels', im: 'dms', mpim: 'groups' };
  const applyConvFilter = (pane) => {
    const q = convFilter.q.trim().toLowerCase();
    let shown = 0;
    $$('.crow', pane).forEach((r) => {
      const okType = convFilter.type === 'all' || (convFilter.type === 'unwatched' ? r.dataset.watched === '0' : r.dataset.cat === convFilter.type);
      const ok = okType && (!q || r.dataset.q.includes(q));
      r.classList.toggle('hidden', !ok); if (ok) shown++;
    });
    $$('.fchip', pane).forEach((c) => c.classList.toggle('on', c.dataset.f === convFilter.type));
    const none = $('[data-id=conv-none]', pane); if (none) none.classList.toggle('hidden', shown > 0);
  };
  const renderConvs = async (pane) => {
    const db = myStore();
    const hist = (await db.get('history')) || [];
    const watch = (await db.get('watch')) || [];
    const saved = savedByConv(hist);
    const by = new Map();
    for (const h of hist) {
      const o = by.get(h.channel) || { channel: h.channel, label: h.label || h.channel, runs: 0, threadRuns: 0, last: null, lastStatus: null };
      if (h.kind === 'thread') o.threadRuns++; else o.runs++;
      if (!o.last || h.at > o.last) { o.last = h.at; o.lastStatus = h.status; if (h.label) o.label = h.label; }
      by.set(h.channel, o);
    }
    for (const w of watch) if (!by.has(w.channel)) by.set(w.channel, { channel: w.channel, label: w.label, runs: 0, threadRuns: 0, last: null, lastStatus: null });
    const list = [...by.values()].sort((a, b) => (b.last || '').localeCompare(a.last || ''));
    const counts = { all: list.length, channels: 0, dms: 0, groups: 0, unwatched: 0 };
    let rows = '';
    for (const o of list) {
      const type = await kindOf(db, o.channel, o.label);
      const cat = CAT[type] || 'channels';
      const watched = watch.some((w) => w.channel === o.channel);
      counts[cat]++; if (!watched) counts.unwatched++;
      const cs = await db.get(`conv:${o.channel}`);
      const bits = [TYPE_SHORT[type] || 'Conversation'];
      if (o.runs) bits.push(`${o.runs} run${o.runs === 1 ? '' : 's'}`);
      if (o.threadRuns) bits.push(`${o.threadRuns} thread run${o.threadRuns === 1 ? '' : 's'}`);
      if (o.last) bits.push(`last ${shortWhen(new Date(o.last))}${o.lastStatus && o.lastStatus !== 'complete' ? ` (${o.lastStatus})` : ''}`);
      else bits.push('not saved yet');
      if (cs && cs.lastLatestTs) bits.push(`newest ${shortWhen(tsDate(cs.lastLatestTs))}`);
      const ch = esc(o.channel);
      rows += `<div class="crow" data-cat="${cat}" data-watched="${watched ? 1 : 0}" data-q="${esc(`${o.label} ${o.channel}`.toLowerCase())}">
        <button class="copen" data-open="${ch}" data-label="${esc(o.label)}" title="Open in Slack, in this tab"><b>${esc(o.label)}</b><span class="muted">${esc(bits.join(' · '))}</span></button>
        <button class="btn sm" data-opentab="${ch}" title="Open in a new browser tab (the panel is not loaded there)" aria-label="Open in a new browser tab">&#8599;</button>
        ${watched ? '<span class="wtag blue" title="On the watch list">Watched</span>' : `<button class="btn sm" data-cadd="${ch}" title="Add to the watch list">+ Watch</button>`}
      </div>`;
    }
    const addable = list.filter((o) => saved.has(o.channel) && !watch.some((w) => w.channel === o.channel));
    const chip = (f, label) => `<button class="fchip" data-f="${f}">${label} (${counts[f]})</button>`;
    pane.innerHTML = `${bannersHtml()}<div class="card"><h4>Conversations (${list.length})</h4>
      <div class="muted">Every conversation saved or scanned from this browser, newest run first. Click a name to open it in Slack in this tab; &#8599; opens a new tab, where the panel is not loaded.</div>
      <input type="text" data-in="convq" aria-label="Filter by name or ID" placeholder="Filter by name or ID" value="${esc(convFilter.q)}">
      <div class="fchips">${chip('all', 'All')}${chip('channels', 'Channels')}${chip('dms', 'DMs')}${chip('groups', 'Group DMs')}${chip('unwatched', 'Not watched')}</div>
      ${list.length ? `<div>${rows}</div><div class="muted hidden" data-id="conv-none">Nothing matches.</div>` : '<div class="muted">Nothing saved from this browser yet.</div>'}
      ${addable.length ? `<div class="row"><button class="btn" data-act="c-addall">Add the ${addable.length} saved conversation${addable.length === 1 ? '' : 's'} not on the watch list</button></div>` : ''}
    </div>`;
    bindBanners(pane);
    bindOpen(pane);
    applyConvFilter(pane);
    const qi = $('[data-in=convq]', pane);
    qi.addEventListener('input', () => { convFilter.q = qi.value; applyConvFilter(pane); });
    $$('.fchip', pane).forEach((c) => c.addEventListener('click', () => { convFilter.type = c.dataset.f; applyConvFilter(pane); }));
    $$('[data-cadd]', pane).forEach((b) => b.addEventListener('click', async () => {
      const o = by.get(b.dataset.cadd); const l = (await db.get('watch')) || [];
      if (await addWatched(db, l, o.channel, o.label, saved.get(o.channel))) { await db.set('watch', l); flash(`Added ${o.label} to the watch list.`, 'ok'); }
    }));
    const aa = $('[data-act=c-addall]', pane); if (aa) aa.addEventListener('click', async () => {
      const l = (await db.get('watch')) || []; let k = 0;
      for (const o of addable) if (await addWatched(db, l, o.channel, o.label, saved.get(o.channel))) k++;
      await db.set('watch', l);
      flash(`Added ${k} conversation${k === 1 ? '' : 's'} to the watch list.`, 'ok');
    });
  };

  // ---------------- History ----------------
  const usageSvg = (days, cap, w = 360, h = 80) => {
    const max = Math.max(cap * 1.2, ...days.map((d) => d.calls), 1);
    const bw = w / days.length;
    const capY = h - 14 - (cap / max) * (h - 18);
    let bars = '';
    days.forEach((d, i) => {
      const bh = d.calls ? Math.max(2, (d.calls / max) * (h - 18)) : 0;
      bars += `<rect x="${(i * bw + 1).toFixed(1)}" y="${(h - 14 - bh).toFixed(1)}" width="${(bw - 2).toFixed(1)}" height="${bh.toFixed(1)}" rx="2" fill="${d.calls >= cap ? '#dc3c3d' : '#257de0'}"></rect>
        <rect x="${(i * bw).toFixed(1)}" y="0" width="${bw.toFixed(1)}" height="${h - 14}" fill="transparent" data-tip="${esc(`${d.day}: ${d.calls} calls`)}"></rect>`;
    });
    return `<svg viewBox="0 0 ${w} ${h}" style="width:100%;height:auto;display:block;overflow:visible" role="img" aria-label="Requests to Slack per day">
      <line x1="0" y1="${h - 14}" x2="${w}" y2="${h - 14}" stroke="#ddd"></line>
      <line x1="0" y1="${capY.toFixed(1)}" x2="${w}" y2="${capY.toFixed(1)}" stroke="#999" stroke-dasharray="3 3"></line>
      <text x="${w}" y="${(capY - 3).toFixed(1)}" text-anchor="end">daily cap ${cap}</text>${bars}
      <text x="0" y="10">${esc(String(days[days.length - 1].calls))} today</text>
      <text x="0" y="${h - 2}">${esc(days[0].day)}</text><text x="${w}" y="${h - 2}" text-anchor="end">today</text></svg>`;
  };

  // Paths and copying for files the tool or the user saved. A web page cannot open files on the computer,
  // so the History tab offers paths and Terminal commands to copy instead of links.
  const IS_MAC = /Mac/i.test(navigator.platform || navigator.userAgent || '');
  const IS_WIN = /Win/i.test(navigator.platform || navigator.userAgent || '');
  const dlDir = () => String(settings.downloadsDir || '~/Downloads').replace(/[\\/]+$/, '') + (EXT ? '/chat-export' : '');
  // On Windows, a path that opens when it is pasted into the address bar of a folder window
  const dlPath = (name) => (IS_WIN ? `${dlDir()}/${name}`.replace(/^~(?=[\\/])/, '%USERPROFILE%').replace(/\//g, '\\') : `${dlDir()}/${name}`);
  const toolDir = () => String(settings.toolDir || '').trim().replace(/[\\/]+$/, '');
  const mergeCommand = () => {
    const t = toolDir();
    return `${IS_WIN ? 'py' : 'python3'} ${t ? shq(`${t}/merge.py`) : 'merge.py'} --inbox ${shq(dlDir())} --open`;
  };
  const shq = (p) => {
    if (IS_WIN) return /^[\w~\/\\.\-+@:]+$/.test(p) ? p : `"${p.replace(/"/g, '')}"`; // for both PowerShell and the older command prompt. merge.py reads ~ itself
    const q = (x) => `'${x.replace(/'/g, `'\\''`)}'`;
    if (/^[\w~\/.\-+@:]+$/.test(p)) return p;
    return p.startsWith('~/') ? `~/${q(p.slice(2))}` : q(p);
  };
  const copyText = async (text) => {
    try { await navigator.clipboard.writeText(text); return true; } catch (e) {
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      root.appendChild(ta); ta.select();
      let ok = false; try { ok = document.execCommand('copy'); } catch (e2) { ok = false; }
      ta.remove(); return ok;
    }
  };
  const recordExport = async (kind, file) => {
    const list = (await DB.get('exports')) || [];
    list.unshift({ at: nowIso(), kind, file });
    await DB.set('exports', list.slice(0, 50));
  };
  const nf = (n) => Number(n || 0).toLocaleString();

  const renderHistory = async (pane) => {
    const hist = (await myStore().get('history')) || [];
    const exportsList = (await DB.get('exports')) || [];
    const days = await Budget.lastDays(14);
    const icon = { complete: '&#10003;', partial: '&#9888;', cancelled: '&#10005;', failed: '&#10005;' };
    const shown = hist.slice(0, 100);
    const card = (h, i) => {
      const c = h.counts || {};
      const chips = [
        [(c.messages || 0) - (c.reread_messages || 0), 'messages'], [c.reread_messages, 'read again'], [c.replies, 'replies'], [c.thread_parents, 'threads'],
        [c.files_downloaded, 'attachments saved'], [h.files_failed, 'attachments not downloaded'], [h.files_given_up, 'not tried again'], [c.api_calls, 'API calls'], [c.rate_limit_waits, 'slow-downs'], [h.errors, 'errors'],
      ].filter(([n]) => n).map(([n, l]) => `<span class="chip"><b>${nf(n)}</b> ${l}</span>`).join('');
      const att = Array.isArray(h.attachments) ? h.attachments : null;
      const nAtt = att ? att.length : (c.files_downloaded || 0);
      const nFiles = (h.file ? 1 : 0) + nAtt;
      let files = '';
      if (nFiles) {
        const rows = [];
        const copy = (key) => (h.batch ? '' : `<button class="btn sm" data-copy="${i}:${key}">Copy path</button>`); // inside a batch file there is no path of its own
        if (h.batch) rows.push(`<div class="file"><span>${esc(h.batch)}</span><i class="tag">one file, holds:</i><button class="btn sm" data-copy="${i}:batch">Copy path</button></div>`);
        if (h.file) rows.push(`<div class="file"><span>${esc(h.file)}</span><i class="tag">capture</i>${copy('capture')}</div>`);
        if (att) {
          att.slice(0, 8).forEach((a, k) => rows.push(`<div class="file"><span>${esc(a)}</span>${/\.zip$/.test(a) ? `<i class="tag">${att.length === 1 ? `${nf(c.files_downloaded)} ` : ''}attachments</i>` : ''}${copy(`att:${k}`)}</div>`));
          if (att.length > 8) rows.push(`<div class="muted">and ${nf(att.length - 8)} more attachment files (Copy all paths includes them)</div>`);
        } else if (nAtt) {
          rows.push(`<div class="file"><span>chatexport-file_${esc(String(h.id || '').slice(0, 8))}_*</span><i class="tag">${nf(nAtt)} attachments</i></div>`);
        }
        files = `<details class="files"><summary>Files saved to your computer (${nf(nFiles)})</summary>${rows.join('')}
          <div class="row" style="margin-top:4px">
            <button class="btn sm" data-copy="${i}:all">Copy all paths</button>
            ${h.file && IS_MAC ? `<button class="btn sm" data-copy="${i}:reveal" title="Paste into Terminal to show the capture file in Finder">Copy Finder command</button>` : ''}
            <button class="btn sm" data-copy="merge" title="Paste into Terminal to merge downloaded captures into the archive">Copy merge command</button>
          </div></details>`;
      } else if (h.status === 'cancelled') {
        files = '<div class="muted">Nothing was saved.</div>';
      }
      return `<div class="run">
        <div class="run-top"><span class="st st-${esc(h.status)}">${icon[h.status] || ''} ${esc(h.status)}</span><b title="${esc(h.label || h.channel)}">${esc(h.label || h.channel)}</b><span class="when">${esc(fmtDateTime(new Date(h.at)))}</span></div>
        <div class="muted">${esc(h.kind === 'thread' ? 'Thread' : 'Conversation')} &middot; ${esc(rangeText(h.range))}${h.duration_ms != null ? ` &middot; took ${esc(fmtDuration(h.duration_ms))}` : ''}</div>
        ${chips ? `<div class="chips">${chips}</div>` : ''}
        ${h.reason ? `<div class="muted">${esc(h.reason)}</div>` : ''}
        ${files}</div>`;
    };
    const exportsHtml = exportsList.length ? `<div class="card"><h4>Your exports (${nf(exportsList.length)})</h4>
        ${exportsList.slice(0, 20).map((e, k) => `<div class="file"><span>${esc(e.file)}</span><i class="tag">${esc(e.kind)}, ${esc(fmtDateTime(new Date(e.at)))}</i><button class="btn sm" data-copy="x:${k}">Copy path</button></div>`).join('')}</div>` : '';
    pane.innerHTML = `${bannersHtml()}<div class="card"><h4>Requests to Slack, last 14 days</h4>${usageSvg(days, Number(settings.maxCallsDay))}</div>
      <div class="card"><h4>Runs${hist.length ? ` (${nf(hist.length)})` : ''}</h4>
        ${hist.length ? `<div class="runs">${shown.map(card).join('')}</div>` : '<div class="muted">No runs yet.</div>'}
        ${hist.length > shown.length ? `<div class="muted">Showing the newest ${shown.length}. Export history JSON has all ${nf(hist.length)}.</div>` : ''}
        <div class="row"><button class="btn" data-act="h-export" ${hist.length ? '' : 'disabled'}>Export history JSON</button></div>
        <div class="muted">Paths assume Chrome saves downloads to <b>${esc(dlDir())}</b> (change in Settings). The names are the ones the files have: one can end in a number such as (1), when the name was taken. A web page cannot open files on your computer, so these are Copy buttons; after merge.py, the archive viewer links each run's files.</div>
        <div class="muted">This list lives in this browser. The permanent record is inside each capture file; merge.py builds the full history.</div></div>
      ${exportsHtml}`;
    bindTips(pane);
    bindBanners(pane);
    $$('[data-copy]', pane).forEach((b) => b.addEventListener('click', async () => {
      const key = b.dataset.copy;
      let text = '';
      if (key === 'merge') text = mergeCommand();
      else if (key.startsWith('x:')) text = dlPath(exportsList[Number(key.slice(2))].file);
      else {
        const [i, what, k] = key.split(':');
        const h = shown[Number(i)];
        const att = Array.isArray(h.attachments) ? h.attachments : [];
        if (h.batch) text = what === 'reveal' ? `open -R ${shq(dlPath(h.batch))}` : dlPath(h.batch);
        else if (what === 'capture') text = dlPath(h.file);
        else if (what === 'att') text = dlPath(att[Number(k)]);
        else if (what === 'reveal') text = `open -R ${shq(dlPath(h.file))}`;
        else if (what === 'all') {
          const list = [];
          if (h.file) list.push(dlPath(h.file));
          att.forEach((a) => list.push(dlPath(a)));
          if (!att.length && (h.counts || {}).files_downloaded) list.push(dlPath(`chatexport-file_${String(h.id || '').slice(0, 8)}_*`));
          text = list.join('\n');
        }
      }
      const ok = await copyText(text);
      // Inside quotes, PowerShell still reads $ and `, and the older command prompt reads %. No one way of writing it suits both.
      if (key === 'merge' && IS_WIN && /[$`%]/.test(toolDir() + dlDir())) flash('Copied, but a folder in this command has $, ` or % in its name, and the Windows command line can change the path because of that. If it does not work, double-click "Merge chat exports.cmd" in the tool folder instead.');
      const old = b.textContent; b.textContent = ok ? 'Copied' : 'Copy failed';
      setTimeout(() => { b.textContent = old; }, 1300);
    }));
    $('[data-act=h-export]', pane).addEventListener('click', async () => {
      const hname = `chatexport-history_${stamp()}.json`;
      await saveExport('History', hname, { format: 'chat-export-history', exported_at: nowIso(), runs: hist });
    });
  };

  const rangeText = (r) => {
    if (!r) return '';
    if (r.mode === 'thread') return 'thread';
    if (r.mode === 'all') return 'everything';
    const a = r.since || r.oldest ? fmtDate(tsDate(r.since || r.oldest)) : 'start';
    const b = r.latest ? fmtDate(tsDate(r.latest)) : 'now';
    return r.mode === 'since_last' ? `since ${a}` : `${a} to ${b}`;
  };

  // ---------------- Settings ----------------
  const SETTING_FIELDS = [
    ['delayMs', 'Pause between calls (ms)', 'Average pause. Each pause varies by the amount below.'],
    ['jitter', 'Variation (0 to 0.9)', '0.4 means each pause is 60% to 140% of the average.'],
    ['maxMessages', 'Messages per run', ''],
    ['maxThreads', 'Threads per run', ''],
    ['maxCallsRun', 'API calls per run', ''],
    ['maxCallsDay', 'Requests to Slack per day', 'API calls, attachments and sign-in checks, in all tabs.'],
    ['maxFileMB', 'Max size per file (MB)', 'At most 1,000.'],
    ['maxRunMB', 'Max files per run (MB)', 'All the files of one save together. At most 1,000.'],
    ['recheckDays', 'Re-check the N days before the last save', 'Each update reads them again for new threads, replies, edits and deletions. 0 turns this off.'],
    ['confirmMinutes', 'Ask before runs longer than (min)', 'Watch-list updates only. Manual saves always show the estimate.'],
  ];

  // Everything stored, as it was at one moment. Records are read one by one, and a save can write in between: then a
  // starting point could be newer than the threads missing before it. So it is all read again until nothing changed
  // from one time to the next. Only the count of API calls may: it changes all the time.
  const everything = async () => {
    const read = async () => { const out = []; for (const k of (await RAW.keys()).sort()) out.push([k, await RAW.get(k)]); return out; };
    const mark = (items) => JSON.stringify(items.filter(([k]) => !/^calls:/.test(k)));
    let last = await read();
    for (let i = 0; i < 5; i++) {
      const next = await read();
      if (mark(next) === mark(last)) return next;
      last = next;
    }
    throw new Error('Something is being saved right now, and the export would hold only half of it. Wait for it to finish, then export again.');
  };
  // A record from a file as it may be stored, or undefined when a time in it cannot be right. Without its record a
  // conversation counts as not saved, and is read from the start.
  const soundRecord = (k, v) => {
    const maybe = (t) => t == null || goodTime(t);
    if (/^conv:/.test(k)) { // without the fingerprint: files can have been saved since. So the next update writes one
      const { fingerprint, checkedAt, ...rec } = v || {};
      return v && maybe(v.lastLatestTs) && ['saved', 'asked', 'leftOut'].every((x) => v[x] == null || goodPeriods(v[x])) ? rec : undefined;
    }
    if (k === 'settings') return v && capSizes({ ...v });
    if (/^threads:/.test(k)) return v && Object.fromEntries(Object.entries(v).filter(([ts]) => goodTime(ts)).map(([ts, last]) => [ts, goodTime(last) ? last : ts])); // no reply is known then
    // Only what a capture may list: one odd ID or name would keep the merge from using the whole file
    if (/^files-missing:/.test(k)) return v && Object.fromEntries(Object.entries(v).filter(([id, m]) => /^[A-Z0-9]{2,40}$/.test(id) && m && goodTime(m.ts) && m.f && m.f.id === id
      && ['name', 'title', 'mimetype', 'user', 'permalink', 'url_private_download'].every((x) => m.f[x] == null || typeof m.f[x] === 'string') && Number(m.f.size || 0) === (m.f.size || 0)));
    if (k === 'history') return Array.isArray(v) ? v.filter((h) => h && new Date(h.at) <= Date.now() + 3600000 && maybe((h.range || {}).since) && maybe((h.range || {}).oldest)) : undefined;
    if (k === 'checkpoint') return v && v.job && v.range && maybe(v.range.since) && maybe(v.range.oldest) && Array.isArray(v.messages) && v.messages.every((m) => goodTime(m.ts)) ? v : undefined;
    return v;
  };

  const renderSettings = async (pane) => {
    const info = Session.info();
    pane.innerHTML = `${bannersHtml()}<div class="card"><h4>Pacing and limits</h4><div class="grid2">
      ${SETTING_FIELDS.map(([k, l, h]) => `<label title="${esc(h)}">${esc(l)} <input type="number" step="any" data-set="${k}" value="${esc(settings[k])}"></label>`).join('')}
      </div><div class="row"><button class="btn primary" data-act="s-save">Save settings</button><button class="btn" data-act="s-reset">Restore defaults</button></div></div>
      <div class="card"><h4>Connection</h4>
        <div class="muted">Workspace: ${info ? esc(`${info.name || ''} ${info.teamId}`) : 'not connected'}${info ? `<br>API address in use: ${esc(info.apiBase)}` : ''}</div>
        <label>API address override (Slack addresses only) <input type="text" data-set-text="apiBase" placeholder="blank = automatic" value="${esc(settings.apiBase)}"></label>
        <label>Browser downloads folder (for copied paths${EXT ? '; the extension saves into its chat-export subfolder' : ''}) <input type="text" data-set-text="downloadsDir" placeholder="~/Downloads" value="${esc(settings.downloadsDir || '~/Downloads')}"></label>
        <label>Tool folder, where merge.py is (for the copied merge command) <input type="text" data-set-text="toolDir" placeholder="blank = run it from the tool folder" value="${esc(settings.toolDir || '')}"></label>
        <label><input type="checkbox" data-set-check="sendCookies" ${settings.sendCookies ? 'checked' : ''}> Send Slack cookies with API calls (leave on)</label>
        <label><input type="checkbox" data-set-check="zipAttachments" ${settings.zipAttachments !== false ? 'checked' : ''}> Save downloaded attachments as one zip per capture (off: one download per file)</label>
        <label><input type="checkbox" data-set-check="batchZip" ${settings.batchZip !== false ? 'checked' : ''}> Save watch-list updates as one zip for all conversations (off: separate files for each)</label>
        <div class="muted">The session token stays in this page's memory. It is never saved.</div></div>
      <div class="card"><h4>Local data</h4><div class="muted">Settings, history, watch list, names cache and any unfinished capture are kept in this browser, apart for each workspace and account.</div>
        <div class="row"><button class="btn" data-act="s-backup">Export everything</button><label class="btn">Import everything<input type="file" accept="application/json" data-act="s-restore" style="display:none"></label></div>
        <div class="muted">For moving to another browser, or before trying something. The file covers every workspace. It is not encrypted, and holds message text if a capture is unfinished.</div>
        <div class="row"><button class="btn danger" data-act="s-wipe">Forget all local data</button></div></div>
      <div class="card"><h4>Panel</h4>
        <label style="display:grid;gap:2px;justify-content:start"><span class="muted">Position</span>
          <select data-act="s-pos">
            <option value="float" ${settings.panelMode !== 'dock' ? 'selected' : ''}>Floating (drag the title bar to move)</option>
            <option value="room" ${settings.panelMode === 'dock' && settings.dockPush !== false ? 'selected' : ''}>Docked on the right, Slack made narrower</option>
            <option value="over" ${settings.panelMode === 'dock' && settings.dockPush === false ? 'selected' : ''}>Docked on the right, on top of Slack</option>
          </select></label>
        <div class="muted">The &#8677; button in the title bar switches between floating and docked. Docked, drag the panel's left edge to change its width (now ${dockWidth()}px). If Slack looks wrong with "made narrower", choose "on top of Slack".</div>
        <div class="muted">Unload removes the panel from this tab and stops it completely. Saved data stays. Click the toolbar button to load it again.</div>
        <div class="row"><button class="btn" data-act="s-unload">Unload panel</button></div></div>`;
    bindBanners(pane);
    $('[data-act=s-save]', pane).addEventListener('click', async () => {
      $$('[data-set]', pane).forEach((i) => { const v = Number(i.value); if (!Number.isNaN(v) && v >= 0) settings[i.dataset.set] = v; });
      settings.jitter = Math.min(0.9, Math.max(0, settings.jitter));
      settings.delayMs = Math.max(200, settings.delayMs);
      const tooBig = Math.max(settings.maxFileMB, settings.maxRunMB) > MAX_SIZE_MB;
      capSizes(settings);
      const override = $('[data-set-text=apiBase]', pane).value.trim();
      const refused = !!override && !isSlackAddress(override);
      if (!refused) settings.apiBase = override;
      else if (!isSlackAddress(settings.apiBase)) settings.apiBase = '';
      settings.downloadsDir = $('[data-set-text=downloadsDir]', pane).value.trim() || '~/Downloads';
      settings.toolDir = $('[data-set-text=toolDir]', pane).value.trim();
      settings.sendCookies = $('[data-set-check=sendCookies]', pane).checked;
      settings.zipAttachments = $('[data-set-check=zipAttachments]', pane).checked;
      settings.batchZip = $('[data-set-check=batchZip]', pane).checked;
      taken(pane); // before the wait: what is typed from here on is new
      await saveSettings();
      await refreshBudget();
      if (refused) flash('Settings saved, except the API address override: that is not a Slack address, and your session token is only sent to Slack.', 'warn');
      else flash(tooBig ? 'Settings saved. One save and one file can be 1,000 MB at most, so that is what was set.' : 'Settings saved.', 'ok');
    });
    $('[data-act=s-reset]', pane).addEventListener('click', async () => {
      taken(pane);
      const keep = { panelMode: settings.panelMode, dockPush: settings.dockPush, dockWidth: settings.dockWidth, downloadsDir: settings.downloadsDir, toolDir: settings.toolDir };
      settings = { ...DEFAULTS, ...keep }; await saveSettings(); flash('Defaults restored (the panel position and folders are kept).', 'ok');
    });
    $('[data-act=s-unload]', pane).addEventListener('click', () => { window.__chatExport && window.__chatExport.stop(); });
    $('[data-act=s-pos]', pane).addEventListener('change', async (e) => {
      const v = e.target.value;
      if (v !== 'float') settings.dockPush = v === 'room';
      await setPanelMode(v === 'float' ? 'float' : 'dock');
    });
    $('[data-act=s-wipe]', pane).addEventListener('click', forgetAll);
    $('[data-act=s-backup]', pane).addEventListener('click', async () => {
      try {
        const items = (await everything()).filter(([k]) => k !== 'agreed');
        const name = await saveDownload(`chatexport-everything_${stamp()}.json`, new Blob([JSON.stringify({ format: 'chat-export-everything', format_version: 1, exported_at: nowIso(), tool_version: TOOL_VERSION, items }, null, 1)], { type: 'application/json' }));
        await recordExport('Everything', name);
        flash(`Saved ${items.length} records to ${name}.`, 'ok');
      } catch (e) { flash(scrub(e.message), 'err'); }
    });
    $('[data-act=s-restore]', pane).addEventListener('change', async (e) => {
      const f = e.target.files[0]; if (!f) return;
      try {
        await notWhileAnyTabSaves();
        const j = JSON.parse(await f.text());
        const all = j && j.format === 'chat-export-everything' && j.format_version === 1 && Array.isArray(j.items) ? j.items : null;
        if (!all || !all.every((x) => Array.isArray(x) && x.length === 2 && typeof x[0] === 'string' && (SHARED.test(x[0]) || OWNED.test(x[0].replace(/^o:[A-Z0-9]+\/[A-Z0-9]+:/, ''))))) throw new Error('it was not made by Export everything');
        const items = all.map(([k, v]) => [k, soundRecord(k.replace(/^o:[^:]+:/, ''), v)]).filter(([, v]) => v !== undefined), odd = all.length - items.length;
        if (!confirm(`Put back ${items.length} records from ${fmtDateTime(new Date(j.exported_at))}? They replace what this browser has under the same names. Export everything first if you may want it back.`)) return;
        await notWhileAnyTabSaves(); // one can have started while the file was read
        await RAW.setMany(items.filter(([k]) => k !== 'agreed')); // each browser asks for itself
        await loadSettings(); applyLayout(); await refreshBudget();
        if (Owner.sure) await ownerChanged();
        flash(`Put back ${items.length} records.${odd ? ` Left out ${odd} with a date that cannot be right.` : ''}`, odd ? 'info' : 'ok');
      } catch (err) { flash(`Could not import that file: ${scrub(err.message)}.`, 'err'); }
    });
  };

  // ---------------- Forget all local data ----------------
  // Today's count of requests stays: the daily limit protects the account, not the data.
  let forgetting = false; // this tab is doing it, and says itself when it is done
  const forgetAll = async () => {
    try {
      await notWhileAnyTabSaves();
      if (batch && batch.held.length) throw new Error('The last update is collected but not saved. On the Watch list tab, save the file or discard it first');
      if (!confirm('Forget everything this tool keeps in this browser, for every workspace and account? That is the settings, history, watch list, starting points for updates, names of people and conversations, any unfinished capture and your answer to the first question.\n\nFiles you have saved stay, and so does today\'s count of requests to Slack. If another Slack tab has a save that is not finished, finish or close it first: it can write some of this back.')) return;
      await notWhileAnyTabSaves(); // one can have started while the question was open
      forgetting = true;
      forgotten++; // already now: nothing that began before may write while the storage is being emptied
      const day = Budget.key(), used = await DB.get(day);
      // First the copy that an early version left in the page's own storage, or it would be moved back
      let left = '';
      if (EXT) await PAGE_DB.wipe().catch((e) => { left = ` An old copy in the page's own storage could not be cleared (${scrub((e && e.message) || String(e))}).`; });
      await RAW.wipe();
      if (used) await DB.set(day, used).catch(() => {});
      forget(`Your local data was forgotten. Files you have saved stay.${left}`);
    } catch (e) { flash(`Could not forget: ${scrub(e.message)}.`, 'err'); }
    finally { forgetting = false; }
  };
  // Drops all this panel holds of what was forgotten, and asks the first question again
  const forget = (note) => {
    forgotten++;
    agreed = false;
    settings = { ...DEFAULTS };
    Object.assign(Owner, { id: null, sure: false, ids: [] });
    Session.drop();
    me = null; legacy = null; resumeOffer = null; afterCancel = null; elsewhere = null; batch = null; flashMsg = null; lastEstimate = null;
    progress = { phase: '', done: 0, total: null, unit: '', log: [] };
    Object.assign(saveForm, { ...SAVE_FORM });
    Object.assign(finder, { open: false, q: '', list: null, loading: false, error: '', at: null, asked: new Set(), naming: null, cut: false });
    Object.assign(restoreOffer, { value: null, why: '', at: 0 });
    Object.assign(convFilter, { q: '', type: 'all' });
    lookedUp.clear(); openCards.clear(); zipStore.clear();
    $$('[data-pane]').forEach((p) => { p.innerHTML = ''; });
    $('[data-id=who]').textContent = 'Not connected';
    panel.classList.add('asking');
    setTab('save');
    applyLayout();
    askFirst(note).then(start);
    announce(note);
  };
  // Forgotten in another tab: this one asks again too, so that it writes nothing back. Not while it still holds
  // something it has not saved.
  const forgottenElsewhere = (changes, area) => {
    const gone = changes['kv:agreed'];
    if (area !== 'local' || !gone || gone.newValue !== undefined || forgetting || !agreed || lost) return;
    if (!isBusy() && !(batch && batch.held.length)) forget('The local data was forgotten in another tab. Files you have saved stay.');
  };
  if (EXT) chrome.storage.onChanged.addListener(forgottenElsewhere);

  // ---------------- Losing the extension ----------------
  // When the extension is loaded again, updated or removed, this panel stays in the tab without it: it can store nothing
  // and learn of no download. It stops, says so, and offers what only this tab may hold as an ordinary file. That file is
  // never counted as saved, because nobody can tell this panel how the download ended. The next press of the toolbar
  // button opens a new panel, which offers what was stored of an unfinished save.
  let lost = null; // then { pane, name }: the note on the screen, and the file the browser was last asked to save
  const heldHere = () => {
    const st = (running && running.st) || resumeOffer || afterCancel;
    return { st: st && (st.messages.length || Object.keys(st.threads).length) ? st : null, captures: batch ? batch.held : [] };
  };
  const holdsNothing = () => { const h = heldHere(); return !h.st && !h.captures.length; };
  const loseExtension = () => {
    lost = { pane: document.createElement('div'), name: '' };
    clearInterval(pathTimer);
    setRoom(0);
    lost.pane.className = 'body'; lost.pane.dataset.lost = '';
    [...$$('.body'), $('[data-act=dock]')].forEach((b) => b.remove());
    panel.classList.remove('min', 'docked'); panel.classList.add('asking'); panel.style.width = ''; panel.appendChild(lost.pane);
    batchStop = true;
    if (running) cancelRun();
    Ext.gone();
    renderLost();
  };
  const renderLost = () => {
    const { st, captures } = heldHere();
    const what = [...captures.map((h) => `${h.built.label}: ${plural(h.built.counts.messages, 'message')}`),
      ...(st ? [`${st.label || st.job.channel}: ${plural(st.messages.length, 'message')} and ${plural(Object.keys(st.threads).length, 'thread')}, not finished`] : [])];
    const busy = isBusy();
    lost.pane.innerHTML = `<div class="card" style="gap:10px"><h4>The extension was reloaded or updated</h4>
      <div>This panel can no longer store or save anything through it. Press the extension's toolbar button for a new panel.</div>
      ${busy ? '<div class="muted">Stopping what was running...</div>' : !what.length ? '<div class="muted">Nothing here was left unsaved.</div>' : `<div>It still holds what it collected and did not save:</div>
      <ul style="margin:0;padding-left:18px">${what.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>
      <div>${st ? 'The new panel offers the unfinished save as far as it was stored. ' : ''}${captures.length ? 'The next update of the watch list collects its conversations again. ' : ''}To keep what is here too, save it as an ordinary download.</div>
      <div class="muted">The browser does not tell this panel how that download ends. So it does not count as saved, and the next save reads the same messages again; merging removes what comes twice.</div>
      ${lost.name ? `<div class="banner" data-lost-name>Asked the browser to save <code>${esc(lost.name)}</code>. Look for it in your downloads folder, and move it into the chat-export folder there before you merge.</div>` : ''}
      <button class="btn primary" data-act="lost-save">Save to the downloads folder${lost.name ? ' again' : ''}</button>`}
      <button class="btn" data-act="lost-close" ${busy ? 'disabled' : ''}>Close this panel</button></div>`;
    const s = $('[data-act=lost-save]', lost.pane); if (s) s.addEventListener('click', saveFromHere);
    $('[data-act=lost-close]', lost.pane).addEventListener('click', () => {
      if (holdsNothing() || confirm(`Close this panel? What it holds is lost, unless ${lost.name ? `${lost.name} is in your downloads folder` : 'you save it first'}.`)) unload();
    });
  };
  const saveFromHere = async (e) => {
    e.target.disabled = true;
    try {
      const { st, captures } = heldHere();
      const all = captures.slice();
      if (st) {
        renewId(st); // the new panel may finish the stored copy, and that fuller file needs an ID merge.py has not read yet
        const status = 'cancelled', built = await buildCapture(st, makeCtx(), status, 'Saved from the tab after the extension was reloaded');
        all.push({ st, built, status, files: captureFiles(st, built) });
      }
      const [name, zip] = await batchFile(all);
      pageDownload(name, zip);
      lost.name = name;
      renderLost();
    } catch (err) { console.error('Message Archive: could not save what was left:', err); e.target.disabled = false; e.target.textContent = `Could not save: ${scrub(err.message)}`; }
  };
  // The next panel asks for its place. Only a panel without an extension gives it up, so nothing on the page can close a
  // working one this way, and one that still holds something moves aside instead.
  host.addEventListener(MAKE_ROOM, () => {
    if (!extensionGone()) return;
    if (!lost) loseExtension();
    if (holdsNothing()) { unload(); return; }
    host.id = `${HOST_ID}-old`;
    host.style.display = '';
    Object.assign(panel.style, { left: '16px', right: 'auto', top: 'auto', bottom: '16px', width: 'max(260px, min(400px, calc(100vw - 456px)))' }); // beside the new one
  });

  // ---------------- Render loop ----------------
  // Drawing a tab again replaces its buttons and fields, and the one with the keyboard with them. The next key would
  // then go to Slack. So the keyboard goes to the same button in the new drawing, or to the tab when that one is gone.
  const spotOf = (pane, el) => {
    const same = el.tagName + [...el.attributes].filter((a) => a.name === 'name' || (a.name.startsWith('data-') && a.name !== 'data-tip') || (a.name === 'value' && el.type === 'radio'))
      .map((a) => `[${a.name}="${a.value.replace(/["\\]/g, '\\$&')}"]`).join('');
    const at = $$(same, pane).indexOf(el);
    return () => $$(same, pane)[at] || null;
  };
  // A field that only got the keyboard back is not being typed in yet, and may be drawn again.
  let putBack = null;
  ['keydown', 'mousedown', 'input'].forEach((k) => root.addEventListener(k, () => { putBack = null; }, true));

  // What the person changed in a field and the panel has not taken over yet. Read after the drawing, from the old fields:
  // they keep their value. It is put back unless what the panel itself shows there has changed.
  const unsaved = (pane) => $$('input', pane).filter((i) => isField(i) || i.matches('[data-set-check]')).map((el) => ({ el, find: spotOf(pane, el) }));
  const keepUnsaved = (list) => list.forEach(({ el, find }) => {
    const box = el.type === 'checkbox', [now, first] = box ? ['checked', 'defaultChecked'] : ['value', 'defaultValue'];
    const to = el.isConnected || el[now] === el[first] ? null : find();
    if (to && to[first] === el[first]) to[now] = el[now];
  });
  const taken = (pane) => $$('input', pane).forEach((i) => { i.defaultValue = i.value; i.defaultChecked = i.checked; }); // a button took all of it over, or threw it away

  // A click counts only when the button is still there as the mouse goes up, so a drawing waits for that
  let mouse = null;
  root.addEventListener('mousedown', () => {
    let done;
    const press = mouse = new Promise((r) => { done = r; });
    const up = () => { window.removeEventListener('mouseup', up, true); clearTimeout(late); setTimeout(() => { if (mouse === press) mouse = null; done(); }, 0); };
    const late = setTimeout(up, 1500);
    window.addEventListener('mouseup', up, true);
  }, true);

  let owed = false; // a drawing was left out because somebody was typing
  root.addEventListener('focusout', () => { if (owed) setTimeout(() => render(), 0); });

  let rendering = false;
  let renderAgain = null; // then { force }
  const render = async (force) => {
    if (lost) { renderLost(); return; }
    if (!agreed) return; // only the first question is on the screen
    if (rendering) { renderAgain = { force: !!force || !!(renderAgain && renderAgain.force) }; return; }
    rendering = true;
    try {
      while (mouse) await mouse;
      // Background refreshes do not re-draw over a field you are typing in
      const active = root.activeElement;
      const typing = !force && active && active !== putBack && /INPUT|SELECT/.test(active.tagName) && active.type !== 'radio' && active.type !== 'checkbox';
      const pane = $(`[data-pane=${currentTab}]`), spot = !typing && active && pane.contains(active) ? spotOf(pane, active) : null;
      const fields = typing ? [] : unsaved(pane);
      owed = typing;
      if (!typing) {
        if (currentTab === 'save') await renderSave(pane);
        else if (currentTab === 'watch') await renderWatch(pane);
        else if (currentTab === 'convs') await renderConvs(pane);
        else if (currentTab === 'history') await renderHistory(pane);
        else await renderSettings(pane);
      }
      keepUnsaved(fields);
      // Not when the person has gone elsewhere meanwhile, in the panel or in Slack
      if (spot && !root.activeElement && (!document.activeElement || document.activeElement === document.body)) {
        putBack = spot() || $(`#tab-${currentTab}`);
        putBack.focus({ preventScroll: true });
        if (putBack.type === 'text' && active.type === 'text') putBack.setSelectionRange(active.selectionStart, active.selectionEnd);
      }
    } catch (e) {
      console.error('Message Archive: could not draw the tab:', e);
      const pane = $(`[data-pane=${currentTab}]`);
      if (pane) pane.innerHTML = `${bannersHtml()}<div class="card"><h4>This tab could not be drawn</h4><div class="muted">${esc(String((e && e.message) || e))}</div>
        <div class="muted">Reload the Slack tab and open the panel again. If it happens again, send this message.</div></div>`;
      if (pane) bindBanners(pane);
    } finally {
      rendering = false;
      if (renderAgain) { const { force: f } = renderAgain; renderAgain = null; render(f); }
    }
  };

  // Follow Slack navigation (it is a single-page app)
  let lastPath = location.pathname;
  const pathTimer = setInterval(() => {
    if (extensionGone()) { loseExtension(); return; }
    const moved = location.pathname !== lastPath;
    if (moved) {
      lastPath = location.pathname; lookAgain = true;
      saveForm.pick = null; // opening another conversation in Slack replaces a Find choice
    }
    // While a save runs, or waits to be written, the panel stays with the person it belongs to
    if (lookAgain && agreed && !isBusy() && !(batch && batch.held.length)) {
      lookAgain = false;
      if (Session.get() && Session.changed()) { connect().then(() => render()); return; } // another workspace in the same tab
    }
    if (agreed) lookElsewhere().catch(() => {}); // the next second looks again
    if (moved && !running && currentTab === 'save') { saveForm.range = null; render(); }
  }, 1000);

  // ---------------- The first question ----------------
  // Asked before the panel reads Slack's sign-in, calls Slack or stores anything. Raise the number when what the
  // tool collects, or where it goes, changes (docs/PRIVACY.md): then everybody is asked again.
  const AGREEMENT = 1;
  const DOCS = 'https://github.com/prisant-labs/message-export-archive-for-slack/blob/main/docs/';
  const askFirst = (note = 'Nothing has been read yet.') => new Promise((resolve) => {
    const save = $('[data-pane=save]'), pane = document.createElement('div');
    pane.className = 'body';
    pane.innerHTML = `<div class="card" style="gap:10px"><h4 tabindex="-1" style="outline:none">Before you start</h4>
      <div>This tool uses your Slack sign-in to read the conversations you choose, and saves them as unencrypted files on this computer. It is not made or approved by Slack.</div>
      <div>Until you unload it or reload this tab, it could do anything your Slack account can do. It only reads.</div>
      <div>Your workspace may have rules about keeping copies, and Slack's own rules may not allow it. If this is a work Slack, ask first.</div>
      <div><a href="${DOCS}RISKS.md" target="_blank" rel="noopener noreferrer">How it works and the risks</a> &#183; <a href="${DOCS}PRIVACY.md" target="_blank" rel="noopener noreferrer">Privacy</a></div>
      <button class="btn primary" data-act="agree">I understand, and I am allowed to save these conversations</button>
      <button class="btn" data-act="not-now">Not now</button>
      <div class="muted">${esc(note)}</div></div>`;
    save.classList.add('hidden'); panel.appendChild(pane);
    $('[data-act=not-now]', pane).addEventListener('click', () => window.__chatExport.stop());
    $('[data-act=agree]', pane).addEventListener('click', async () => {
      if (agreed) return;
      agreed = true;
      try { await DB.set('agreed', { text: AGREEMENT, at: nowIso() }); } catch (e) { console.warn('Message Archive: the answer could not be stored, so it asks again next time:', e.message); }
      pane.remove(); save.classList.remove('hidden');
      begin(); $('#tab-save').focus(); // the button that had the keyboard is gone
      resolve();
    });
    $('h4', pane).focus();
  });
  let agreed = false; // until then the panel is "asking": it shows the question and no other button that does anything
  const begin = () => { agreed = true; panel.classList.remove('asking'); };

  // ---------------- Start ----------------
  window.__chatExport = {
    show: () => { host.style.display = ''; applyLayout(); render(); },
    version: TOOL_VERSION,
    isRunning: () => isBusy() || !!(batch && batch.held.length),
    // Unload the panel completely (refused while a capture runs; Cancel it first). Saved settings,
    // history, watch list and any unfinished run stay in browser storage.
    stop: () => {
      if (isBusy()) { alert('Message Archive: Cancel the running capture first.'); return false; }
      if (batch && batch.held.length) { alert('Message Archive: the last update is collected but not saved. On the Watch list tab, save the file again or discard it first.'); return false; }
      unload();
      return true;
    },
  };
  const unload = () => {
    unloaded = true;
    clearInterval(pathTimer);
    GUARD_EVENTS.forEach((t) => window.removeEventListener(t, fieldGuard, true));
    window.removeEventListener('resize', onResize);
    if (EXT && !extensionGone()) chrome.storage.onChanged.removeListener(forgottenElsewhere);
    window.removeEventListener('beforeunload', keepTabOpen);
    if (!lost) setRoom(0); // give Slack its full width back. A panel that lost its extension did so then; the room may be the next one's now
    host.remove();
    delete window.__chatExport;
  };

  // What happens once the first question is answered, at the start and again after the local data was forgotten
  const start = async () => {
    let moved = 0;
    try { moved = await moveIntoExtension(); } catch (e) { console.warn('Message Archive: could not move page storage into the extension:', e.message); }
    await loadSettings();
    applyLayout();
    Owner.id = ((await DB.get('owners')) || {})[Session.here()] || null; // who it was last time, to show their list until Slack answers
    await refreshBudget();
    await render();
    await connect();
    render();
    if (moved) flash(`Moved ${moved} saved items (watch list, history, since-last-save points) into the extension's storage.`, 'ok');
  };

  (async () => {
    await loadSettings();
    applyLayout();
    const said = await DB.get('agreed').catch(() => null);
    if (said && said.text === AGREEMENT) begin(); else await askFirst();
    await start();
  })();
})();
