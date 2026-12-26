#!/usr/bin/env python3
"""Random merges: whatever order the captures of a workspace arrive in, the archive holds what they held.

    python3 tests/test_merge_random.py

Each run makes up a small workspace from a seed: conversations, replies (some also sent to the channel), edits,
deletions, files shared in several messages, renames. While time passes it captures what a person would see, in
the ways the panel saves, with batch files and attachments. The captures are merged in a random order and in
random groups, some of them twice, and some merges are stopped half way. The archive is then compared with what
the captures held, worked out here, and with an archive made from the same captures in one merge that is never
stopped. SEED=<n> runs one seed, RUNS=<n> runs seeds 1 to n, and TOOL_DIR=<folder> checks another merge.py.
Everything here is made up and lives in temporary folders. Python 3 standard library only; no browser needed.
"""
import contextlib
import io
import json
import os
import random
import re
import shutil
import sys
import tempfile
import unittest
import zipfile
from concurrent.futures import ProcessPoolExecutor
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, os.path.abspath(os.environ.get("TOOL_DIR") or HERE.parent))
import merge  # noqa: E402

# Three things merge.py does not do yet. While one of these is False the runs leave that case out. Set it to True
# (and in the end remove it) when merge.py does it.
# A complete save merged before an older one that had a message it did not find: the message is not flagged.
FLAGS_FROM_LATE_SAVES = False
# A message that shares a file in a save that did not download it is not linked to the copy the archive has.
LINK_SHARES_FROM_LATER_SAVES = False
# A reply also sent to the channel, first merged from a save of its thread and then from an older save of the
# conversation, is filed as a reply only. Only that order is left out.
BROADCAST_STAYS_IN_CHANNEL = False

FIXED = 200  # the seeds 1 to FIXED run every time, and FRESH new ones beside them
FRESH = 6
T = 1748736000  # 1 June 2025, midnight UTC
DAY = 86400
CHANNELS = ("C0AAAAA", "C0BBBBB", "C0CCCCC")
USERS = ("U1", "U2", "U3")
SAVER = "U1"  # one person makes every save, so that flags mean the same however a merge counts people
FIELDS = ("text", "edited", "files", "blocks")  # a change in one of these makes an earlier version
dumps = lambda v: json.dumps(v, sort_keys=True)
iso = lambda t: datetime.fromtimestamp(t, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


class Stopped(BaseException):
    """What a power cut looks like to the merge: nothing may catch it."""


STOP = {"at": None, "n": 0, "root": None}
OPERATIONS = {"open", "os.rename", "os.remove", "os.mkdir", "shutil.copyfile", "shutil.move", "_winapi.CopyFile2"}


def _watch(event, args):
    if STOP["at"] is None or event not in OPERATIONS:
        return
    if event == "open" and not (isinstance(args[1], str) and set(args[1]) & set("wax+")):
        return
    if STOP["root"] not in str(args[0]) and not (len(args) > 1 and STOP["root"] in str(args[1])):
        return
    STOP["n"] += 1
    if STOP["n"] == STOP["at"]:
        STOP["at"] = None
        raise Stopped(event)


# ---------------------------------------------------------------- the workspace and what is captured from it
class World:
    """The truth, as it is at this moment, and the captures made of it."""

    def __init__(self, rng):
        self.rng, self.now, self.n = rng, T, 0
        self.channels = CHANNELS[:rng.randint(2, 3)]
        self.labels = {c: f"#room-{i}" for i, c in enumerate(self.channels)}
        self.names = {u: f"person-{u.lower()}" for u in USERS}
        self.messages = {c: {} for c in self.channels}  # ts -> message, as it is now; a deleted one is taken out
        self.files = {}  # file ID -> (name, bytes)
        self.newest = {}  # channel -> the newest message of the last conversation save
        self.known = {c: set() for c in self.channels}  # the threads a save has read
        self.deliveries = []  # what lands in the save folder together: {"files": {name: bytes}, "captures": [...]}

    def token(self):
        self.n += 1
        return f"w{self.n:04d}z"

    def pause(self):
        self.now += self.rng.choice((60, 3600, 20000, DAY, 3 * DAY))

    def replies(self, c, parent):
        return [m for ts, m in sorted(self.messages[c].items()) if m.get("thread_ts") == parent and ts != parent]

    def shown(self, c, ts):
        """A message as Slack returns it now: one with replies says how many, and when the newest came."""
        m = dict(self.messages[c][ts])
        replies = self.replies(c, ts)
        if replies:
            m.update(thread_ts=ts, reply_count=len(replies), latest_reply=replies[-1]["ts"])
        return m

    def in_channel(self, c):
        return sorted(ts for ts, m in self.messages[c].items() if m.get("thread_ts") in (None, ts) or m.get("subtype") == "thread_broadcast")

    def step(self):
        rng = self.rng
        self.pause()
        c = rng.choice(self.channels)
        msgs = self.messages[c]
        parents = sorted(ts for ts, m in msgs.items() if "thread_ts" not in m)
        what = rng.choices(("post", "reply", "edit", "delete", "share", "rename"), (30, 25, 15, 15, 10, 5))[0]
        ts = f"{self.now}.{self.n:06d}"
        if what == "post" or not msgs:
            msgs[ts] = {"type": "message", "ts": ts, "user": rng.choice(USERS), "text": self.token()}
            if rng.random() < 0.3:
                fid = f"F{len(self.files) + 1:03d}"
                name = f"file-{len(self.files) + 1}.txt"
                self.files[fid] = (name, f"bytes of {fid} ".encode() * rng.randint(1, 50))
                msgs[ts]["files"] = [{"id": fid, "name": name, "size": len(self.files[fid][1])}]
        elif what == "reply" and parents:
            msgs[ts] = {"type": "message", "ts": ts, "user": rng.choice(USERS), "text": self.token(), "thread_ts": rng.choice(parents[-4:])}
            if rng.random() < 0.25:
                msgs[ts]["subtype"] = "thread_broadcast"
        elif what == "edit":
            old = rng.choice(sorted(msgs))
            msgs[old] = dict(msgs[old], text=self.token(), edited={"user": msgs[old]["user"], "ts": f"{self.now}.000000"})
        elif what == "delete":
            free = [t for t in sorted(msgs) if not self.replies(c, t)]  # one with replies stays, as on Slack
            if free:
                del msgs[rng.choice(free)]
        elif what == "share":
            shared = sorted({f["id"] for m in msgs.values() for f in m.get("files", ())})
            if shared:
                fid = rng.choice(shared)
                msgs[ts] = {"type": "message", "ts": ts, "user": rng.choice(USERS), "text": self.token(), "files": [{"id": fid, "name": self.files[fid][0], "size": len(self.files[fid][1])}]}
        elif what == "rename":
            if rng.random() < 0.5:
                self.labels[c] = f"#room-{self.token()}"
            else:
                self.names[rng.choice(USERS)] = f"person-{self.token()}"

    def capture(self, c, zipped):
        """One capture of `c` as it is now: (its file name, the capture, its attachment files)."""
        rng = self.rng
        self.now += 1
        msgs, tops = self.messages[c], self.in_channel(c)
        parents = sorted(ts for ts in msgs if self.replies(c, ts))
        how = rng.choices(("all", "dates", "since", "thread", "limit", "calls", "cancelled"), (25, 15, 25, 12, 10, 7, 6))[0]
        if how == "thread" and not parents or how == "since" and c not in self.newest:
            how = "all"
        status, reason, kind, thread_ts, reread = "complete", None, "conversation", None, "0"
        span = {"mode": "all", "oldest": None, "latest": None}
        held, threads_of = tops, parents
        if how == "dates":
            lo, hi = sorted(rng.uniform(T - DAY, self.now) for _ in range(2))
            span = {"mode": "dates", "oldest": f"{lo:.6f}", "latest": f"{hi:.6f}"}
            held = [ts for ts in tops if lo <= float(ts) <= hi]
            threads_of = [ts for ts in parents if ts in held]
        elif how == "since":
            since = self.newest[c]
            lo = float(since) - rng.choice((0, 1, 5)) * DAY
            span, reread = {"mode": "since_last", "oldest": f"{lo:.6f}", "since": since, "latest": None}, since
            held = [ts for ts in tops if float(ts) >= lo]
            # and some older threads checked again, also ones whose replies have all been deleted since
            threads_of = [ts for ts in sorted({*parents, *self.known[c]}) if ts in msgs and (ts in parents and ts in held or rng.random() < 0.4)]
        elif how == "thread":
            kind, thread_ts = "thread", rng.choice(parents)
            span, held, threads_of = {"mode": "thread", "oldest": None, "latest": None}, [thread_ts], [thread_ts]
        elif how == "limit":
            k = rng.randint(1, 6)
            status, reason = "partial", f"Messages per run limit ({k}) reached; older messages in the range were not saved"
            held = tops[-k:]
            threads_of = [ts for ts in parents if ts in held]
        elif how in ("calls", "cancelled"):
            status, reason = ("partial", "API calls per run limit (800) reached") if how == "calls" else ("cancelled", None)
            held = tops[rng.randint(0, len(tops)):]
            threads_of = [ts for ts in parents if ts in held and rng.random() < 0.5]
        if kind == "conversation" and status != "cancelled" and held:
            self.newest[c] = max(self.newest.get(c, "0"), held[-1])

        cid = f"{len(self.deliveries):04d}{rng.randrange(10000):04d}-{self.n}-{self.now}"
        messages = [self.shown(c, ts) for ts in held if ts in msgs]
        threads = {p: self.replies(c, p) for p in threads_of}
        self.known[c].update(threads)
        listed, attachments, seen = [], {}, set()
        option = rng.choice(("all", "all", "none"))
        archive = io.BytesIO()
        with zipfile.ZipFile(archive, "w") as z:
            z.writestr("README.txt", "about")
            z.writestr("manifest.json", "{}")
            for m in [*messages, *(r for rs in threads.values() for r in rs)]:
                for f in m.get("files", ()):
                    if f["id"] in seen or float(m["ts"]) < float(reread):  # files on messages read again are not listed
                        continue
                    seen.add(f["id"])
                    name, body = self.files[f["id"]]
                    rec = {"file_id": f["id"], "message_ts": m["ts"], "name": name, "size": len(body), "status": "details_only", "downloaded_as": None}
                    if option == "all":
                        if zipped:
                            rec.update(status="downloaded", downloaded_as=f"chatexport-files_a_{c}_{cid[:8]}.zip", zip_entry=f"{f['id']}_{name}")
                            z.writestr(rec["zip_entry"], body)
                        else:
                            rec.update(status="downloaded", downloaded_as=f"chatexport-file_{cid[:8]}_{f['id']}_{name}")
                            attachments[rec["downloaded_as"]] = body
                    listed.append(rec)
        for rec in listed:
            if rec.get("zip_entry"):
                attachments[rec["downloaded_as"]] = archive.getvalue()
        data = {"format": "chat-export-capture", "format_version": 1,
                "capture": {"id": cid, "status": status, "partial_reason": reason, "started_at": iso(self.now), "finished_at": iso(self.now + 0.5),
                            "workspace": {"team_id": "T1"}, "captured_by": {"user_id": SAVER}, "target": {"kind": kind, "channel": c, "thread_ts": thread_ts},
                            "range": span, "options": {"attachments": option}, "counts": {}, "errors": [], "threads_missing": {}},
                "conversation": {"id": c, "name": self.labels[c][1:]},
                "directory": {"users": {u: {"name": self.names[u]} for u in USERS}, "bots": {}, "conversations": {c: {"label": self.labels[c], "type": "channel"}}},
                "messages": messages, "threads": threads, "files": listed}
        return f"chatexport_a_{c}_{self.now}_{cid[:8]}.json", data, attachments

    def save(self):
        """A save of one conversation, or an update of several in one batch file."""
        self.pause()
        batch = self.rng.random() < 0.15
        parts = [self.capture(c, zipped=batch or self.rng.random() < 0.6) for c in (self.rng.sample(self.channels, 2) if batch else [self.rng.choice(self.channels)])]
        captures = [data for _, data, _ in parts]
        if not batch:
            name, data, attachments = parts[0]
            self.deliveries.append({"files": {name: dumps(data).encode(), **attachments}, "captures": captures})
            return
        packed = io.BytesIO()
        with zipfile.ZipFile(packed, "w") as z:
            for name, data, attachments in parts:
                z.writestr(name, dumps(data))
                for other, body in attachments.items():
                    z.writestr(other, body)
            z.writestr("batch.json", "{}")
        self.deliveries.append({"files": {f"chatexport-batch_{self.now}_{len(self.deliveries):08d}.zip": packed.getvalue()}, "captures": captures,
                                "names": [name for name, _, _ in parts]})


# ---------------------------------------------------------------- what the archive must hold
def every(deliveries):
    """Every capture, oldest first."""
    return sorted((d for x in deliveries for d in x["captures"]), key=lambda d: d["capture"]["finished_at"])


def holders(captures):
    """{(channel, ts): [(capture, the message as it holds it, held as part of the conversation)]}, oldest first."""
    held = {}
    for d in captures:
        c, here = d["capture"]["target"]["channel"], {}
        for r in (r for rs in d["threads"].values() for r in rs):
            here[r["ts"]] = (r, False)
        for m in d["messages"]:
            thread_reply = m.get("thread_ts") not in (None, m["ts"]) and m.get("subtype") != "thread_broadcast"
            here[m["ts"]] = (m, d["capture"]["target"]["kind"] == "conversation" and not thread_reply)
        for ts, (m, top) in here.items():
            held.setdefault((c, ts), []).append((d, m, top))
    return held


def is_broadcast(m):
    return m.get("subtype") == "thread_broadcast"


def is_top(had):
    """Whether a message belongs in the conversation itself, not only in a thread."""
    m = had[-1][1]
    return m.get("thread_ts") in (None, m["ts"]) or is_broadcast(m) and any(top for _, _, top in had)


def in_channel(had, place, before=float("inf")):
    """Whether the merges before `before` must have filed a message in the conversation itself: a save of the conversation
    held it, and no newer save that held it was merged earlier than that one."""
    at = [(place[d["capture"]["id"]], d["capture"]["finished_at"], top) for d, _, top in had]
    return any(top and i < before and not any(j < i and newer > when for j, newer, _ in at) for i, when, top in at)


def late_broadcast(had, place, before=float("inf")):
    """The case BROADCAST_STAYS_IN_CHANNEL leaves out: it belongs in the channel, and the order of the merges hid that."""
    return not BROADCAST_STAYS_IN_CHANNEL and is_broadcast(had[-1][1]) and is_top(had) and not in_channel(had, place, before)


def not_found(d, c, ts, had):
    """(by the conversation, by the thread): whether this capture is complete, covers the message and lacks it."""
    cap, span = d["capture"], d["capture"]["range"]
    if cap["status"] != "complete" or cap["target"]["channel"] != c:
        return False, False
    started = datetime.fromisoformat(cap["started_at"].replace("Z", "+00:00")).timestamp()
    by_conversation = (cap["target"]["kind"] == "conversation" and is_top(had) and ts not in {m["ts"] for m in d["messages"]}
                       and float(span["oldest"] or 0) <= float(ts) <= float(span["latest"] or started))
    parent = had[-1][1].get("thread_ts")
    by_thread = parent not in (None, ts) and parent in d["threads"] and ts not in {r["ts"] for r in d["threads"][parent]} and float(ts) <= started
    return by_conversation, by_thread


def flags(captures, held, order):
    """{(channel, ts): (the captures that must flag it, the captures that may)}. `order` is the capture IDs in the
    order they were merged."""
    place = {cid: i for i, cid in enumerate(order)}
    out = {}
    for (c, ts), had in held.items():
        must, may = set(), set()
        for d in captures:
            cap = d["capture"]
            earlier = [x["capture"]["id"] for x, _, _ in had if x["capture"]["finished_at"] < cap["finished_at"]]
            if not earlier or any(x is d for x, _, _ in had):
                continue
            by_conversation, by_thread = not_found(d, c, ts, had)
            if by_conversation or by_thread:
                may.add(cap["id"])
            if (by_conversation if is_top(had) else by_thread) and not late_broadcast(had, place, place[cap["id"]]) \
                    and (FLAGS_FROM_LATE_SAVES or min(place[i] for i in earlier) < place[cap["id"]]):
                must.add(cap["id"])
        out[c, ts] = must, may
    return out


def same(what, got, want):
    if got != want:
        raise AssertionError(f"{what}\n    the archive has: {str(got)[:400]}\n    it should have:  {str(want)[:400]}")


def folders(archive):
    return {p.name.rpartition("_")[2]: p for p in (archive / "conversations").iterdir()}


def records(archive):
    return {c: json.loads((p / "messages.json").read_text(encoding="utf-8")) for c, p in folders(archive).items()}


def check(world, archive, order, seen):
    """Compare an archive with what the captures held."""
    captures = every(world.deliveries)
    held, convs = holders(captures), records(archive)
    want_flags = flags(captures, held, order)
    place = {cid: i for i, cid in enumerate(order)}
    ended = {d["capture"]["id"]: d["capture"]["finished_at"] for d in captures}
    same("the conversations", sorted(convs), sorted({c for c, _ in held} | {d["capture"]["target"]["channel"] for d in captures}))
    same("the messages", sorted((c, ts) for c, conv in convs.items() for ts in conv["messages"]), sorted(held))

    downloads = {}  # (channel, file ID) -> the places in the merge order of the captures that downloaded it
    for d in captures:
        for f in d["files"]:
            if f["downloaded_as"]:
                downloads.setdefault((d["capture"]["target"]["channel"], f["file_id"]), []).append(place[d["capture"]["id"]])
    for c, folder in folders(archive).items():
        on_disk = {p.name: p.read_bytes() for p in (folder / "attachments").glob("*")}
        same(f"the attachments of {c}", on_disk, {f"{fid}_{world.files[fid][0]}": world.files[fid][1] for ch, fid in downloads if ch == c})

    for (c, ts), had in held.items():
        rec, (first, _, _), (last, msg, _) = convs[c]["messages"][ts], had[0], had[-1]
        where = f"message {msg['text']} ({ts} in {c})"
        same(f"{where}: its newest form", rec["msg"], msg)
        texts = {dumps([m.get(k) for k in FIELDS]) for _, m, _ in had}
        now = [dumps([v["msg"].get(k) for k in FIELDS]) for v in [rec, *rec["versions"]]]
        same(f"{where}: it and its earlier versions", sorted(now), sorted(texts))
        for v in rec["versions"]:
            same(f"{where}: a version no capture held", v["msg"] in [m for _, m, _ in had], True)
        same(f"{where}: first and last capture", [rec["first_seen"], rec["first_seen_at"], rec["last_seen"], rec["last_seen_at"]],
             [first["capture"]["id"], first["capture"]["finished_at"], last["capture"]["id"], last["capture"]["finished_at"]])
        if not late_broadcast(had, place):
            same(f"{where}: its kind", rec["kind"], "top" if is_top(had) else "reply")
        if msg.get("thread_ts") not in (None, ts):
            same(f"{where}: its thread", rec["thread_ts"], msg["thread_ts"])
        noted = [n["capture"] for n in rec["not_seen_in"]]
        same(f"{where}: the dates of its flags", [n["at"] for n in rec["not_seen_in"]], [ended.get(cid) for cid in noted])
        must, may = want_flags[c, ts]
        same(f"{where}: flags that are missing, or twice", (sorted(must - set(noted)), len(noted) - len(set(noted))), ([], 0))
        same(f"{where}: flags nothing justifies", sorted(set(noted) - may), [])
        links = rec["local_files"]
        for f in msg.get("files", ()):
            fid = f["id"]
            if (c, fid) in downloads and (LINK_SHARES_FROM_LATER_SAVES or min(place[d["capture"]["id"]] for d, _, _ in had) <= max(downloads[c, fid])):
                same(f"{where}: no link to {fid}", fid in links, True)
                seen["linked"] += 1
        for fid, rel in links.items():
            same(f"{where}: its link to {fid}", (archive / rel).read_bytes() if (archive / rel).is_file() else rel, world.files[fid][1])
        seen["versions"] += len(rec["versions"])
        seen["flags"] += bool(noted)

    for c, folder in folders(archive).items():
        page = (folder / "conversation.md").read_text(encoding="utf-8")
        for (ch, ts), had in held.items():
            if ch != c:
                continue
            current = had[-1][1]["text"]
            same(f"the transcript of {c} holds {current}", current in page, True)
            for old in {m["text"] for _, m, _ in had} - {current}:
                same(f"the transcript of {c} holds the old text {old}", old in page, False)
        # a reply also sent to the channel is in the transcript twice, there and in its thread
        gone = sum(1 + is_broadcast(r["msg"]) for r in convs[c]["messages"].values() if max((n["at"] for n in r["not_seen_in"]), default="") > r["last_seen_at"])
        same(f"the flags in the transcript of {c}", page.count("not seen in a later capture"), gone)

    directory = json.loads((archive / "directory.json").read_text(encoding="utf-8"))
    for group, key, field in (("users", None, "name"), ("conversations", True, "label")):
        names = {}
        for d in captures:
            for who, entry in d["directory"][group].items():
                names.setdefault(who, []).append((d["capture"]["finished_at"], entry[field]))
        for who, had in names.items():
            entry = directory[group][who]
            same(f"the name of {who}", entry["current"][field], had[-1][1])
            same(f"every name of {who}", sorted((n[field], n["first_seen"], n["last_seen"]) for n in entry["names_seen"]),
                 sorted((name, min(a for a, x in had if x == name), max(a for a, x in had if x == name)) for name in {x for _, x in had}))
            if key and who in convs:
                same(f"the label of {who}", convs[who]["label"], had[-1][1])

    raw = {p.name: p.read_bytes() for p in (archive / "raw").rglob("*.json")}
    want = {}
    for x in world.deliveries:
        if "names" in x:
            with zipfile.ZipFile(io.BytesIO(next(iter(x["files"].values())))) as z:
                want.update((name, z.read(name)) for name in x["names"])
        else:
            want.update((name, body) for name, body in x["files"].items() if name.endswith(".json"))
    same("the copies in raw/", sorted(raw), sorted(want))
    same("a copy in raw/ is not the capture", [n for n in raw if raw[n] != want[n]], [])
    runs = json.loads((archive / "history.json").read_text(encoding="utf-8"))["runs"]
    same("the runs in the history", sorted(r["id"] for r in runs), sorted(d["capture"]["id"] for d in captures))


# ---------------------------------------------------------------- two archives of the same captures
def comparable(archive):
    """The archive as data, without what rightly depends on the order of the merges:
      - the order of keys and lists: messages, runs and names are added as they come;
      - when each merge ran (imported_at, exported_at) and the file name a state entry last saw;
      - a version's date, capture and other fields: they are those of the capture that brought that text first;
      - thread_ts of a message that starts a thread: an older capture can show replies that were deleted since.
    While a switch above is False, its flags, file links or kinds are left out too: check() looks at them in each
    archive by itself, except in the order that the switch leaves out."""
    out = {}
    load = lambda name: json.loads((archive / name).read_text(encoding="utf-8"))
    for c, conv in records(archive).items():
        for ts, rec in conv["messages"].items():
            rec["versions"] = sorted(dumps([v["msg"].get(k) for k in FIELDS]) for v in rec["versions"])
            rec["not_seen_in"] = sorted(map(dumps, rec["not_seen_in"]))
            if rec["thread_ts"] == ts:
                rec["thread_ts"] = None
            if not FLAGS_FROM_LATE_SAVES:
                del rec["not_seen_in"]
            if not LINK_SHARES_FROM_LATER_SAVES:
                del rec["local_files"]
            if not BROADCAST_STAYS_IN_CHANNEL and is_broadcast(rec["msg"]):
                del rec["kind"]
                rec.pop("not_seen_in", None)
        out[f"conversations/{c}"] = conv
    directory = load("directory.json")
    for group in ("users", "bots", "conversations"):
        for entry in directory.get(group, {}).values():
            entry["names_seen"] = sorted(map(dumps, entry["names_seen"]))
    out["directory.json"] = directory
    out["history.json"] = {r["id"]: {k: v for k, v in r.items() if k != "imported_at"} for r in load("history.json")["runs"]}
    out["state.json"] = {cid: sorted(done["copies"]) for cid, done in load("state.json")["imported"].items()}
    out["restore-watchlist.json"] = {k: v for k, v in load("restore-watchlist.json").items() if k != "exported_at"}
    for p in sorted(archive.rglob("*")):
        name = p.relative_to(archive).as_posix()
        if not p.is_file():
            continue
        if name.startswith("raw/") or "/attachments/" in name:
            out[name] = p.read_bytes()
        elif name.endswith(".md"):
            text = p.read_text(encoding="utf-8")
            if not FLAGS_FROM_LATE_SAVES or not BROADCAST_STAYS_IN_CHANNEL:
                text = re.sub(r" _\(not seen in a later capture\)_|, not seen in a later capture(?=\)_)|; not seen in a later capture| \(not seen in a later capture\)", "", text)
            if not LINK_SHARES_FROM_LATER_SAVES:
                text = re.sub(r"\[([^\]\n]*)\]\(<attachments/[^>]*>\)", r"\1", text)
                text = re.sub(r"\[file: [^\]\n]*\]", "[file]", text)
            out[name] = text.split("\n")
    return out


def first_difference(got, want, names=("made at random", "made in order"), at=""):
    if isinstance(got, dict) and isinstance(want, dict):
        for k in sorted(set(got) | set(want)):
            if k not in got or k not in want:
                return f"{at}/{k} is only in the archive {names[k in want]}"
            if got[k] != want[k]:
                return first_difference(got[k], want[k], names, f"{at}/{k}")
    if isinstance(got, list) and isinstance(want, list):
        for i, (a, b) in enumerate(zip(got, want)):
            if a != b:
                return first_difference(a, b, names, f"{at} line {i + 1}")
    return f"{at}\n    {names[0]}: {str(got)[:300]}\n    {names[1]}: {str(want)[:300]}"


def kinds_differ(archive, reference):
    """A reply also sent to the channel can be filed differently; the transcripts and files for AI assistants follow."""
    kinds = lambda a: {(c, ts): r["kind"] for c, conv in records(a).items() for ts, r in conv["messages"].items()}
    return kinds(archive) != kinds(reference)


# ---------------------------------------------------------------- one run
def run_merge(inbox, archive, *more):
    out = io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
        code = merge.main(["--inbox", str(inbox), "--archive", str(archive), "--no-viewer", "--markdown", *more])
    if code:
        raise AssertionError(f"a merge ended with {code}:\n{out.getvalue()}")


def fill(inbox, deliveries):
    inbox.mkdir()
    for x in deliveries:
        for name, body in x["files"].items():
            (inbox / name).write_bytes(body)


def run_seed(seed):
    """One random workspace, merged at random. Returns (seed, what differs or None, what the run covered)."""
    rng = random.Random(seed)
    seen = dict.fromkeys(("versions", "flags", "linked", "stops", "removals", "late", "batches", "repeats", "moves"), 0)
    story = []
    tmp = Path(tempfile.mkdtemp(prefix="sb-random-")).resolve()
    try:
        world = World(rng)
        for _ in range(rng.randint(25, 60)):
            world.step()
            if rng.random() < 0.18:
                world.save()
        for _ in range(rng.randint(1, 3)):
            world.save()
        seen["batches"] = sum("names" in x for x in world.deliveries)

        waiting = rng.sample(world.deliveries, len(world.deliveries))
        groups = []
        while waiting:
            k = rng.randint(1, 4)
            groups.append(waiting[:k])
            del waiting[:k]
        for i in range(1, len(groups)):
            if rng.random() < 0.3:  # some are merged twice
                groups[i] = groups[i] + [rng.choice([x for g in groups[:i] for x in g if x not in groups[i]])]
                seen["repeats"] += 1

        archive, order, newest = tmp / "ar", [], ""
        for i, group in enumerate(groups):
            box = tmp / f"in{i}"
            fill(box, group)
            move = ["--move"] if rng.random() < 0.4 else []
            seen["moves"] += bool(move)
            line = f"  merge {i + 1}{' --move' if move else ''}: {', '.join(n for x in group for n in x['files'] if n.endswith('.json') or '-batch_' in n)}"
            for _ in range(2):
                if rng.random() < 0.35:
                    at, root = rng.randint(1, 10 + 12 * len(group)), tmp
                    if move and rng.random() < 0.5:  # the last thing a --move merge does is to empty the save folder
                        at, root = rng.randint(1, 2 * len(group)), box  # nothing else in a merge writes or removes there
                    STOP.update(at=at, n=0, root=str(root))
                    try:
                        run_merge(box, archive, *move)
                    except Stopped as e:
                        seen["stops"] += 1
                        seen["removals"] += root == box and str(e) == "os.remove"  # stopped with the save folder half emptied
                        line += f" (stopped at operation {at}, {e}, then merged again)"
                    finally:
                        STOP["at"] = None
            story.append(line)
            run_merge(box, archive, *move)
            if move and list(box.iterdir()):
                raise AssertionError(f"--move left {sorted(p.name for p in box.iterdir())} in the save folder")
            for d in every(group):
                if d["capture"]["id"] not in order:
                    order.append(d["capture"]["id"])
                    seen["late"] += d["capture"]["finished_at"] < newest
                    newest = max(newest, d["capture"]["finished_at"])
        check(world, archive, order, seen)

        fill(tmp / "ref-in", world.deliveries)
        run_merge(tmp / "ref-in", tmp / "ref")
        check(world, tmp / "ref", [d["capture"]["id"] for d in every(world.deliveries)], dict(seen))
        got, want = comparable(archive), comparable(tmp / "ref")
        if not BROADCAST_STAYS_IN_CHANNEL and kinds_differ(archive, tmp / "ref"):
            got, want = ({k: v for k, v in x.items() if not k.endswith(".md")} for x in (got, want))
        if got != want:
            raise AssertionError("it differs from the archive made by one merge in order of time:\n    " + first_difference(got, want))

        before = comparable(archive)
        links = {(c, ts, fid) for c, conv in records(archive).items() for ts, r in conv["messages"].items() for fid in r["local_files"]}
        fill(tmp / "again", world.deliveries)
        story.append("  then everything once more")
        run_merge(tmp / "again", archive)
        after = comparable(archive)
        if before != after:
            raise AssertionError("merging everything again changed the archive:\n    " + first_difference(after, before, ("after that", "before that")))
        check(world, archive, order, dict(seen))  # flags, links and transcripts, which the comparison above can leave out
        lost = links - {(c, ts, fid) for c, conv in records(archive).items() for ts, r in conv["messages"].items() for fid in r["local_files"]}
        same("merging everything again took links away", sorted(lost), [])
        # with every capture back in the save folder, every message that shares a saved file must end up linked to it
        saved = {(d["capture"]["target"]["channel"], f["file_id"]) for d in every(world.deliveries) for f in d["files"] if f["downloaded_as"]}
        unlinked = [(c, ts, f["id"]) for c, conv in records(archive).items() for ts, r in conv["messages"].items() for f in r["msg"].get("files", ())
                    if (c, f["id"]) in saved and f["id"] not in r["local_files"]]
        same("merging everything again left messages without their file", sorted(unlinked), [])
        return seed, None, seen
    except Exception as e:
        why = str(e) if isinstance(e, AssertionError) else f"{type(e).__name__}: {e}"
        return seed, "\n".join([why, "the merges, in order:", *story]), seen
    finally:
        shutil.rmtree(tmp, True)


def setup_process():
    merge.ZONE = timezone.utc
    os.fsync = lambda f: None  # thousands of files, and merges stopped in ways that do not reach the disk
    sys.addaudithook(_watch)


class Random(unittest.TestCase):
    def test_random_merges(self):
        if os.environ.get("SEED"):
            seeds = [int(os.environ["SEED"])]
        elif os.environ.get("RUNS"):
            seeds = list(range(1, int(os.environ["RUNS"]) + 1))
        else:
            fresh = [random.SystemRandom().randrange(1000, 10 ** 9) for _ in range(FRESH)]
            print(f"seeds 1 to {FIXED}, and new ones: {' '.join(map(str, fresh))} ", end="", file=sys.stderr, flush=True)
            seeds = [*range(1, FIXED + 1), *fresh]
        with ProcessPoolExecutor(min(8, os.cpu_count() or 1, len(seeds)), initializer=setup_process) as pool:
            results = list(pool.map(run_seed, seeds))
        bad = [(seed, why) for seed, why, _ in results if why]
        if bad:
            self.fail(f"{len(bad)} of {len(seeds)} runs differ: seeds {', '.join(str(s) for s, _ in bad)}. "
                      f"The first, run alone with SEED={bad[0][0]}:\n{bad[0][1]}")
        if not os.environ.get("SEED") and not os.environ.get("RUNS"):
            covered = {k: sum(seen[k] for seed, _, seen in results if seed <= FIXED) for k in results[0][2]}
            # the runs must really have done these, or passing would prove nothing
            for k, least in {"versions": 100, "flags": 100, "linked": 100, "stops": 50, "removals": 10, "late": 100, "batches": 20, "repeats": 20, "moves": 50}.items():
                self.assertGreater(covered[k], least, f"{k} in the fixed seeds: {covered}")


if __name__ == "__main__":
    unittest.main(verbosity=2)
