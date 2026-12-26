#!/usr/bin/env python3
"""Mock Slack for testing panel.js without touching real Slack.

Serves a fake app.slack.com page at /client/T0MOCK/<conversation id> that seeds a fake
session, then loads the real panel. Answers the Slack API methods the panel uses from
Fernwood Labs, a fictional workspace (tests/workspace/, built by tests/workspace.py):
seventeen conversations of every kind (including a channel shared with another company, an
archived channel, a DM with yourself and one with Slackbot), threads, reactions, files, edits,
apps, forwarded messages, link previews and Slack's own notices. The page catches the downloads the panel starts
and posts them back here, where they are written to tests/out/.

  python3 tests/mock_slack_server.py [port] [--anchor YYYY-MM-DD] [--out DIR] [--api-port N]

  --anchor   the calendar day of the story's last day (default: yesterday)
  --out      where downloads are written (default: tests/out/)
  --api-port answers the API at a second address too, as Slack's page and API have different ones. It lets only the
             page's own address in, with cookies, and says nothing about that on paths outside /api/

Extra endpoints:
  POST /mock/advance   adds new messages, edits one, deletes one, and adds a late reply
  POST /mock/late      a first reply, an edit and a deletion on messages already saved, nothing new otherwise
                       to the newest thread in #product-launch (for since-last-save and merge tests)
  POST /mock/ratelimit next API call answers 429 once
  POST /mock/fault     makes chosen API calls and file requests go wrong; see fault_for()
  POST /mock/post      adds a message or reply at a chosen time, with a new file or one that is there already; see post()
  POST /mock/change    changes one message or reply that is there: edits or deletes it, adds a reaction, or gives the same thing in another
                       order; see change()
  POST /mock/rename    gives a channel another name: {"channel": "C0MOCK2", "name": "new-name"}
  GET  /mock/calls     every API call since the last time this was asked, without the token, with who the browser said was asking.
                       A file that was asked for is in it too, with the method "files" and its id
  GET  /mock/truth     what a conversation really holds: {messages: [ts], replies: {parent: [ts]}}

Accounts: the page opens as Sam in Fernwood Labs. ?as=bea opens it as Bea. /client/T0TIDE/C0TIDEHQ opens Tidewater
Maps, the partner company, as Tomas. ?teams=both signs the page in to both workspaces, as Slack does.
"""
import argparse
import json
import random
import socketserver
import sys
import threading
import time
from datetime import date
from email.parser import BytesParser
from email.policy import default as email_policy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

sys.path.insert(0, str(Path(__file__).resolve().parent))
import workspace  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
ap = argparse.ArgumentParser(description="Mock Slack serving the Fernwood Labs test workspace.")
ap.add_argument("port", nargs="?", type=int, default=8765)
ap.add_argument("--anchor", help="calendar day of the story's last day, YYYY-MM-DD (default: yesterday)")
ap.add_argument("--out", help="folder for downloads (default: tests/out/)")
ap.add_argument("--api-port", type=int, help="also answer the API at this port, as another address")
ARGS = ap.parse_args() if __name__ == "__main__" else ap.parse_args([])
PORT = ARGS.port
OUT = Path(ARGS.out).resolve() if ARGS.out else Path(__file__).resolve().parent / "out"
TOKEN = "xoxc-mock-0000-not-a-real-token"
COOKIE = "mock-cookie"
TOKENS = {"sam": TOKEN, "bea": "xoxc-mock-1111-not-a-real-token", "tomas": "xoxc-mock-2222-not-a-real-token"}

WS = None
PARTNER = None  # Tidewater Maps
STATE = {"ratelimit": False, "calls": 0, "advanced": 0, "faults": [], "log": []}
LOCK = threading.Lock()
SLACKBOT = {"id": "USLACKBOT", "team_id": "T0MOCK", "name": "slackbot", "deleted": False, "real_name": "Slackbot", "is_bot": False,
            "profile": {"real_name": "Slackbot", "display_name": "Slackbot"}}

NEW_MESSAGES = [
    ("gus", "Support update: 40 tickets about shared trips this week, 31 of them asking for custom splits. Adding them to the request tracker."),
    ("hana", "Week two numbers are in: 21% of active planners have now created a shared trip."),
    ("sam", "Custom splits scoping on Tuesday with @bea and @ari. Bring your favourite support tickets."),
    ("fay", "The launch video passed 10,000 views :tada:"),
    ("eli", "Regression run on the 2.9.2 build is clean, nothing new."),
    ("dee", "Android widget for upcoming trips is in review. Screenshots in #design-crit later today."),
    ("kai", "Small fix shipped: the invite email now shows the trip's dates in the right time zone."),
    ("ari", "Reminder: no deploys on Friday afternoon this week, half the team is out."),
    ("jo", "Thanks again everyone. Board was very happy with the launch numbers."),
    ("cam", "Sync error rate still under 0.05%. Quiet week, the best kind."),
    ("bea", "Custom splits sketches coming Monday. Early, please be brutal."),
    ("max", "Help article for shared trips is now in Portuguese and Spanish too."),
]


def load(anchor=None):
    global WS, PARTNER
    WS = workspace.build(anchor)
    PARTNER = workspace.build_partner(WS)
    return WS


def account(token):
    """(workspace, user ID) a token belongs to, or None."""
    who = next((h for h, t in TOKENS.items() if t == token), None)
    if who is None:
        return None
    return (PARTNER if who == "tomas" else WS), next(uid for uid, u in WS.users.items() if u["name"] == who)


def fault_for(method, p):
    """The fault to use for this call, if a test asked for one with POST /mock/fault and a JSON body:
      {"method": "conversations.replies", "match": {"ts": "..."}, "kind": "error", "code": "fatal_error", "times": 2}
    kind: error (answers ok: false with `code`), no_cursor (says there is more, without saying how to get it),
    same_cursor (gives the same place to carry on from every time) or endless (always another page, and a new place to
    carry on from). times: how often (default 1, -1 for always).
    A file: {"method": "files", "match": {"id": "F..."}, "kind": "error", "code": 404} answers with that HTTP status (default
    500), and the kind web_page with a page to sign in, as Slack does when it does not give the file.
    An empty body removes every fault."""
    for f in STATE["faults"]:
        if f["method"] == method and f.get("times", 1) and all(p.get(k) == v for k, v in f.get("match", {}).items()):
            f["times"] = f.get("times", 1) - 1
            return f
    return None


def post(channel, ts, text, thread_ts=None, user="gus", file=None, same_file=None):
    """Add a message, or a reply when thread_ts is given, at any time in the past. file: what a new file on it holds.
    same_file: the ID of a file from another message of the conversation, shared again. Answers with the file's ID."""
    c = WS.history[channel]
    m = {"type": "message", "ts": ts, "user": ctx().users[user], "team": "T0MOCK", "text": text}
    if file:
        fid = f"F0POST{len(WS.files):03d}"
        WS.files[fid] = ("text/plain", file.encode())
        m["files"] = [{"id": fid, "name": f"{fid.lower()}.txt", "title": "note", "mimetype": "text/plain", "size": len(file.encode()), "user": m["user"], "mode": "hosted",
                       "is_external": False, "permalink": f"https://fernwood-labs.example.com/files/{fid}", "url_private": f"/files/{fid}/note.txt", "url_private_download": f"/files/{fid}/note.txt"}]
    if same_file:
        m["files"] = [next(f for x in [*c.values(), *(r for reps in WS.replies.get(channel, {}).values() for r in reps)] for f in x.get("files", []) if f["id"] == same_file)]
    if thread_ts:
        reps = WS.replies.setdefault(channel, {}).setdefault(thread_ts, [])
        reps.append(dict(m, thread_ts=thread_ts))
        reps.sort(key=lambda r: float(r["ts"]))
        c[thread_ts].update(thread_ts=thread_ts, reply_count=len(reps), latest_reply=reps[-1]["ts"], reply_users=sorted({r["user"] for r in reps}))
    else:
        c[ts] = m
    return {"ok": True, "ts": ts, "file": m["files"][0]["id"] if m.get("files") else None}


def change(channel, ts, text=None, gone=False, reaction=None, turn=False, user="gus"):
    """Change one message or reply. text: what it says from now on. gone: delete it. reaction: the name of one that `user` adds.
    turn: the same message, with its fields, its reactions, who gave them and who replied in the opposite order."""
    c, threads = WS.history[channel], WS.replies.get(channel, {})
    parent = next((p for p, reps in threads.items() if any(r["ts"] == ts for r in reps)), None)
    m = c.get(ts) or next(r for r in threads[parent] if r["ts"] == ts)
    if text:
        m.update(text=text, edited={"user": m.get("user"), "ts": f"{time.time():.6f}"})
    if reaction:
        r = next((r for r in m.setdefault("reactions", []) if r["name"] == reaction), None)
        if not r:
            m["reactions"].append(r := {"name": reaction, "users": [], "count": 0})
        r["users"].append(ctx().users[user])
        r["count"] += 1
    if turn:
        for lst in [m.get("reactions"), m.get("reply_users"), *(r["users"] for r in m.get("reactions", []))]:
            if lst:
                lst.reverse()
        old = list(m.items())
        m.clear()
        m.update(reversed(old))
    if gone:
        c.pop(ts, None)
        if parent:
            left = threads[parent] = [r for r in threads[parent] if r["ts"] != ts]
            c[parent].update(reply_count=len(left), latest_reply=left[-1]["ts"] if left else None, reply_users=sorted({r["user"] for r in left}))
    return {"ok": True}


def ctx():
    by = {u["name"]: uid for uid, u in WS.users.items()}
    convs = {c["name"]: cid for cid, c in WS.conversations.items() if c.get("name") and not c.get("is_im") and not c.get("is_mpim")}
    return workspace.Ctx(by, {g["handle"]: gid for gid, g in WS.usergroups.items()}, convs)


def advance():
    """New messages, one edit, one deletion, and a new reply on an old thread, all in #product-launch."""
    rng = random.Random(1000 + STATE["advanced"])
    STATE["advanced"] += 1
    c, cx = WS.history["C0MOCK1"], ctx()
    now = time.time()
    start = (STATE["advanced"] - 1) * 4
    picks = [NEW_MESSAGES[(start + i) % len(NEW_MESSAGES)] for i in range(len(NEW_MESSAGES))]
    for i, (who, text) in enumerate(picks):
        ts = f"{now - (len(picks) - i) * 240 - rng.uniform(0, 100):.6f}"
        c[ts] = {"type": "message", "ts": ts, "user": cx.users[who], "team": "T0MOCK", "text": workspace.to_mrkdwn(text, cx),
                 "blocks": [workspace.rich_text([text], cx, f"n{i:04d}")]}
    tops = sorted((t for t, m in c.items() if not m.get("subtype") and float(t) < now - 3600), key=float)
    edit = c[tops[-1]]  # the newest saved message: a since-last-save fetches it again as the overlap
    edit["text"] += " (Update: numbers corrected after a recount.)"
    edit["edited"] = {"user": edit.get("user"), "ts": f"{now - 30:.6f}"}
    gone = tops[-4]
    if c[gone].get("reply_count"):
        gone = next(t for t in reversed(tops[:-4]) if not c[t].get("reply_count"))
    del c[gone]
    parents = sorted((t for t in WS.replies["C0MOCK1"] if t in c), key=float)
    p = parents[-1]
    r = {"type": "message", "ts": f"{now - 5:.6f}", "thread_ts": p, "parent_user_id": c[p].get("user"), "user": cx.users["gus"], "team": "T0MOCK",
         "text": "Late reply on an older thread: one more customer asked about this today."}
    WS.replies["C0MOCK1"][p].append(r)
    c[p]["reply_count"] = len(WS.replies["C0MOCK1"][p])
    c[p]["latest_reply"] = r["ts"]
    c[p]["reply_users"] = sorted(set(c[p].get("reply_users", [])) | {r["user"]})
    return {"new": len(picks), "edited": edit["ts"], "deleted": gone, "late_reply_parent": p}


def late(channel="C0MOCK1", before=0):
    """Activity on messages that were already saved, and nothing new in the conversation itself: a first
    reply on one, an edit to another, a third deleted. All are 3 or more days older than `before`."""
    c, reps = WS.history[channel], WS.replies.setdefault(channel, {})
    before = before or time.time()
    plain = sorted((t for t, m in c.items() if float(t) < before - 3 * 86400 and not m.get("reply_count") and not m.get("subtype")
                    and not m.get("files") and not m.get("edited") and (m.get("thread_ts") or t) == t), key=float, reverse=True)
    if len(plain) < 3:  # a small channel (#design-crit): add the message, 4 days before `before`, and only reply to it
        p = f"{before - 4 * 86400:.6f}"
        c[p] = {"type": "message", "ts": p, "user": ctx().users["bea"], "team": "T0MOCK", "text": "Notes from the crit are in the usual place."}
        plain = [p]
    p, edit, gone = (plain + [None, None])[:3]
    r = {"type": "message", "ts": f"{time.time() - 5:.6f}", "thread_ts": p, "user": ctx().users["gus"], "text": "First reply on a message saved without any"}
    reps[p] = [r]
    c[p].update(thread_ts=p, reply_count=1, latest_reply=r["ts"], reply_users=[r["user"]])
    if gone:
        c[edit]["text"] += " (Edited later.)"
        c[edit]["edited"] = {"user": c[edit].get("user"), "ts": f"{time.time():.6f}"}
        del c[gone]
    return {"parent": p, "reply": r["ts"], "edited": edit, "deleted": gone}


def page(items, params, limit_key="limit"):
    limit = int(params.get(limit_key) or 100)
    start = int(params.get("cursor") or 0)
    chunk = items[start:start + limit]
    more = start + limit < len(items)
    return chunk, more, (str(start + limit) if more else "")


def with_host(msgs, host):
    """Slack's file URLs are absolute; build them from the address the page was opened on."""
    out = []
    for m in msgs:
        if m.get("files"):
            m = dict(m, files=[dict(f, **{k: f"http://{host}{f[k]}" for k in ("url_private", "url_private_download", "thumb_360") if str(f.get(k, "")).startswith("/")})
                               for f in m["files"]])
        out.append(m)
    return out


def public_conv(c):
    return {k: v for k, v in c.items() if not k.startswith("_")}


def api(method, p, host="localhost"):
    if method == "api.test":
        return {"ok": True}
    who = account(p.get("token"))
    if not who:
        return {"ok": False, "error": "invalid_auth"}
    fault = fault_for(method, p)
    if fault and fault["kind"] == "error":
        return {"ok": False, "error": fault.get("code", "fatal_error")}
    out = answer(method, p, host, *who)
    if fault and out.get("ok"):
        out["has_more"] = True
        here = p.get("cursor") or "0"
        out["response_metadata"] = {"next_cursor": {"no_cursor": "", "endless": str(int(here) + 1)}.get(fault["kind"], here)}
    return out


def answer(method, p, host, WS, me_id):
    if method == "auth.test":
        return {"ok": True, "user": WS.users[me_id]["name"], "user_id": me_id, "team": WS.team["name"], "team_id": WS.team["id"], "url": f"http://localhost:{PORT}/"}
    if method == "conversations.info":
        c = WS.conversations.get(p.get("channel"))
        return {"ok": True, "channel": public_conv(c)} if c else {"ok": False, "error": "channel_not_found"}
    if method == "conversations.members":
        c = WS.conversations.get(p.get("channel"))
        if not c:
            return {"ok": False, "error": "channel_not_found"}
        chunk, more, cur = page(c["_members"], p)
        return {"ok": True, "members": chunk, "response_metadata": {"next_cursor": cur}}
    if method == "users.info":
        uid = p.get("user")
        u = SLACKBOT if uid == "USLACKBOT" else WS.users.get(uid)
        return {"ok": True, "user": u} if u else {"ok": False, "error": "user_not_found"}
    if method == "conversations.history":
        msgs = WS.history.get(p.get("channel"))
        if msgs is None:
            return {"ok": False, "error": "channel_not_found"}
        lo = float(p.get("oldest") or 0)
        hi = float(p.get("latest") or 9e12)
        inc = p.get("inclusive") in ("true", "1")
        sel = [m for m in msgs.values() if (lo <= float(m["ts"]) <= hi if inc else lo < float(m["ts"]) < hi)]
        sel.sort(key=lambda m: -float(m["ts"]))
        chunk, more, cur = page(sel, p)
        return {"ok": True, "messages": with_host(chunk, host), "has_more": more, "pin_count": 0, "response_metadata": {"next_cursor": cur}}
    if method == "conversations.replies":
        msgs = WS.history.get(p.get("channel"))
        parent = msgs.get(p.get("ts")) if msgs else None
        if not parent:
            return {"ok": False, "error": "thread_not_found"}
        # Like Slack: the parent comes first on every page
        chunk, more, cur = page(WS.replies.get(p["channel"], {}).get(p["ts"], []), p)
        return {"ok": True, "messages": with_host([parent] + chunk, host), "has_more": more, "response_metadata": {"next_cursor": cur}}
    if method == "users.conversations":
        types = set((p.get("types") or "public_channel").split(","))
        want = []
        for cid in WS.order:
            c = WS.conversations[cid]
            kind = "im" if c.get("is_im") else "mpim" if c.get("is_mpim") else "private_channel" if c.get("is_private") else "public_channel"
            if kind in types and me_id in c["_members"] and not (p.get("exclude_archived") == "true" and c.get("is_archived")):
                want.append(public_conv(c))
        chunk, more, cur = page(want, p)
        return {"ok": True, "channels": chunk, "response_metadata": {"next_cursor": cur}}
    return {"ok": False, "error": "unknown_method"}


def label(cid, WS):
    c = WS.conversations[cid]
    if c.get("is_im"):
        if c["user"] == WS.me:
            return "DM with yourself"
        u = SLACKBOT if c["user"] == "USLACKBOT" else WS.users[c["user"]]
        return f"DM with {u['real_name']}" + (" (deactivated)" if u["deleted"] else "")
    if c.get("is_mpim"):
        return "group DM"
    return (("🔒 " if c.get("is_private") else "#") + c["name"] + (" (shared with another company)" if c.get("is_ext_shared") else "")
            + (" (archived)" if c.get("is_archived") else ""))


PAGE = """<!DOCTYPE html><html><head><meta charset="utf-8"><title>Mock Slack</title>
<style>body{font:14px sans-serif;margin:0;background:#3f0e40;color:#fff;height:100vh}main{padding:30px;padding-right:170px}a{color:#fff}li{margin:3px 0}</style></head>
<body><main><h2>Mock Slack (test page): __TEAM__</h2><p>A fictional workspace for testing. Path: <code id="p"></code></p>
<p>Conversations:</p><ul>__LINKS__<li><a href="/client/__TEAMID__/dms">DMs list (no ID in the address)</a></li></ul>
<p>Message box (like Slack's composer; typing or pasting outside a text box lands here):</p>
<div id="composer" contenteditable="true" style="background:#fff;color:#000;min-height:40px;border-radius:6px;padding:6px;width:600px"></div></main>
<div id="fixedright" style="position:fixed;right:0;top:0;width:140px;height:100vh;background:#e01e5a;padding:8px;box-sizing:border-box">fixed right pane (like Slack's thread pane)</div>
<div id="vwroot" style="position:absolute;left:0;bottom:0;width:100vw;height:44px;background:#611f69;box-sizing:border-box;padding:8px">full-width bar sized to the window (width:100vw, like Slack's own layout)<span id="vwright" style="float:right;background:#fff;color:#000;padding:2px 6px">right end</span></div>
<script>
// Like Slack: links and back/forward switch conversations without reloading; the title follows.
// ?spa=0 ignores pushState/popstate from outside (to test the panel's fallback).
const showPath = () => { document.getElementById('p').textContent = location.pathname; document.title = 'Mock Slack ' + location.pathname.split('/').pop(); };
showPath();
document.addEventListener('click', (e) => { const a = e.target.closest && e.target.closest('main a[href^="/client/"]'); if (!a) return; e.preventDefault(); history.pushState(null, '', a.getAttribute('href')); showPath(); });
if (new URLSearchParams(location.search).get('spa') !== '0') window.addEventListener('popstate', showPath);
// Emulate Slack moving typing and pastes into its message box when focus is not in a text box.
// Registered at page load, before the panel: window capture, document capture and document bubble.
window.__stolen = [];
(function(){
  const composer = document.getElementById('composer');
  const editable = (el) => !!el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
  const steal = (where) => (e) => {
    if (editable(e.target)) return;
    window.__stolen.push(where + ':' + e.type);
    composer.focus();
    if (e.type === 'paste') { e.preventDefault(); composer.textContent += (e.clipboardData && e.clipboardData.getData('text')) || ''; }
  };
  const modes = (new URLSearchParams(location.search).get('steal') || 'wincap,doccap,docbub').split(',');
  if (modes.includes('wincap')) { window.addEventListener('keydown', steal('wincap'), true); window.addEventListener('paste', steal('wincap'), true); }
  if (modes.includes('doccap')) { document.addEventListener('keydown', steal('doccap'), true); document.addEventListener('paste', steal('doccap'), true); }
  if (modes.includes('docbub')) { document.addEventListener('keydown', steal('docbub')); document.addEventListener('paste', steal('docbub')); }
})();
localStorage.setItem('localConfig_v2', JSON.stringify({ lastActiveTeamId: '__TEAMID__', teams: Object.fromEntries(__TEAMS__.map(([id, name, token]) => [id, { token, name, url: location.origin + '/' }])) }));
// Catch the ordinary downloads the panel starts here (a click on a link to a blob) and post each file to the
// server. One at a time, in order: a capture file is listed only after its attachments zip has arrived.
// Not with ?noload=1: there the extension does the saving, and an ordinary download would be a fault to notice.
window.__downloads = [];
if (!location.search.includes('noload')) {
  let queue = Promise.resolve();
  document.addEventListener('click', (e) => {
    const a = e.target.closest && e.target.closest('a[download][href^="blob:"]');
    if (!a) return;
    e.preventDefault();
    const name = a.download, file = fetch(a.href).then((r) => r.blob()); // read now, before the link is released
    queue = queue.then(async () => {
      const blob = await file;
      const r = await fetch('/saved/' + encodeURIComponent(name), { method: 'POST', body: blob });
      if (r.ok) window.__downloads.push({ name, size: blob.size });
    }).catch((err) => console.error('Mock Slack: could not save ' + name + ':', err));
  }, true);
}
const seed = indexedDB.open('chat-export', 1);
seed.onupgradeneeded = () => seed.result.createObjectStore('kv');
seed.onsuccess = () => {
  const db = seed.result;
  const tx = db.transaction('kv', 'readwrite');
  const st = tx.objectStore('kv');
  const g = st.get('settings');
  g.onsuccess = () => { if (!g.result) st.put({ delayMs: 200, jitter: 0.4 }, 'settings'); };
  tx.oncomplete = () => { db.close(); if (!location.search.includes('noload')) { const s = document.createElement('script'); s.src = '/panel.js?' + Date.now(); document.body.appendChild(s); } };
};
</script></body></html>"""


def page_html(path="/", query=None):
    query = query or {}
    here = PARTNER if path.startswith(f"/client/{PARTNER.team['id']}") else WS
    both = query.get("teams") == "both"
    teams = [(w.team["id"], w.team["name"], TOKENS["tomas"] if w is PARTNER else TOKENS.get(query.get("as", "sam"), TOKEN)) for w in (WS, PARTNER) if both or w is here]
    links = "".join(f'<li><a href="/client/{w.team["id"]}/{cid}">{label(cid, w)}</a> <code>{cid}</code>{" in " + w.team["name"] if both else ""}</li>'
                    for w in ([WS, PARTNER] if both else [here]) for cid in w.order)
    return (PAGE.replace("__TEAMS__", json.dumps(teams)).replace("__TEAMID__", here.team["id"]).replace("__TEAM__", here.team["name"]).replace("__LINKS__", links))


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send(self, code, body, ctype="application/json", headers=None):
        if isinstance(body, (dict, list)):
            body = json.dumps(body).encode()
        elif isinstance(body, str):
            body = body.encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        if self.path.startswith("/client/"):  # like Slack's sign-in cookie: scripts cannot read it, requests carry it
            self.send_header("Set-Cookie", f"d={COOKIE}; Path=/; HttpOnly; SameSite=Lax")
        if self.server.server_port == ARGS.api_port and self.path.startswith("/api/") and self.headers.get("Origin") == f"http://127.0.0.1:{PORT}":
            self.send_header("Access-Control-Allow-Origin", self.headers["Origin"])
            self.send_header("Access-Control-Allow-Credentials", "true")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = self.path.split("?")[0]
        if path.startswith("/client/") or path == "/":
            return self.send(200, page_html(path, {k: v[0] for k, v in parse_qs(urlparse(self.path).query).items()}), "text/html; charset=utf-8")
        if path == "/mock/calls":
            with LOCK:
                done, STATE["log"] = STATE["log"], []
            return self.send(200, done)
        if path == "/mock/truth":
            cid = parse_qs(urlparse(self.path).query)["channel"][0]
            w = WS if cid in WS.history else PARTNER
            with LOCK:
                return self.send(200, {"messages": sorted(w.history[cid], key=float), "replies": {k: [r["ts"] for r in v] for k, v in w.replies.get(cid, {}).items() if v}})
        if path == "/panel.js":
            return self.send(200, (ROOT / "extension" / "panel.js").read_bytes(), "text/javascript")
        if path.startswith("/files/"):
            fid = path.split("/")[2]
            with LOCK:
                STATE["log"].append({"method": "files", "id": fid})
                fault = fault_for("files", {"id": fid})
            if fault and fault["kind"] == "web_page":
                return self.send(200, "<!DOCTYPE html><html><body>Sign in to Slack</body></html>", "text/html; charset=utf-8")
            if fault:
                return self.send(fault.get("code", 500), {"error": "file fault"})
            if fid in WS.files:
                ctype, data = WS.files[fid]
                return self.send(200, data, ctype)
            return self.send(404, {"error": "file not found"})
        if path.startswith("/external/"):
            # A Google Drive file's link opens Google's sign-in page, not the file
            return self.send(200, "<!DOCTYPE html><html><body>Sign in to continue to Docs</body></html>", "text/html; charset=utf-8")
        if path.startswith("/out/"):
            f = OUT / unquote(path[5:])
            if f.exists():
                return self.send(200, f.read_bytes(), "text/html; charset=utf-8" if f.suffix == ".html" else "application/octet-stream")
        return self.send(404, {"error": "not found"})

    def do_POST(self):
        path = self.path.split("?")[0]
        n = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(n)
        if path.startswith("/saved/"):
            OUT.mkdir(parents=True, exist_ok=True)
            (OUT / unquote(path[7:])).write_bytes(body)
            return self.send(200, {"ok": True})
        if path == "/mock/advance":
            with LOCK:
                return self.send(200, advance())
        if path == "/mock/late":
            q = {k: v[0] for k, v in parse_qs(urlparse(self.path).query).items()}
            with LOCK:
                return self.send(200, late(q.get("channel", "C0MOCK1"), float(q.get("before") or 0)))
        if path == "/mock/fault":
            with LOCK:
                STATE["faults"] = STATE["faults"] + [json.loads(body)] if body.strip() not in (b"", b"{}") else []
            return self.send(200, {"ok": True})
        if path == "/mock/post":
            with LOCK:
                return self.send(200, post(**json.loads(body)))
        if path == "/mock/change":
            with LOCK:
                return self.send(200, change(**json.loads(body)))
        if path == "/mock/rename":
            with LOCK:
                want = json.loads(body)
                WS.conversations[want["channel"]]["name"] = want["name"]
                return self.send(200, {"ok": True})
        if path == "/mock/ratelimit":
            STATE["ratelimit"] = True
            return self.send(200, {"ok": True})
        if path.startswith("/api/"):
            method = path[5:]
            ctype = self.headers.get("Content-Type", "")
            msg = BytesParser(policy=email_policy).parsebytes(f"Content-Type: {ctype}\r\n\r\n".encode() + body)
            params = {}
            for part in msg.iter_parts():
                params[part.get_param("name", header="content-disposition")] = part.get_content().strip() if isinstance(part.get_content(), str) else part.get_content()
            with LOCK:
                STATE["calls"] += 1
                STATE["log"].append({"method": method, **{k: v for k, v in params.items() if k != "token"}, "asked_by": {"origin": self.headers.get("Origin"), "cookie": COOKIE in (self.headers.get("Cookie") or ""),
                                     "site": self.headers.get("Sec-Fetch-Site"), "port": self.server.server_port}})
                if STATE["ratelimit"] and method != "auth.test":
                    STATE["ratelimit"] = False
                    return self.send(429, {"ok": False, "error": "ratelimited"}, headers={"Retry-After": "2"})
                return self.send(200, api(method, params, self.headers.get("Host") or f"localhost:{PORT}"))
        return self.send(404, {"error": "not found"})


class Server(ThreadingHTTPServer):
    def server_bind(self):
        """As in http.server, but without looking up the computer's name. Nothing uses it, and on a Mac the lookup can
        take many seconds, longer than the tests wait."""
        socketserver.TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address[:2]


if __name__ == "__main__":
    load(date.fromisoformat(ARGS.anchor) if ARGS.anchor else None)
    OUT.mkdir(parents=True, exist_ok=True)
    total = sum(len(h) for h in WS.history.values()) + sum(len(r) for reps in WS.replies.values() for r in reps.values())
    print(f"Mock Slack ({WS.team['name']}, {len(WS.conversations)} conversations, {total} messages, story ends {WS.anchor}) "
          f"on http://localhost:{PORT}/client/T0MOCK/C0MOCK1  (out: {OUT})")
    if ARGS.api_port:
        threading.Thread(target=Server(("127.0.0.1", ARGS.api_port), H).serve_forever, daemon=True).start()
    Server(("127.0.0.1", PORT), H).serve_forever()
