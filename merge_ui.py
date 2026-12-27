#!/usr/bin/env python3
"""Message Archive - a small local page for merging captures, so no Terminal typing is needed.

    python3 merge_ui.py [--inbox FOLDER] [--archive FOLDER] [--port N] [--no-browser]

Opens a page in your browser that lists the capture files waiting in your save
folder (including subfolders, which merge.py reads too), lets
you choose the options, runs merge.py, shows what each capture added, and opens
the viewer.

Safety: the page is served only on 127.0.0.1 (this computer), every action needs
a random key that only the page opened by this script holds, and nothing is sent
anywhere. It stops when you press Stop on the page, close its Terminal window,
or after 30 minutes without the page open.

Python 3 standard library only. Folders you choose are remembered in
_local/merge-ui.json next to this script. What you leave out of the files for AI
assistants belongs to an archive, and is saved in the archive folder.
"""
import argparse
import base64
import contextlib
import hashlib
import html
import io
import json
import os
import re
import secrets
import shutil
import socketserver
import subprocess
import sys
import threading
import time
import webbrowser
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse, parse_qs

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import merge  # noqa: E402  (merge.py next to this file)

SETTINGS = HERE / "_local" / "merge-ui.json"
IDLE_STOP_S = 30 * 60
MERGE_LOCK = threading.Lock()
SETTINGS_LOCK = threading.Lock()
LAST_SEEN = [time.time()]
LINE_RE = re.compile(r"^\s+\+ (?P<file>.+?)  \[(?P<status>[^\]]+)\]\s+new (?P<new>\d+), edited (?P<edited>\d+), unchanged (?P<same>\d+)"
                     r"(?:, flagged not seen (?P<not_seen>\d+)(?: \((?P<newer>\d+) by newer captures\))?)?(?:, files (?P<files>\d+))?(?:, files not here yet (?P<missing>\d+))?")


# ---------------------------------------------------------------- settings
def load_settings():
    s = {"inbox": str(Path.home() / "Downloads"), "archive": str(HERE / "archive"), "markdown": True, "move": True}
    try:
        saved = json.loads(SETTINGS.read_text(encoding="utf-8"))
        if not isinstance(saved, dict) or not all(isinstance(saved.get(k), str) and saved[k].strip() for k in ("inbox", "archive")):
            raise ValueError("it does not name both folders")
        if not all(isinstance(saved.get(k, s[k]), bool) for k in ("markdown", "move")):
            raise ValueError("its options are not in the expected form")
        s.update({k: saved[k] for k in s if k in saved})
    except FileNotFoundError:
        pass
    except (OSError, ValueError) as e:
        s.update(move=False, problem=f"The saved settings could not be read ({e}). Check both folders before merging. Deleting is off until you tick it.")
    return s


def save_settings(s):
    SETTINGS.parent.mkdir(parents=True, exist_ok=True)
    with SETTINGS_LOCK:  # two requests at once would write the same temporary file, and one would get no answer
        merge.write_json(SETTINGS, {k: v for k, v in s.items() if k != "problem"})


def resolve(p):
    return Path(os.path.expanduser(str(p or "").strip())).resolve()


# ---------------------------------------------------------------- reading the save folder
def local_time(iso):
    try:
        return datetime.fromisoformat(str(iso).replace("Z", "+00:00")).astimezone().strftime("%Y-%m-%d %H:%M")
    except merge.DATE_ERRORS:
        return str(iso or "")[:16].replace("T", " ")


def fmt_ts(ts):
    try:
        return datetime.fromtimestamp(float(ts)).strftime("%Y-%m-%d %H:%M")
    except merge.DATE_ERRORS:
        return None


def describe(path, data, inbox, merged):
    cap = data.get("capture") or {}
    target = cap.get("target") or {}
    channel = target.get("channel") or ""
    conv = ((data.get("directory") or {}).get("conversations") or {}).get(channel) or {}
    label = conv.get("label") or (data.get("conversation") or {}).get("name") or channel
    # top-level messages only: re-checked thread replies can be older than the range saved
    stamps = sorted((m.get("ts") for m in data.get("messages") or [] if m.get("ts")), key=lambda t: float(t))
    zips = sorted({f.get("downloaded_as") for f in data.get("files") or [] if f.get("zip_entry") and f.get("downloaded_as")})
    count = lambda k: v if isinstance(v := (cap.get("counts") or {}).get(k), int) and abs(v) < 1e15 else 0
    rel = path.parent.relative_to(inbox) if path.parent != inbox else Path(".")
    return {
        "file": path.name,
        "folder": "" if str(rel) == "." else str(rel),
        "id": cap.get("id"),
        "imported": merged,
        "conversation": label,
        "channel": channel,
        "kind": target.get("kind") or "conversation",
        "status": cap.get("status") or "",
        "range": (cap.get("range") or {}).get("mode") or "",
        "finished_at": cap.get("finished_at") or "",
        "finished": local_time(cap.get("finished_at")) if cap.get("finished_at") else "",
        "messages": count("messages") - count("reread_messages"),
        "replies": count("replies"),
        "files_downloaded": count("files_downloaded"),
        "first": fmt_ts(stamps[0]) if stamps else None,
        "last": fmt_ts(stamps[-1]) if stamps else None,
        "zips": [{"name": z, "present": (path.parent / z).exists()} for z in zips],
    }


def scan(inbox, archive):
    inbox, archive = resolve(inbox), resolve(archive)
    out = {"inbox": str(inbox), "archive": str(archive), "inbox_exists": inbox.is_dir(), "captures": [], "skipped": [], "damaged": [], "unreadable": ""}
    with MERGE_LOCK:  # a merge that is running may be rebuilding them
        try:
            records = archive, *merge.load_records(archive)
            out["damaged"] = merge.to_rebuild(archive, records[1])
            out["ai"] = ai_files(archive)
        except OSError as e:
            records, out["unreadable"] = (archive, {"imported": {}}, []), str(e)
    if inbox.is_dir():
        for p in sorted(p for x in merge.PREFIXES for p in inbox.rglob(f"{x}_*.json")):
            depth = len(p.relative_to(inbox).parts)
            if depth > 4:
                continue
            try:
                data = json.loads(p.read_text(encoding="utf-8"))
            except (OSError, ValueError, RecursionError) as e:
                out["skipped"].append({"file": str(p.relative_to(inbox)), "reason": f"not valid JSON ({e})"})
                continue
            if not merge.is_capture(data):
                continue
            if not merge.readable_version(data):
                out["skipped"].append({"file": str(p.relative_to(inbox)), "reason": "made by a newer version of the tool"})
                continue
            if merge.capture_problem(data):
                out["skipped"].append({"file": str(p.relative_to(inbox)), "reason": merge.capture_problem(data)})
                continue
            out["captures"].append(describe(p, data, inbox, not merge.is_new(p, data, *records)))
        # what this prints would land among the results of a merge that is running: wait for it, and keep quiet
        with MERGE_LOCK, contextlib.redirect_stdout(io.StringIO()):
            batches = merge.find_batches(inbox, skip=archive)
        for p, caps, unreadable in batches:
            new = merge.not_in_archive(p, caps, *records)
            for name, data in caps:
                c = describe(p.parent / name, data, inbox, name not in new)
                c["folder"] = p.relative_to(inbox).as_posix()
                for z in c["zips"]:
                    z["present"] = True  # inside the same batch file
                out["captures"].append(c)
            if unreadable or not caps:
                out["skipped"].append({"file": p.relative_to(inbox).as_posix(), "reason": "batch file with captures this version cannot read"})
    out["captures"].sort(key=lambda c: c["finished_at"])
    named = {z["name"] for c in out["captures"] for z in c["zips"]}
    out["orphan_zips"] = sorted(p.name for x in merge.PREFIXES for p in inbox.glob(f"{x}-files_*.zip") if p.name not in named) if inbox.is_dir() else []
    convs = len(merge.conv_files(archive))
    out["archive_summary"] = {"exists": archive.is_dir(), "conversations": convs, "captures": len(records[1]["imported"]),
                              "viewer": (archive / "viewer.html").exists()}
    return out


def ai_files(archive):
    """What goes into the files for AI assistants, and the conversations to choose from."""
    choice, why = merge.page_choice(archive)
    return {**choice, "problem": why, "conversations": merge.choosable(archive)}


# ---------------------------------------------------------------- actions
def save_ai_choice(asked):
    """Save what goes into the files for AI assistants of the archive the page showed."""
    choice = {k: asked.get(k) for k in ("leave_out_direct", "leave_out", "recent_days")}
    folder = asked.get("archive")
    if not isinstance(folder, str) or not folder.strip() or not resolve(folder).is_dir() or not merge.good_choice(choice):
        return {"ok": False, "error": f"Nothing was saved. Give a number of days from 1 to {merge.MOST_DAYS}, or reload the page and try again."}
    try:
        with MERGE_LOCK:
            written = merge.save_choice(resolve(folder), **choice, was=asked.get("was") or {})
        if written is None:
            return {"ok": False, "stale": True, "error": "This choice was changed in another tab or window. The page now shows it: make your change again and press Save choice."}
        return {"ok": True, "written": written}
    except (OSError, ValueError, SystemExit) as e:
        return {"ok": False, "error": f"That did not work ({e}). Press Save choice again."}


def run_merge(inbox, archive, markdown, move):
    argv = ["--inbox", str(resolve(inbox)), "--archive", str(resolve(archive))]
    if markdown:
        argv.append("--markdown")
    if move:
        argv.append("--move")
    inbox_dir = resolve(inbox)
    listing = lambda: {p.relative_to(inbox_dir).as_posix() for x in merge.PREFIXES for p in inbox_dir.rglob(f"{x}*") if p.is_file()}
    before = listing()
    buf = io.StringIO()
    with MERGE_LOCK, contextlib.redirect_stdout(buf), contextlib.redirect_stderr(buf):
        try:
            code = merge.main(argv)
        except SystemExit as e:
            code = e.code
        except Exception as e:  # report, never crash the page
            print(f"Error: {e!r}")
            code = 1
    log = buf.getvalue()
    lines = log.split("\n")  # not splitlines: a file name can hold other characters that it takes for a line break
    rows = []
    for line in lines:
        m = LINE_RE.match(line)
        if m:
            rows.append({k: (int(v) if v and v.isdigit() else v) for k, v in m.groupdict().items()})
    # whatever the computer or the merge left out, as "name: why"
    skipped = [re.sub("^(skip|!) ", "", ln.strip()) for ln in lines
               if re.match(r"\s+(skip |could not copy |could not add |left alone: |! \d+ cop)", ln)]
    kept = [ln.strip()[5:] for ln in lines if ln.strip().startswith("kept ")]  # "name: why it stayed"
    late = [ln[4:].strip() for ln in lines if ln.startswith("  ~ ")]  # attachments added to a capture merged earlier
    rebuilt = [ln[4:].strip() for ln in lines if ln.startswith("  * ")]  # damaged records and copies in the archive
    problem = " ".join(ln for ln in lines if ln.startswith("Not everything was "))
    newer = " ".join(ln.strip() for ln in lines if ln.startswith("  " + merge.NEWER_EXTENSION))
    return {"ok": code in (0, None), "problem": problem, "newer": newer, "log": log, "rows": rows, "removed": sorted(before - listing()), "kept": kept, "skipped": skipped, "late": late, "rebuilt": rebuilt}


def merge_request(settings, asked):
    """Merge with exactly the folders and ticks the page showed when Merge was pressed."""
    if not all(isinstance(asked.get(k), str) and asked[k].strip() for k in ("inbox", "archive")) or not all(isinstance(asked.get(k), bool) for k in ("markdown", "move")):
        return {"ok": False, "log": "The page did not say which folders and options to use. Reload it and try again.", "rows": []}
    # a copy of its own: another tab can change the shared settings while this one is still busy
    chosen = {"inbox": asked["inbox"].strip(), "archive": asked["archive"].strip(), "markdown": asked["markdown"], "move": asked["move"]}
    settings.pop("problem", None)
    settings.update(chosen)
    save_settings(chosen)
    if not resolve(chosen["inbox"]).is_dir():
        return {"ok": False, "log": f"The save folder {chosen['inbox']} does not exist.", "rows": []}
    return run_merge(chosen["inbox"], chosen["archive"], chosen["markdown"], chosen["move"])


def move_up(inbox, rel):
    inbox = resolve(inbox)
    src = (inbox / rel).resolve()
    if inbox not in src.parents or src.parent == inbox or not src.name.startswith(tuple(f"{x}_" for x in merge.PREFIXES)) or not src.is_file():
        return {"ok": False, "error": "That file is not a capture in a subfolder of the save folder."}
    try:
        data = json.loads(src.read_text(encoding="utf-8"))
        problem = "it is not a capture" if not isinstance(data, dict) else merge.capture_problem(data)
    except (OSError, ValueError, RecursionError) as e:
        problem = e
    if problem:
        return {"ok": False, "error": f"That file cannot be used: {problem}."}
    names = [src.name] + sorted({name for _, name, _ in merge.downloads_of(data, inbox, src.parent) if name})
    moves = [(src.parent / n, inbox / n) for n in names if (src.parent / n).exists()]
    clash = [d.name for _, d in moves if d.exists()]
    if clash:
        return {"ok": False, "error": "A file with the same name is already at the top level: " + ", ".join(clash)}
    for s, d in moves:
        shutil.move(str(s), str(d))
    return {"ok": True, "moved": [d.name for _, d in moves]}


def open_path(p):
    p = Path(p)
    if p.suffix == ".html":
        webbrowser.open(p.as_uri())
    elif sys.platform == "darwin":
        subprocess.run(["open", str(p)])
    elif os.name == "nt":
        os.startfile(str(p))  # noqa: S606
    else:
        subprocess.run(["xdg-open", str(p)])


# ---------------------------------------------------------------- web server
class Handler(BaseHTTPRequestHandler):
    server_version = "chat-export-merge-ui"

    def log_message(self, *a):
        pass

    def send(self, code, body, ctype="application/json"):
        data = body if isinstance(body, bytes) else (json.dumps(body) if ctype == "application/json" else body).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype + "; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        # the page may run its own script and talk to this server, and nothing else; no site may frame it
        script = data.partition(b"<script>")[2].partition(b"</script>")[0] if ctype == "text/html" else b""
        allow = f"; script-src 'sha256-{base64.b64encode(hashlib.sha256(script).digest()).decode()}'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:" if script else ""
        self.send_header("Content-Security-Policy", f"default-src 'none'{allow}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
        self.end_headers()
        self.wfile.write(data)

    def allowed(self):
        host = (self.headers.get("Host") or "").split(":")[0]
        return host in ("127.0.0.1", "localhost")

    def do_GET(self):
        LAST_SEEN[0] = time.time()
        if not self.allowed():
            return self.send(403, {"error": "forbidden"})
        u = urlparse(self.path)
        if u.path == "/":
            if parse_qs(u.query).get("key", [""])[0] != self.server.key:
                return self.send(403, "Open the address printed by merge_ui.py.", "text/plain")
            page = PAGE.replace("__KEY__", self.server.key).replace("__HERE__", html.escape(str(HERE)))
            return self.send(200, page, "text/html")
        return self.send(404, {"error": "not found"})

    def do_POST(self):
        LAST_SEEN[0] = time.time()
        if not self.allowed() or self.headers.get("X-Key") != self.server.key:
            return self.send(403, {"error": "forbidden"})
        try:
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
        except ValueError:
            return self.send(400, {"error": "bad request"})
        s = self.server.settings
        path = urlparse(self.path).path
        if path == "/api/ping":
            return self.send(200, {"ok": True})
        if path == "/api/status":
            for k in ("inbox", "archive"):
                if body.get(k):
                    s[k] = str(body[k]).strip()
            for k in ("markdown", "move"):
                if isinstance(body.get(k), bool):
                    s[k] = body[k]
            if not s.get("problem"):  # damaged settings are replaced by a choice, not by a guess
                save_settings(s)
            return self.send(200, {"settings": s, **scan(s["inbox"], s["archive"])})
        if path == "/api/merge":
            return self.send(200, merge_request(s, body))
        if path == "/api/ai-choice":
            return self.send(200, save_ai_choice(body))
        if path == "/api/move-up":
            return self.send(200, move_up(s["inbox"], str(body.get("file") or "")))
        if path == "/api/open":
            what = body.get("what")
            target = {"viewer": resolve(s["archive"]) / "viewer.html", "archive": resolve(s["archive"]), "inbox": resolve(s["inbox"])}.get(what)
            if not target or not target.exists():
                return self.send(200, {"ok": False, "error": "Not found yet. Merge first."})
            open_path(target)
            return self.send(200, {"ok": True})
        if path == "/api/stop":
            self.send(200, {"ok": True})
            threading.Thread(target=self.server.shutdown, daemon=True).start()
            return None
        return self.send(404, {"error": "not found"})


def idle_watch(server):
    while True:
        time.sleep(30)
        if time.time() - LAST_SEEN[0] > IDLE_STOP_S and not MERGE_LOCK.locked():
            print("No page open for 30 minutes; stopping.")
            server.shutdown()
            return


class PageServer(ThreadingHTTPServer):
    def server_bind(self):
        """As in http.server, but without looking up the computer's name. Nothing uses it, and on a Mac the lookup can
        take many seconds, in which the page does not open."""
        socketserver.TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address[:2]


def main(argv=None):
    ap = argparse.ArgumentParser(description="Open a local page for merging Message Archive captures.")
    ap.add_argument("--inbox", help="save folder to start with (remembered)")
    ap.add_argument("--archive", help="archive folder to start with (remembered)")
    ap.add_argument("--port", type=int, default=0, help="port on 127.0.0.1 (default: any free port)")
    ap.add_argument("--no-browser", action="store_true", help="print the address instead of opening it")
    args = ap.parse_args(argv)

    settings = load_settings()
    if args.inbox:
        settings["inbox"] = args.inbox
    if args.archive:
        settings["archive"] = args.archive
    if not settings.get("problem"):
        save_settings(settings)

    server = PageServer(("127.0.0.1", args.port), Handler)
    server.key = secrets.token_urlsafe(24)
    server.settings = settings
    url = f"http://127.0.0.1:{server.server_address[1]}/?key={server.key}"
    print("Message Archive merge page:", url, flush=True)
    print("Press Stop on the page, close this window, or press Ctrl+C to stop it.", flush=True)
    threading.Thread(target=idle_watch, args=(server,), daemon=True).start()
    if not args.no_browser:
        webbrowser.open(url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    server.server_close()
    print("Stopped.")
    return 0


PAGE = r"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Message Archive - merge</title>
<style>
:root{color-scheme:light; --ink:#1d2433; --muted:#5b6478; --line:#e3e7ee; --bg:#f6f8fb; --card:#fff; --accent:#257de0; --accent-soft:#e8f1fc; --ok:#1f8a4c; --ok-soft:#e6f4ec; --warn:#9a5b00; --warn-soft:#fdf3e1; --bad:#b42318; --bad-soft:#fdecea; --code:#f2f4f8}
*{box-sizing:border-box}
body{margin:0; font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif; color:var(--ink); background:var(--bg)}
main{max-width:980px; margin:0 auto; padding:24px 20px 60px}
header{display:flex; align-items:center; gap:12px; margin-bottom:16px}
h1{font-size:22px; margin:0}
h2{font-size:16px; margin:0 0 8px}
.sp{flex:1}
.card{background:var(--card); border:1px solid var(--line); border-radius:10px; padding:16px 18px; margin:0 0 14px}
.muted{color:var(--muted)}
.small{font-size:12.5px}
label.field{display:grid; gap:3px; margin:0 0 10px}
label.field span{font-size:12.5px; color:var(--muted); font-weight:600}
input[type=text]{font:inherit; padding:7px 9px; border:1px solid #c9d1dd; border-radius:7px; width:100%}
input[type=text]:focus{outline:2px solid var(--accent-soft); border-color:var(--accent)}
.grid2{display:grid; grid-template-columns:1fr 1fr; gap:12px}
@media (max-width:720px){.grid2{grid-template-columns:1fr}}
button{font:inherit; padding:7px 13px; border-radius:7px; border:1px solid #c9d1dd; background:#fff; color:var(--ink); cursor:pointer}
button:hover{background:#f1f4f9}
button.primary{background:var(--accent); border-color:var(--accent); color:#fff; font-weight:600}
button.primary:hover{background:#1c6cc7}
button:disabled{opacity:.5; cursor:default}
button.sm{padding:3px 9px; font-size:12.5px}
.row{display:flex; gap:8px; flex-wrap:wrap; align-items:center}
.summary{font-size:15px; margin:0 0 10px}
.summary b{font-size:18px}
table{border-collapse:collapse; width:100%}
th,td{text-align:left; padding:7px 8px; border-bottom:1px solid var(--line); vertical-align:top}
th{font-size:12px; color:var(--muted); font-weight:600}
td.num,th.num{text-align:right; font-variant-numeric:tabular-nums}
.conv{font-weight:600}
.file{font-size:12px; color:var(--muted); word-break:break-all}
.pill{display:inline-block; font-size:11.5px; padding:1px 7px; border-radius:20px; background:var(--code); color:var(--muted); white-space:nowrap}
.pill.ok{background:var(--ok-soft); color:var(--ok)}
.pill.warn{background:var(--warn-soft); color:var(--warn)}
.pill.bad{background:var(--bad-soft); color:var(--bad)}
.note{border-radius:8px; padding:9px 12px; margin:8px 0; font-size:13px}
.note.warn{background:var(--warn-soft); color:#5c3800}
.note.ok{background:var(--ok-soft); color:#0f4d2a}
.note.bad{background:var(--bad-soft); color:#7a1710}
.opts label{display:flex; gap:8px; align-items:flex-start; margin:6px 0}
.opts input{margin-top:3px}
details summary{cursor:pointer; color:var(--accent); font-weight:600; margin:6px 0}
pre{background:var(--code); padding:10px; border-radius:7px; font-size:12px; white-space:pre-wrap; word-break:break-all; max-height:260px; overflow:auto}
input[type=number]{font:inherit; padding:3px 7px; border:1px solid #c9d1dd; border-radius:7px; width:90px}
.choose{max-height:300px; overflow:auto}
.stopped{max-width:560px; margin:80px auto; text-align:center}
</style>
</head>
<body>
<main id="app">
<header><h1>Message Archive - merge</h1><span class="sp"></span><button id="stop" title="Stop the local page server">Stop</button></header>

<section class="card">
  <h2>Folders</h2>
  <div class="grid2">
    <label class="field"><span>Save folder (where your captures and zips are)</span><input type="text" id="inbox" spellcheck="false"></label>
    <label class="field"><span>Archive folder (the combined copy and the viewer)</span><input type="text" id="archive" spellcheck="false"></label>
  </div>
  <div class="row"><button id="refresh">Look again</button><button id="open-inbox">Show save folder</button><span class="muted small">Both are remembered for next time.</span></div>
</section>

<section class="card" id="waiting"></section>

<section class="card">
  <h2>Merge</h2>
  <div class="opts">
    <label><input type="checkbox" id="markdown"> <span><b>Write readable transcripts</b> <span class="muted">(a conversation.md per conversation, and two files for AI assistants: all-conversations.md and recent-conversations.md)</span></span></label>
    <label><input type="checkbox" id="move"> <span><b>Delete files from the save folder once they are merged</b> <span class="muted">(each capture and zip is removed only after the archive holds everything in it; leave off to keep them)</span></span></label>
  </div>
  <p class="muted small">Merging adds each waiting capture to the archive once. Overlapping captures never duplicate a message, edits are kept as earlier versions, and nothing in the archive is ever removed. Captures already merged are skipped, so merging again is always safe.</p>
  <div class="row"><button class="primary" id="merge">Merge</button><span id="merge-state" class="muted"></span></div>
  <div id="result"></div>
</section>

<section class="card" id="ai" hidden></section>

<section class="card" id="archive-card"></section>
<p class="muted small">This page runs only on this computer (__HERE__/merge_ui.py) and sends nothing anywhere. It stops when you press Stop, close its Terminal window, or after 30 minutes without the page open.</p>
</main>
<script>
(function(){
const KEY = '__KEY__';
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s == null ? '' : typeof s === 'object' ? JSON.stringify(s) : s).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const nf = (n) => Number(typeof n === 'object' ? 0 : n || 0).toLocaleString();
const api = async (path, body) => {
  const r = await fetch(path, {method:'POST', headers:{'Content-Type':'application/json','X-Key':KEY}, body: JSON.stringify(body || {})});
  if (!r.ok) throw new Error('The page server answered ' + r.status);
  return r.json();
};
const RANGE = {since_last:'since last save', dates:'date range', all:'everything'};
let last = null, drawn = false;
const onScreen = () => ({inbox: $('inbox').value, archive: $('archive').value, ...(drawn ? {markdown: $('markdown').checked, move: $('move').checked} : {})});

function capRow(c, withMove){
  const when = c.first ? (c.first === c.last ? esc(c.first) : `${esc(c.first)} to ${esc(c.last)}`) : '<span class="muted">no messages</span>';
  const zip = c.zips.length ? c.zips.map((z) => z.present ? '<span class="pill ok">zip</span>' : '<span class="pill bad" title="The capture names a zip that is not next to it, so its files cannot be merged">zip missing</span>').join(' ') : '';
  const st = c.status === 'complete' ? '' : ` <span class="pill warn">${esc(c.status)}</span>`;
  const kind = c.kind === 'thread' ? ' <span class="pill">thread</span>' : '';
  const move = withMove ? `<div style="margin-top:6px"><button class="sm" data-move="${esc((c.folder ? c.folder + '/' : '') + c.file)}">Move to the save folder's top level</button></div>` : '';
  return `<tr><td><div class="conv">${esc(c.conversation)}${kind}${st}</div><div class="file">${c.folder ? esc(c.folder) + '/' : ''}${esc(c.file)}</div>${move}</td>
    <td>${esc(c.finished)}<div class="muted small">${esc(RANGE[c.range] || c.range)}</div></td><td>${when}</td>
    <td class="num">${nf(c.messages)}</td><td class="num">${nf(c.replies)}</td><td>${zip}</td></tr>`;
}
function table(rows, withMove){
  return `<table><tr><th>Conversation and file</th><th>Saved</th><th>Messages from / to</th><th class="num">Messages</th><th class="num">Replies</th><th>Files</th></tr>${rows.map((c) => capRow(c, withMove)).join('')}</table>`;
}

// What goes into the files for AI assistants, as ticked on the page. Ticks that are not saved yet stay until the folder changes.
let ai = null;
function takeAi(d){
  if (ai && ai.archive === d.archive && ai.changed) { ai.conversations = d.ai ? d.ai.conversations : []; return; }
  ai = d.ai ? {...d.ai, archive: d.archive, was: {leave_out_direct: d.ai.leave_out_direct, leave_out: d.ai.leave_out, recent_days: d.ai.recent_days}, off: new Set(d.ai.leave_out), changed: false, open: !!(ai && ai.open), said: ai && ai.archive === d.archive && !d.ai.problem ? ai.said : ''} : null;
}
function drawAi(){
  const box = $('ai');
  box.hidden = !ai || !(ai.conversations.length || ai.problem);
  if (box.hidden) { box.innerHTML = ''; return; }
  box.innerHTML = '<h2>Files for AI assistants</h2>'
    + '<p class="muted small">Choose what goes into all-conversations.md and recent-conversations.md. It changes these two files only: every conversation.md and the viewer still hold everything. Saving writes the two files again at once if they are there; if not, the next merge with readable transcripts writes them.</p>'
    + (ai.problem ? `<div class="note bad">The saved choice ${esc(ai.problem)}, so these two files are not written. What is ticked here is not what you chose before: only direct messages and group messages are left out, and the recent file covers 30 days. Untick again what must stay out, then press Save choice.</div>` : '')
    + `<div class="opts"><label><input type="checkbox" id="ai-direct"> <span><b>Leave out all direct messages and group messages</b> <span class="muted">(also new ones, and any conversation whose kind is not known)</span></span></label></div>`
    + `<p>recent-conversations.md covers the last <input type="number" id="ai-days" min="1" max="36500" value="${esc(ai.recent_days)}" aria-label="Number of days"> days before the newest save.</p>`
    + `<details id="ai-list" ${ai.open ? 'open' : ''}><summary id="ai-count"></summary><div class="opts choose">`
    + ai.conversations.map((c) => `<label><input type="checkbox" data-ai="${esc(c.id)}"> <span>${esc(c.label)}</span></label>`).join('')
    + `</div></details><div class="row"><button id="ai-save">Save choice</button><span class="muted" id="ai-said"></span></div>`;
  const ticks = box.querySelectorAll('[data-ai]');
  const show = () => {  // without drawing the section again, which would lose the place in the list and a click on its way
    $('ai-direct').checked = ai.leave_out_direct;
    let n = 0;
    ticks.forEach((b, i) => {
      const direct = ai.leave_out_direct && ai.conversations[i].direct;
      b.disabled = direct;
      b.checked = !direct && !ai.off.has(b.dataset.ai);
      if (b.checked) n++;
    });
    $('ai-count').textContent = `Conversations (${nf(n)} of ${nf(ticks.length)} go in)`;
    $('ai-said').textContent = ai.changed ? 'Not saved yet.' : ai.said;
  };
  show();
  const changed = () => { ai.changed = true; show(); };
  $('ai-list').addEventListener('toggle', () => { ai.open = $('ai-list').open; });
  $('ai-direct').addEventListener('change', () => { ai.leave_out_direct = $('ai-direct').checked; changed(); });
  $('ai-days').addEventListener('input', () => { ai.recent_days = Number($('ai-days').value); changed(); });
  ticks.forEach((b) => b.addEventListener('change', () => { ai.off[b.checked ? 'delete' : 'add'](b.dataset.ai); changed(); }));
  $('ai-save').addEventListener('click', async () => {
    $('ai-save').disabled = true;
    const own = ai, asked = () => ({archive: own.archive, leave_out_direct: own.leave_out_direct, leave_out: [...own.off].sort(), recent_days: own.recent_days});
    const sent = asked();
    try {
      const r = await api('/api/ai-choice', {...sent, was: own.was});
      if (r.ok) {
        own.was = {leave_out_direct: sent.leave_out_direct, leave_out: sent.leave_out, recent_days: sent.recent_days};
        own.changed = JSON.stringify(asked()) !== JSON.stringify(sent);  // the ticks stay live while a save waits for a merge
        own.said = r.written ? 'Saved. The two files were written again.' : 'Saved. The next merge with readable transcripts uses it.';
      } else {
        if (r.stale) { own.changed = false; own.said = ''; }  // the section then shows what is saved now
        alert(r.error);
      }
    } catch (e) { alert(e.message); }
    refresh();
  });
}

function render(d){
  last = d;
  const s = d.settings;
  if (document.activeElement !== $('inbox')) $('inbox').value = s.inbox;
  if (document.activeElement !== $('archive')) $('archive').value = s.archive;
  if (!drawn) { drawn = true; $('markdown').checked = !!s.markdown; $('move').checked = !!s.move; }
  const waiting = d.captures.filter((c) => !c.imported), done = d.captures.filter((c) => c.imported);
  const convs = new Set(waiting.map((c) => c.channel)).size;
  let h = '<h2>Waiting to merge</h2>' + (s.problem ? `<div class="note bad">${esc(s.problem)}</div>` : '')
    + (d.unreadable ? `<div class="note bad">A record of the archive could not be read (${esc(d.unreadable)}). Put that right before you merge. Until then this page cannot tell what is in the archive already.</div>` : '')
    + (d.damaged.length ? `<div class="note warn"><b>A record of the archive is damaged:</b> ${d.damaged.map(esc).join(', ')}. The next merge rebuilds it from the captures that the archive keeps, and keeps the damaged file too.</div>` : '');
  if (!d.inbox_exists) h += `<div class="note bad">The save folder ${esc(d.inbox)} does not exist. Check the path above.</div>`;
  else if (!waiting.length) h += `<p class="summary">Nothing waiting: every capture ${d.skipped.length ? 'that could be read' : 'in the save folder'} is already in the archive.${d.skipped.length ? ` <b>${nf(d.skipped.length)} file${d.skipped.length === 1 ? '' : 's'} could not be read</b> and ${d.skipped.length === 1 ? 'is' : 'are'} not in it; see below.` : ''}</p>`;
  else h += `<p class="summary"><b>${nf(waiting.length)}</b> capture${waiting.length === 1 ? '' : 's'} from <b>${nf(convs)}</b> conversation${convs === 1 ? '' : 's'}.</p>` + table(waiting, false);
  if (done.length) h += `<details><summary>Already merged, still in the save folder (${nf(done.length)})</summary><p class="muted small">The archive has their messages. Merging with "Delete files ... once they are merged" removes each one once the archive also holds every attachment it names; a capture whose zip is missing stays until the zip arrives.</p>${table(done, false)}</details>`;
  if (d.orphan_zips.length) h += `<details><summary>Zips without their capture file (${d.orphan_zips.length})</summary><p class="muted small">Merging needs a zip's capture file next to it. If the capture was merged and deleted, the archive already has these files and the zip can be deleted; if the capture is somewhere else, move it into the save folder.</p><ul>${d.orphan_zips.map((z) => `<li class="file">${esc(z)}</li>`).join('')}</ul></details>`;
  if (d.skipped.length) h += `<details><summary>Files that could not be read (${d.skipped.length})</summary><ul>${d.skipped.map((x) => `<li>${esc(x.file)}: ${esc(x.reason)}</li>`).join('')}</ul></details>`;
  $('waiting').innerHTML = h;
  document.querySelectorAll('[data-move]').forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    const r = await api('/api/move-up', {file: b.dataset.move});
    if (!r.ok) { alert(r.error); b.disabled = false; return; }
    refresh();
  }));
  takeAi(d);
  drawAi();
  const a = d.archive_summary;
  $('archive-card').innerHTML = `<h2>Archive</h2><p>${a.exists ? `<b>${nf(a.conversations)}</b> conversations from <b>${nf(a.captures)}</b> captures, in <span class="file">${esc(d.archive)}</span>` : 'No archive yet. The first merge creates it.'}</p>
    <div class="row"><button class="primary" id="open-viewer" ${a.viewer ? '' : 'disabled'}>Open the viewer</button><button id="open-archive" ${a.exists ? '' : 'disabled'}>Show archive folder</button></div>`;
  $('open-viewer').addEventListener('click', () => openIt('viewer'));
  $('open-archive').addEventListener('click', () => openIt('archive'));
  $('merge').textContent = waiting.length ? `Merge ${nf(waiting.length)} capture${waiting.length === 1 ? '' : 's'}` : 'Merge (rebuild the viewer)';
}

// Only the answer to the newest question is shown. An earlier one can come later, and hold what was true before a save
let looks = 0;
async function refresh(){
  const mine = ++looks;
  try { const d = await api('/api/status', onScreen()); if (mine === looks) render(d); }
  catch (e) { if (mine === looks) $('waiting').innerHTML = `<div class="note bad">${esc(e.message)}</div>`; }
}
async function openIt(what){
  const r = await api('/api/open', {what});
  if (!r.ok) alert(r.error);
}

$('refresh').addEventListener('click', refresh);
$('open-inbox').addEventListener('click', () => openIt('inbox'));
['inbox','archive','markdown','move'].forEach((id) => $(id).addEventListener('change', refresh));
$('merge').addEventListener('click', async () => {
  const btn = $('merge'); btn.disabled = true; $('merge-state').textContent = 'Merging...'; $('result').innerHTML = '';
  try {
    const r = await api('/api/merge', onScreen());
    const conv = {}; (last ? last.captures : []).forEach((c) => { conv[c.file] = c.conversation; });
    const here = (x) => x.not_seen - x.newer;  // the others are in this save, and a newer one that was merged before it no longer found them
    const rows = r.rows.map((x) => `<tr><td><div class="conv">${esc(conv[x.file] || '')}</div><div class="file">${esc(x.file)}</div>${x.not_seen || x.missing ? `<div class="small">${[here(x) ? `${nf(here(x))} earlier message${here(x) === 1 ? '' : 's'} not seen in this save` : '', x.newer ? `${nf(x.newer)} message${x.newer === 1 ? '' : 's'} not seen in a newer save` : '', x.missing ? `${nf(x.missing)} file${x.missing === 1 ? '' : 's'} not here yet` : ''].filter(Boolean).join(', ')}</div>` : ''}</td><td class="num">${nf(x.new)}</td><td class="num">${nf(x.edited)}</td><td class="num">${nf(x.same)}</td><td class="num">${nf(x.files)}</td></tr>`).join('');
    const nothingNew = r.rows.filter((x) => !x.new && !x.edited).length;
    const skipped = r.skipped || [], late = r.late || [], rebuilt = r.rebuilt || [];
    const merged = r.rows.length ? `Done. ${nf(r.rows.length)} capture${r.rows.length === 1 ? '' : 's'} merged.` : late.length ? 'Done. Attachments that arrived late were added.' : skipped.length ? 'Nothing was merged. The viewer was rebuilt.' : 'Done. Nothing new to merge; the viewer was rebuilt.';
    $('result').innerHTML = (r.ok ? `<div class="note ${skipped.length ? 'warn' : 'ok'}">${merged}${nothingNew ? ` ${nothingNew} of them added nothing new (only messages the archive already had).` : ''}${r.removed.length ? ` ${nf(r.removed.length)} merged file${r.removed.length === 1 ? ' was' : 's were'} deleted from the save folder.` : ''}${late.length ? `<ul>${late.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}${r.kept && r.kept.length ? ` ${nf(r.kept.length)} file${r.kept.length === 1 ? '' : 's'} stayed in the save folder:<ul>${r.kept.map((k) => `<li>${esc(k)}</li>`).join('')}</ul>` : ''}</div>` : `<div class="note bad">${esc(r.problem || 'The merge stopped with an error.')} The details are below.</div>`)
      + (r.newer ? `<div class="note warn">${esc(r.newer)}</div>` : '')
      + (rebuilt.length ? `<div class="note warn"><b>Damaged in the archive (${nf(rebuilt.length)}):</b><ul>${rebuilt.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>` : '')
      + (skipped.length ? `<div class="note warn"><b>Skipped (${nf(skipped.length)}):</b><ul>${skipped.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>` : '')
      + (rows ? `<table><tr><th>Conversation and file</th><th class="num">New</th><th class="num">Edited</th><th class="num">Already had</th><th class="num">Files</th></tr>${rows}</table>` : '')
      + `<details><summary>Full merge output</summary><pre>${esc(r.log)}</pre></details>`;
  } catch (e) { $('result').innerHTML = `<div class="note bad">${esc(e.message)}</div>`; }
  btn.disabled = false; $('merge-state').textContent = '';
  refresh();
});
$('stop').addEventListener('click', async () => {
  try { await api('/api/stop'); } catch (e) {}
  document.body.innerHTML = '<div class="stopped"><h1>Stopped</h1><p class="muted">The merge page has stopped. Run it again to merge more captures. You can close this tab.</p></div>';
});
setInterval(() => { api('/api/ping').catch(() => {}); }, 60000);
refresh();
})();
</script>
</body>
</html>
"""

if __name__ == "__main__":
    sys.exit(main())
