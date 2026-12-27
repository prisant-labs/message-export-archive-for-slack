#!/usr/bin/env python3
"""Checks that no merge can destroy, take or misreport a file.

    python3 tests/test_merge_safety.py

Everything here is made up and lives in temporary folders. The largest check stops a merge at every single
file operation in turn, runs it again with --move, and expects the same archive as a merge that was never
stopped. Python 3 standard library only; no browser needed.
"""
import ast
import contextlib
import copy
import errno
import importlib.util
import io
import json
import os
import random
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import warnings
import zipfile
import zlib
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone, tzinfo
from pathlib import Path
from unittest import mock
from urllib.parse import unquote, urlsplit

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
import auto_merge  # noqa: E402
import merge  # noqa: E402
import merge_ui  # noqa: E402

T = 1764500000
DOC, PIC = b"document " * 300, b"\x89PNG picture " * 300


class Stopped(BaseException):
    """What a power cut looks like to the merge: nothing may catch it."""


STOP = {"at": None, "n": 0, "root": None, "kill": False}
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
        if STOP["kill"]:
            os._exit(77)  # nothing is closed, flushed or tidied up
        STOP["at"] = None
        raise Stopped(event)


sys.addaudithook(_watch)
os.fsync = lambda f: None  # these tests make thousands of files, and stop a merge in ways that do not reach the disk


def earlier(version):
    """merge.py as it was in an earlier version, to make archives with."""
    spec = importlib.util.spec_from_file_location(f"merge_{version}", HERE / "older" / f"merge_{version}.py")
    tool = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(tool)
    return tool


EARLIER = {v: earlier(v) for v in ("1_5_2", "1_5_3")}


def msg(i, text="hi", **more):
    return {"type": "message", "ts": f"{T + i}.000100", "user": "U1", "text": text, **more}


def capture(cid="aaaaaaaa-1", channel="C0AAAAA", messages=None, threads=None, files=None, at="2026-12-01T00:00:00.000Z", mode="all"):
    return {"format": "chat-export-capture", "format_version": 1,
            "capture": {"id": cid, "status": "complete", "started_at": at, "finished_at": at,
                        "target": {"kind": "conversation", "channel": channel, "thread_ts": None},
                        "range": {"mode": mode}, "options": {}, "counts": {}, "errors": []},
            "conversation": {}, "directory": {"users": {"U1": {"name": "ann"}}, "bots": {},
                                              "conversations": {channel: {"label": "#a", "type": "channel"}}},
            "messages": [msg(0)] if messages is None else messages, "threads": threads or {}, "files": files or []}


def by_ann(data):
    """The capture, naming who saved it, as the panel's do: only then can it say that a message is gone."""
    data["capture"].update(workspace={"team_id": "T1"}, captured_by={"user_id": "U1"})
    return data


def loose(cid="aaaaaaaa-1", fid="F1", name="doc.txt", saved_as=None):
    return {"file_id": fid, "name": name, "message_ts": msg(0)["ts"], "downloaded_as": saved_as or f"chatexport-file_{cid[:8]}_{fid}_{name}"}


def zipped(cid="aaaaaaaa-1", channel="C0AAAAA", fid="F2", name="pic.png"):
    return {"file_id": fid, "name": name, "message_ts": msg(0)["ts"], "zip_entry": f"{fid}_{name}",
            "downloaded_as": f"chatexport-files_a_{channel}_{cid[:8]}.zip"}


class Safety(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="sb-safety-")).resolve()  # as the merge sees it: a Mac has its temp folder behind a link
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.inbox, self.archive = self.tmp / "in", self.tmp / "ar"
        self.inbox.mkdir()

    def put(self, data, name=None, folder=None):
        path = (folder or self.inbox) / (name or f"chatexport_a_{data['capture']['id'][:8]}.json")
        path.write_text(json.dumps(data), encoding="utf-8")
        return path

    def put_zip(self, f, body=PIC, folder=None, extra=()):
        path = (folder or self.inbox) / f["downloaded_as"]
        with zipfile.ZipFile(path, "w") as z:
            z.writestr("README.txt", "about")
            z.writestr("manifest.json", "{}")
            z.writestr(f["zip_entry"], body)
            for name, text in extra:
                z.writestr(name, text)
        return path

    def merge(self, *more, inbox=None, archive=None, viewer=False, code=0, tool=None):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            ended = (tool or merge).main(["--inbox", str(inbox or self.inbox), "--archive", str(archive or self.archive), *([] if viewer else ["--no-viewer"]), *more])
        self.assertEqual(ended, code, out.getvalue())
        return out.getvalue()

    def held(self, name, archive=None):
        return [p.read_bytes() for p in (archive or self.archive).rglob(name)]

    def imported(self):
        return set((merge.load_json(self.archive / "state.json", None) or {"imported": {}})["imported"])

    # ------------------------------------------------------------ stopped half way
    def fill(self, inbox):
        """Two saves of one conversation. The second edits a message, misses another, and gives a person a new name. There are both kinds of attachment."""
        inbox.mkdir()
        first = by_ann(capture(messages=[msg(0), msg(1, "before"), msg(2, "deleted later")], files=[loose()]))
        self.put(first, folder=inbox)
        (inbox / loose()["downloaded_as"]).write_bytes(DOC)
        cid = "bbbbbbbb-2"
        second = by_ann(capture(cid, messages=[msg(0), msg(1, "after")], files=[zipped(cid)], at="2026-12-02T00:00:00.000Z"))
        second["directory"]["users"]["U1"]["name"] = "annie"
        self.put(second, folder=inbox)
        self.put_zip(zipped(cid), folder=inbox)
        third = capture("cccccccc-3", "C0BBBBB", files=[zipped("cccccccc-3", "C0BBBBB", "F3")], at="2026-12-03T00:00:00.000Z")
        with zipfile.ZipFile(inbox / "chatexport-batch_20261203-000000_dddddddd.zip", "w") as z:
            z.writestr("chatexport_b_cccccccc.json", json.dumps(third))
            inner = self.put_zip(zipped("cccccccc-3", "C0BBBBB", "F3"), folder=self.tmp)
            z.write(inner, inner.name)
            z.writestr("batch.json", "{}")
            inner.unlink()

    def contents(self, archive):
        return {p.relative_to(archive).as_posix(): p.read_bytes() for d in ("conversations", "raw") for p in sorted((archive / d).rglob("*")) if p.is_file()}

    def test_stopped_anywhere_loses_nothing(self):
        self.fill(self.tmp / "ref-in")
        self.merge("--move", inbox=self.tmp / "ref-in", archive=self.tmp / "ref")
        want = self.contents(self.tmp / "ref")
        self.assertEqual([p.name for p in (self.tmp / "ref-in").iterdir()], [], "a merge that was not stopped empties the save folder")
        stops = 0
        for at in range(1, 400):
            box = self.tmp / f"stop{at}"
            box.mkdir()
            self.fill(box / "in")
            STOP.update(at=at, n=0, root=str(box))
            try:
                self.merge("--move", inbox=box / "in", archive=box / "ar")
            except Stopped as e:
                stops, why = stops + 1, str(e)
            else:
                break  # it got to the end before the stop
            finally:
                STOP["at"] = None
            self.merge("--move", inbox=box / "in", archive=box / "ar")
            self.assertEqual(self.contents(box / "ar"), want, f"stopped at operation {at} ({why})")
            self.assertEqual([p.name for p in (box / "in").iterdir()], [], f"stopped at operation {at} ({why})")
            shutil.rmtree(box)
        self.assertGreater(stops, 25, "the check must really have stopped the merge many times")
        print(f"stopped at {stops} different operations ", end="", file=sys.stderr)

    def test_killed_anywhere_loses_nothing(self):
        """The same with a merge in its own process that dies on the spot, with the transcripts and the viewer."""
        self.fill(self.tmp / "ref-in")
        run = lambda box, at: subprocess.run([sys.executable, __file__, "--die-at", str(at), str(box)], capture_output=True, text=True)
        shutil.copytree(self.tmp / "ref-in", self.tmp / "ref" / "in")
        self.assertEqual(run(self.tmp / "ref", 0).returncode, 0)
        want = self.contents(self.tmp / "ref" / "ar")

        def one(at):
            box = self.tmp / f"kill{at}"
            shutil.copytree(self.tmp / "ref-in", box / "in")
            died = run(box, at).returncode
            again = run(box, 0)
            out = (at, died, again.returncode, again.stderr, self.contents(box / "ar") == want, sorted(p.name for p in (box / "in").iterdir()),
                   (box / "ar" / "viewer.html").exists(), [p.name for p in (box / "ar").rglob("*.part")])
            shutil.rmtree(box, ignore_errors=True)
            return out
        with ThreadPoolExecutor(8) as pool:
            results = list(pool.map(one, range(3, 120, 5)))
        self.assertGreater(sum(r[1] == 77 for r in results), 12, "the merge must really have been killed many times")
        for at, died, code, err, same, left, viewer, parts in results:
            self.assertIn(died, (0, 77), f"operation {at}")
            self.assertEqual((code, same, left, viewer, parts), (0, True, [], True, []), f"killed at operation {at}: {err}")

    def half(self, name):
        """Make every way of copying write only half of the files whose name holds `name`, then stop."""
        real = {"copyfileobj": shutil.copyfileobj, "copy2": shutil.copy2}

        def copyfileobj(fin, fout, *a):
            if name in str(getattr(fout, "name", "")):
                body = fin.read()
                fout.write(body[:len(body) // 2])
                fout.flush()
                raise Stopped("half a copy")
            return real["copyfileobj"](fin, fout, *a)

        def copy2(src, dst, **k):
            if name in str(src):
                Path(dst).write_bytes(Path(src).read_bytes()[:Path(src).stat().st_size // 2])
                raise Stopped("half a copy")
            return real["copy2"](src, dst, **k)
        shutil.copyfileobj, shutil.copy2 = copyfileobj, copy2
        self.addCleanup(lambda: (setattr(shutil, "copyfileobj", real["copyfileobj"]), setattr(shutil, "copy2", real["copy2"])))
        return lambda: (setattr(shutil, "copyfileobj", real["copyfileobj"]), setattr(shutil, "copy2", real["copy2"]))

    def test_half_a_copy_is_never_taken_for_the_file(self):
        for name, archived, body in (("doc.txt", "F1_doc.txt", DOC), ("pic.png", "F2_pic.png", PIC), ("chatexport_a_", "chatexport_a_aaaaaaaa.json", None)):
            with self.subTest(name):
                shutil.rmtree(self.archive, ignore_errors=True)
                f = zipped()
                path = self.put(capture(files=[loose(), f]))
                (self.inbox / loose()["downloaded_as"]).write_bytes(DOC)
                self.put_zip(f)
                body = body or path.read_bytes()
                restore = self.half(name)
                with contextlib.suppress(Stopped):
                    self.merge("--move")
                    self.fail("the copy was not stopped")
                restore()
                self.merge("--move")
                self.assertEqual(self.held(archived), [body])

    def test_half_a_file_left_by_an_older_version_is_repaired(self):
        path = self.put(capture(files=[loose()]))
        src = self.inbox / loose()["downloaded_as"]
        src.write_bytes(DOC)
        self.merge()
        dest = next(self.archive.rglob("F1_doc.txt"))
        raw = next(self.archive.rglob("raw/*/chatexport_a_*.json"))
        whole = path.read_bytes()
        dest.write_bytes(DOC[:700])
        raw.write_bytes(whole[:300])
        self.merge("--move")
        self.assertEqual((dest.read_bytes(), raw.read_bytes()), (DOC, whole))
        self.assertFalse(src.exists() or path.exists())

    def test_a_different_file_is_not_deleted(self):
        self.put(capture(files=[loose()]))
        src = self.inbox / loose()["downloaded_as"]
        src.write_bytes(DOC)
        self.merge()
        src.write_bytes(DOC[::-1])
        out = self.merge("--move")
        self.assertEqual(src.read_bytes(), DOC[::-1], "the archive holds other bytes, so this copy may be the only one")
        self.assertIn("kept", out)

    def test_a_file_from_a_zip_never_replaces_a_different_smaller_one(self):
        f = zipped()
        self.put(capture(files=[f]))
        self.put_zip(f, b"the first report")
        self.merge("--move")
        cid = "bbbbbbbb-2"
        self.put(capture(cid, files=[zipped(cid)], at="2026-12-02T00:00:00.000Z"))
        path = self.put_zip(zipped(cid), b"quite another report, and a longer one")
        out = self.merge("--move")
        self.assertEqual(self.held("F2_pic.png"), [b"the first report"])
        self.assertIn("kept", out)
        self.assertTrue(path.exists())

    def test_a_file_whose_name_ends_in_part_is_safe(self):
        cid = "bbbbbbbb-2"
        self.put(capture(files=[loose(name="doc.txt.part")]))
        (self.inbox / loose(name="doc.txt.part")["downloaded_as"]).write_bytes(PIC)
        self.merge("--move")
        self.put(capture(cid, files=[loose(cid)], at="2026-12-02T00:00:00.000Z"))
        (self.inbox / loose(cid)["downloaded_as"]).write_bytes(DOC)
        self.merge("--move")
        self.assertEqual((self.held("F1_doc.txt.part"), self.held("F1_doc.txt")), ([PIC], [DOC]))

    def test_a_zip_that_holds_one_name_twice_is_kept(self):
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            f = zipped()
            self.put(capture(files=[f]))
            one = self.put_zip(f, b"first", extra=[(f["zip_entry"], "second")])
            two = self.inbox / "chatexport-batch_1.zip"
            with zipfile.ZipFile(two, "w") as z:
                for text in ("first", "second"):
                    z.writestr("chatexport_b_bbbbbbbb.json", json.dumps(capture("bbbbbbbb-2", "C0BBBBB", messages=[msg(0, text)])))
        for _ in range(2):
            self.merge("--move")
            self.assertTrue(one.exists() and two.exists())

    def test_a_zip_that_cannot_be_read_does_not_stop_the_others(self):
        f = zipped()
        self.put(capture(files=[f]))
        bodies = {}
        batch = self.inbox / "chatexport-batch_1.zip"
        with zipfile.ZipFile(batch, "w") as z:
            z.writestr("chatexport_b_bbbbbbbb.json", json.dumps(capture("bbbbbbbb-2", "C0BBBBB")))
        for path, name in ((self.put_zip(f), f["zip_entry"]), (batch, "chatexport_b_bbbbbbbb.json")):
            for what, (offset, value) in {"needs a password": (6, 1), "packed in an unknown way": (8, 77)}.items():
                body = bytearray(path.read_bytes())
                with zipfile.ZipFile(path) as z:
                    at = z.getinfo(name).header_offset
                central = body.rindex(b"PK\x01\x02")  # the entry listed last
                body[at + offset] = value
                body[central + offset + 2] = value
                bodies[path, what] = bytes(body)
        for (path, what), body in bodies.items():
            with self.subTest(file=path.name, what=what):
                for old in self.inbox.iterdir():
                    old.unlink()
                path.write_bytes(body)
                shutil.rmtree(self.archive, ignore_errors=True)
                self.put(capture(files=[f]))
                self.put(capture("cccccccc-3", "C0CCCCC"))
                self.merge("--move")
                self.assertEqual(self.imported(), {"aaaaaaaa-1", "cccccccc-3"})
                self.assertTrue(path.exists())

    def test_two_captures_with_one_id_are_both_merged(self):
        first, second = capture(), capture(messages=[msg(5, "only in the second")])
        texts = lambda: {r["msg"]["text"] for p in self.archive.rglob("messages.json") for r in merge.load_json(p, {})["messages"].values()}
        for how in ("one after the other", "together", "in a batch"):
            with self.subTest(how):
                shutil.rmtree(self.archive, ignore_errors=True)
                self.put(first)
                if how != "together":
                    self.merge("--move")
                if how == "in a batch":
                    with zipfile.ZipFile(self.inbox / "chatexport-batch_1.zip", "w") as z:
                        z.writestr("chatexport_a_later.json", json.dumps(second))
                else:
                    self.put(second, "chatexport_a_later.json")
                self.merge("--move")
                self.assertEqual(texts(), {"hi", "only in the second"})
                self.assertEqual([p.name for p in self.inbox.iterdir()], [])

    def test_a_link_to_the_only_copy_is_not_taken_for_a_copy(self):
        self.put(capture(files=[loose()]))
        src = self.inbox / loose()["downloaded_as"]
        src.write_bytes(DOC)
        self.merge()
        dest = next(self.archive.rglob("F1_doc.txt"))
        dest.unlink()
        try:
            dest.symlink_to(src)
        except OSError:
            self.skipTest("this account may not make links")
        self.merge("--move")
        self.assertEqual(src.read_bytes(), DOC)

    def test_a_zip_with_something_extra_is_kept(self):
        f = zipped()
        self.put(capture(files=[f]))
        path = self.put_zip(f, extra=[("F9_other.png", "not in the capture")])
        self.assertIn("kept", self.merge("--move"))
        self.assertTrue(path.exists())
        self.assertEqual(self.held("F2_pic.png"), [PIC])

    def test_a_batch_with_something_extra_is_kept(self):
        path = self.inbox / "chatexport-batch_1.zip"
        with zipfile.ZipFile(path, "w") as z:
            z.writestr("chatexport_a_aaaaaaaa.json", json.dumps(capture()))
            z.writestr("renamed.json", json.dumps(capture("bbbbbbbb-2", "C0BBBBB")))
            z.writestr("batch.json", "{}")
        out = self.merge("--move")
        self.assertTrue(path.exists())
        self.assertIn("renamed.json", out)
        self.assertEqual(self.imported(), {"aaaaaaaa-1"})

    # ------------------------------------------------------------ files that are not the tool's
    def test_other_files_in_the_save_folder_are_left_alone(self):
        for i, name in enumerate(("tax-return.pdf", "chatexport-file_99999999_F2_doc.txt", "chatexport_other.json", "../outside.txt", "sub/inside.txt", "..\\outside.txt")):
            for how in ("loose", "zip"):
                with self.subTest(name=name, how=how):
                    victim = self.inbox / name
                    victim.parent.mkdir(exist_ok=True)
                    victim.write_bytes(DOC)
                    f = loose(saved_as=name)
                    if how == "zip":
                        with zipfile.ZipFile(victim, "w") as z:
                            z.writestr("F1_doc.txt", DOC)
                        f["zip_entry"] = "F1_doc.txt"
                    before = victim.read_bytes()
                    self.put(capture(files=[f]))
                    for _ in range(2):
                        self.merge("--move")
                        self.assertTrue(victim.exists() and victim.read_bytes() == before)
                        self.assertEqual(self.held("F1_doc.txt"), [], "nor is it copied")
                    victim.unlink()
                    shutil.rmtree(self.archive)

    def test_nothing_is_written_outside_the_archive(self):
        def bad(change):
            data = capture("bbbbbbbb-2", "C0BBBBB", files=[loose("bbbbbbbb-2")])
            change(data)
            return data
        cases = {
            "channel": lambda d: d["capture"]["target"].update(channel="../../out"),
            "channel with a slash": lambda d: d["capture"]["target"].update(channel="C0/../../out"),
            "channel missing": lambda d: d["capture"]["target"].pop("channel"),
            "date": lambda d: d["capture"].update(finished_at="../../.."),
            "date missing": lambda d: d["capture"].pop("finished_at"),
            "date is a number": lambda d: d["capture"].update(finished_at=5),
            "capture ID": lambda d: d["capture"].update(id=["x"]),
            "file ID": lambda d: d["files"][0].update(file_id="../../../out"),
            "file ID with a backslash": lambda d: d["files"][0].update(file_id="..\\..\\..\\out"),
            "messages are text": lambda d: d.update(messages="abc"),
            "a message is text": lambda d: d.update(messages=["abc"]),
            "a message with a bad time": lambda d: d.update(messages=[dict(msg(0), ts="../x")]),
            "text is a list": lambda d: d.update(messages=[dict(msg(0), text=["x"])]),
            "reactions are a number": lambda d: d.update(messages=[dict(msg(0), reactions=7)]),
            "threads are a list": lambda d: d.update(threads=["x"]),
            "files are text": lambda d: d.update(files="abc"),
            "directory is text": lambda d: d.update(directory="abc"),
            "people are a list": lambda d: d["directory"].update(users=["x"]),
            "no capture at all": lambda d: d.pop("capture"),
            "capture is a list": lambda d: d.update(capture=[]),
            "a message from the far future": lambda d: d.update(messages=[dict(msg(0), ts="999999999999")]),
            "a file in a message has a list for an ID": lambda d: d.update(messages=[dict(msg(0), files=[{"id": []}])]),
        }
        for what, change in cases.items():
            with self.subTest(what):
                shutil.rmtree(self.archive, ignore_errors=True)
                outside = sorted(p.name for p in self.tmp.iterdir())
                self.put(capture())
                wrong = self.put(bad(change), "chatexport_wrong.json")
                body = wrong.read_bytes()
                out = self.merge("--move", "--markdown")
                self.assertEqual(self.imported(), {"aaaaaaaa-1"}, "the good capture still merges, and the bad one does not")
                self.assertIn("skip chatexport_wrong.json", out)
                self.assertEqual(wrong.read_bytes(), body, "a capture that is skipped stays where it is")
                self.assertEqual(sorted(p.name for p in self.tmp.iterdir() if p != self.archive), [n for n in outside if n != "ar"])
                self.assertFalse(merge_ui.scan(self.inbox, self.archive)["captures"], "the merge page does not list it either")
                self.assertEqual([s["file"] for s in merge_ui.scan(self.inbox, self.archive)["skipped"]], ["chatexport_wrong.json"])

    def test_no_damaged_capture_stops_the_others(self):
        """Damage one value at a time, anywhere in a full capture: the good one merges, now and the next time."""
        whole = capture("bbbbbbbb-2", "C0BBBBB", files=[loose("bbbbbbbb-2")], threads={msg(1)["ts"]: [msg(2, thread_ts=msg(1)["ts"])]}, messages=[
            msg(0, files=[{"id": "F1", "name": "doc.txt", "size": 5, "mimetype": "text/plain", "permalink": "https://x.example.com/f"}],
                reactions=[{"name": "tada", "count": 2, "users": ["U1"]}], edited={"user": "U1", "ts": msg(3)["ts"]}),
            msg(1, reply_count=1, latest_reply=msg(2)["ts"], blocks=[{"type": "rich_text"}]),
            {"type": "message", "subtype": "bot_message", "ts": msg(4)["ts"], "bot_id": "B1", "username": "bot", "bot_profile": {"name": "Bot"}, "text": "<@U1> ran"}])
        whole["conversation"] = {"id": "C0BBBBB", "name": "b"}
        whole["capture"].update(range={"mode": "dates", "oldest": msg(0)["ts"], "latest": msg(9)["ts"]}, counts={"messages": 3}, options={"threads": True, "attachments": "all"},
                                workspace={"team_id": "T1"}, captured_by={"user_id": "U1", "name": "ann"})
        whole["directory"].update(bots={"B1": {"name": "Bot"}})

        def places(x, at=()):
            for k, v in (x.items() if isinstance(x, dict) else enumerate(x) if isinstance(x, list) else ()):
                yield at + (k,)
                yield from places(v, at + (k,))
        wrong = [None, [], {}, 5, -1.5, True, "", "x", "\ud800", "999999999999", [None], [[]], {"x": []}, 10 ** 400]
        cases = [(at, v) for at in places(whole) for v in wrong]
        share, shares = (int(x) for x in os.environ.get("DAMAGE", "1/12").split("/"))
        random.Random(7).shuffle(cases)
        for at, value in cases[share - 1::shares]:
            with self.subTest(at="/".join(map(str, at)), value=repr(value)[:20]):
                box = Path(tempfile.mkdtemp(dir=self.tmp))
                (box / "in").mkdir()
                data = copy.deepcopy(whole)
                spot = data
                for k in at[:-1]:
                    spot = spot[k]
                spot[at[-1]] = value
                self.put(data, "chatexport_wrong.json", box / "in")
                self.put(capture("cccccccc-3", "C0CCCCC", at="2026-12-09T00:00:00.000Z"), folder=box / "in")
                for _ in range(2):
                    out = io.StringIO()
                    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
                        self.assertEqual(merge.main(["--inbox", str(box / "in"), "--archive", str(box / "ar"), "--markdown", "--move"]), 0)
                        merge_ui.scan(box / "in", box / "ar")
                    self.assertIn("cccccccc-3", merge.load_json(box / "ar" / "state.json", None)["imported"], out.getvalue())
                    self.assertTrue((box / "ar" / "viewer.html").exists())
                shutil.rmtree(box, ignore_errors=True)

    def test_json_nested_too_deeply_is_skipped(self):
        self.put(capture())
        (self.inbox / "chatexport_deep.json").write_text("[" * 200000 + "]" * 200000, encoding="utf-8")
        self.assertIn("skip chatexport_deep.json", self.merge())
        self.assertEqual(self.imported(), {"aaaaaaaa-1"})

    def test_another_capture_never_replaces_a_saved_one(self):
        self.put(capture())
        self.merge()
        raw = next(self.archive.rglob("raw/*/*.json"))
        before = raw.read_bytes()
        path = self.put(capture("eeeeeeee-9", messages=[msg(0, "not the same")]), raw.name)
        self.assertIn(f"skip {raw.name}", self.merge("--move"))
        self.assertEqual(raw.read_bytes(), before)
        self.assertTrue(path.exists())

    def test_the_merge_page_moves_only_the_captures_own_files(self):
        sub = self.inbox / "sub"
        sub.mkdir()
        self.put(capture(files=[loose(), loose(fid="F8", saved_as="../../secret.txt"), loose(fid="F9", saved_as="notes.txt")]), folder=sub)
        (sub / loose()["downloaded_as"]).write_bytes(DOC)
        (sub / "notes.txt").write_text("mine")
        (self.tmp / "secret.txt").write_text("mine")
        r = merge_ui.move_up(self.inbox, "sub/chatexport_a_aaaaaaaa.json")
        self.assertTrue(r["ok"], r)
        self.assertEqual(sorted(r["moved"]), sorted(["chatexport_a_aaaaaaaa.json", loose()["downloaded_as"]]))
        self.assertTrue((sub / "notes.txt").exists() and (self.tmp / "secret.txt").exists())

    # ------------------------------------------------------------ stopped between two steps, then merged again
    def test_an_older_capture_stopped_anywhere_is_still_compared_with_the_newer_ones(self):
        """The newer ones were merged first, so only this merge can see that a message in the older one was gone by then."""
        reply = msg(6, "a reply deleted later", thread_ts=msg(0)["ts"])
        base = self.tmp / "base"
        (base / "in").mkdir(parents=True)
        for n in (7, 8):
            self.put(by_ann(capture(f"{n * 11111111}-{n}", messages=[msg(0)], threads={msg(0)["ts"]: []}, at=f"2026-12-0{n}T00:00:00.000Z")), folder=base / "in")
        self.merge("--move", inbox=base / "in", archive=base / "ar")
        for n in (2, 3):
            self.put(by_ann(capture(f"{n * 11111111}-{n}", messages=[msg(0), msg(n, "deleted later")], threads={msg(0)["ts"]: [reply]}, at=f"2026-12-0{n}T00:00:00.000Z")), folder=base / "in")
        ref = self.tmp / "ref"
        shutil.copytree(base, ref)
        self.merge("--move", inbox=ref / "in", archive=ref / "ar")
        want = self.outcome(ref / "ar")
        recs = merge.load_json(ref / "ar" / self.RECORDS[3], {})["messages"]
        self.assertEqual([[n["capture"][-1] for n in recs[m["ts"]]["not_seen_in"]] for m in (msg(0), msg(2), msg(3), reply)], [[], ["3", "7", "8"], ["7", "8"], ["7", "8"]])
        for at in range(1, 200):
            box = self.tmp / f"late{at}"
            shutil.copytree(base, box)
            stopped = self.stop_at(at, box, "--move")
            self.merge("--move", inbox=box / "in", archive=box / "ar")
            self.assertEqual((self.outcome(box / "ar"), list((box / "in").iterdir())), (want, []), f"stopped at operation {at}")
            shutil.rmtree(box)
            if not stopped:
                break
        self.assertGreater(at, 15)

    def texts(self):
        return sorted(r["msg"]["text"] for p in self.archive.rglob("messages.json") for r in merge.load_json(p, {})["messages"].values())

    def test_a_second_capture_with_the_same_id_survives_a_stop(self):
        self.put(capture(messages=[msg(0, "first")]), "chatexport_a_one.json")
        self.merge()
        second = self.put(capture(messages=[msg(5, "second")]), "chatexport_a_two.json")
        raw = next(self.archive.rglob("raw/*/*.json")).with_name(second.name)
        raw.write_bytes(second.read_bytes())  # the merge got this far
        self.merge("--move")
        self.assertEqual(self.texts(), ["first", "second"])
        self.assertEqual(list(self.inbox.iterdir()), [])

    def one_id_twice(self, box, how):
        """An archive that holds one capture, and a save folder with another of the same ID and another name."""
        (box / "in").mkdir(parents=True)
        self.put(capture(messages=[msg(0, "first")]), "chatexport_a_one.json", box / "in")
        self.merge("--move", inbox=box / "in", archive=box / "ar")
        second = capture(messages=[msg(5, "second")], at="2026-12-02T00:00:00.000Z")
        if how == "batch":
            with zipfile.ZipFile(box / "in" / "chatexport-batch_1.zip", "w") as z:
                z.writestr("chatexport_a_two.json", json.dumps(second))
        else:
            self.put(second, "chatexport_a_two.json", box / "in")
        if how == "loose, into an old archive":  # before v1.5.3 the state did not say which copies were merged
            state = merge.load_json(box / "ar" / "state.json", {})
            del state["imported"]["aaaaaaaa-1"]["copies"]
            merge.write_json(box / "ar" / "state.json", state)

    def everything(self, archive):
        runs = merge.load_json(archive / "history.json", {})["runs"]
        items = merge.load_json(archive / "restore-watchlist.json", {})["items"]
        return self.contents(archive), [{k: v for k, v in r.items() if k != "imported_at"} for r in runs], items

    def test_a_second_capture_with_one_id_stopped_anywhere(self):
        """The first capture's ID is in the archive already, so the ID says nothing about whether the second was merged."""
        for how in ("loose", "batch", "loose, into an old archive"):
            ref = self.tmp / how / "ref"
            self.one_id_twice(ref, how)
            self.merge("--move", inbox=ref / "in", archive=ref / "ar")
            want, stops = self.everything(ref / "ar"), 0
            self.assertEqual(len(want[1]), 2)
            for at in range(1, 200):
                for move in ("--move", "--markdown"):  # the second merge cleans up, whether or not the first was to
                    box = self.tmp / how / f"stop{at}{move}"
                    self.one_id_twice(box, how)
                    STOP.update(at=at, n=0, root=str(box))
                    try:
                        self.merge(move, inbox=box / "in", archive=box / "ar")
                        stopped = False
                    except Stopped:
                        stopped = True
                    finally:
                        STOP["at"] = None
                    self.merge("--move", inbox=box / "in", archive=box / "ar")
                    got = self.everything(box / "ar")
                    self.assertEqual({k: v for k, v in got[0].items() if ".md" not in k}, want[0], f"{how}, stopped at operation {at}")
                    self.assertEqual(got[1:], want[1:], f"{how}, stopped at operation {at}")
                    self.assertEqual(list((box / "in").iterdir()), [], f"{how}, stopped at operation {at}")
                    shutil.rmtree(box)
                    stops += stopped
                if not stopped:
                    break
            self.assertGreater(stops, 15)

    # ------------------------------------------------------------ archives that an earlier version wrote
    def stop_at(self, at, box, *more, tool=None):
        """Merge the save folder of `box`, and stop at a file operation. False when the merge got to its end first."""
        STOP.update(at=at, n=0, root=str(box))
        try:
            self.merge(*more, inbox=box / "in", archive=box / "ar", tool=tool)
            return False
        except Stopped:
            return True
        finally:
            STOP["at"] = None

    def outcome(self, archive):
        runs = merge.load_json(archive / "history.json", {})["runs"]
        rows = sorted(({k: v for k, v in r.items() if k != "imported_at"} for r in runs), key=lambda r: (r["finished_at"], r.get("raw_path", "")))
        files = {k: v for k, v in self.contents(archive).items() if not k.endswith(".part")}  # 1.5.2 can leave half a file under this name
        for k, v in files.items():
            if k.endswith("/messages.json"):  # an earlier version did not say who had seen a message, and need not be read again for it
                conv = json.loads(v)
                for r in conv["messages"].values():
                    r.pop("seen_by", None)
                files[k] = conv
        return files, rows, merge.load_json(archive / "restore-watchlist.json", {})["items"]

    def two_at_once(self, box):
        """Two captures with one ID that are merged together. The first names an attachment."""
        box.mkdir(parents=True, exist_ok=True)
        f = zipped()
        self.put(by_ann(capture(messages=[msg(0, "first")], files=[f])), "chatexport_a_one.json", box)
        self.put_zip(f, folder=box)
        self.put(by_ann(capture(messages=[msg(5, "second")], at="2026-12-02T00:00:00.000Z", mode="dates")), "chatexport_a_two.json", box)

    def test_an_earlier_version_stopped_anywhere(self):
        """The archive is what 1.5.2 or 1.5.3 left when it was stopped. This version finishes it."""
        for fill in (self.fill, self.two_at_once):
            ref = self.tmp / fill.__name__
            fill(ref / "in") if fill == self.two_at_once else (ref.mkdir(), fill(ref / "in"))
            self.merge("--move", inbox=ref / "in", archive=ref / "ar")
            want = self.outcome(ref / "ar")
            for version, tool in EARLIER.items():
                stops = 0
                for at in range(1, 400):
                    box = self.tmp / f"{fill.__name__}{version}{at}"
                    box.mkdir()
                    fill(box / "in")
                    stopped = self.stop_at(at, box, "--move", tool=tool)
                    self.merge("--move", inbox=box / "in", archive=box / "ar")
                    for got, right, what in zip(self.outcome(box / "ar"), want, ("files", "history", "restore file")):
                        self.assertEqual(got, right, f"{what}: {fill.__name__}, {version} stopped at operation {at}")
                    self.assertEqual(list((box / "in").iterdir()), [], f"{fill.__name__}, {version} stopped at operation {at}")
                    shutil.rmtree(box)
                    stops += stopped
                    if not stopped:
                        break  # and this archive was finished by the earlier version
                self.assertGreater(stops, 12)

    def test_an_upgrade_stopped_anywhere(self):
        """An earlier version merged everything. This version is stopped while it takes the archive over."""
        for version, tool in EARLIER.items():
            old = self.tmp / f"old{version}"
            self.two_at_once(old / "in")
            self.merge("--move", inbox=old / "in", archive=old / "ar", tool=tool)
            self.put(capture("bbbbbbbb-2", messages=[msg(9, "third")], at="2026-12-03T00:00:00.000Z"), folder=old / "in")
            ref = self.tmp / f"ref{version}"
            shutil.copytree(old, ref)
            self.merge("--move", inbox=ref / "in", archive=ref / "ar")
            want = self.outcome(ref / "ar")
            self.assertEqual([r["raw_path"][-8:-5] for r in want[1]], ["one", "two", "bbb"])
            for at in range(1, 200):
                box = self.tmp / f"up{version}{at}"
                shutil.copytree(old, box)
                stopped = self.stop_at(at, box, "--move")
                self.merge("--move", inbox=box / "in", archive=box / "ar")
                self.assertEqual(self.outcome(box / "ar"), want, f"{version}, stopped at operation {at}")
                self.assertEqual(list((box / "in").iterdir()), [])
                shutil.rmtree(box)
                if not stopped:
                    break
            self.assertGreater(at, 10)

    def test_a_short_copy_that_another_capture_replaces(self):
        """1.5.2 could leave half a copy and count the capture as merged. Another capture of that ID and name takes its place."""
        first, second = capture(messages=[msg(0, "first")]), capture(messages=[msg(5, "second")], at="2026-12-02T00:00:00.000Z")
        same = len(os.path.commonprefix([json.dumps(first), json.dumps(second)]))
        self.assertGreater(same, 60)
        for version, tool in {**EARLIER, "this": merge}.items():
            for at in range(1, 200):
                box = self.tmp / f"{version}{at}"
                (box / "in").mkdir(parents=True)
                self.put(first, folder=box / "in")
                self.merge("--move", inbox=box / "in", archive=box / "ar", tool=tool)
                raw = next((box / "ar" / "raw").rglob("*.json"))
                raw.write_bytes(raw.read_bytes()[:same])
                self.put(second, folder=box / "in")
                stopped = self.stop_at(at, box, "--move")
                self.merge("--move", inbox=box / "in", archive=box / "ar")
                texts = {r["msg"]["text"] for p in (box / "ar").rglob("messages.json") for r in merge.load_json(p, {})["messages"].values()}
                self.assertEqual((texts, list((box / "in").iterdir())), ({"first", "second"}, []), f"{version}, stopped at operation {at}")
                rows = self.outcome(box / "ar")[1]
                self.assertEqual([r["finished_at"][:10] for r in rows if r.get("raw_path")], ["2026-12-02"], f"{version}, stopped at operation {at}")
                shutil.rmtree(box)
                if not stopped:
                    break
            self.assertGreater(at, 8)

    def reads_of_raw(self):
        """Count which copies in the archive are read from now on."""
        seen = []

        def fake(path, mode="r", *a, **k):
            if "raw" in Path(path).parts and not set(mode) & set("wa+"):
                seen.append(Path(path).name)
            return open(path, mode, *a, **k)
        merge.open = fake
        self.addCleanup(lambda: merge.__dict__.pop("open", None))
        return seen

    def test_a_copy_that_no_record_names_is_merged(self):
        for version, tool in EARLIER.items():
            with self.subTest(version):
                shutil.rmtree(self.archive, ignore_errors=True)
                self.two_at_once(self.inbox)
                self.merge("--move", tool=tool)
                if version == "1_5_3":  # what an earlier build of it left
                    state = merge.load_json(self.archive / "state.json", {})
                    del state["imported"]["aaaaaaaa-1"]["copies"]
                    merge.write_json(self.archive / "state.json", state)
                self.assertEqual(len(merge.load_json(self.archive / "history.json", {})["runs"]), 1)
                copies = self.contents(self.archive)
                out = self.merge("--move")
                self.assertNotIn("not here yet", out, "its attachment is in the archive")
                self.assertEqual(len(self.outcome(self.archive)[1]), 2)
                self.assertEqual({k: v for k, v in self.contents(self.archive).items() if k.startswith("raw/")}, {k: v for k, v in copies.items() if k.startswith("raw/")})
                seen = self.reads_of_raw()
                self.assertNotIn("  + ", self.merge("--move"))
                self.assertEqual(seen, [], "the next merge has no need to read them")
                merge.__dict__.pop("open", None)

    def test_a_copy_left_by_a_merge_that_never_went_on_is_merged(self):
        path = self.put(capture(messages=[msg(0, "only here")]))
        raw = self.archive / "raw" / "2026-12" / path.name
        raw.parent.mkdir(parents=True)
        path.replace(raw)
        self.put(capture("bbbbbbbb-2", "C0BBBBB"))
        (raw.parent / "chatexport_half.json").write_text("{half", encoding="utf-8")
        (raw.parent / "chatexport_other.json").write_text("{}", encoding="utf-8")
        out = self.merge("--move")
        self.assertEqual(self.texts(), ["hi", "only here"])
        self.assertIn("chatexport_half.json", out, "a copy that cannot be used is named")
        self.assertEqual(sorted(p.name for p in raw.parent.iterdir()), sorted([raw.name, "chatexport_bbbbbbbb.json".replace("t_b", "t_a_b"), "chatexport_half.json", "chatexport_other.json"]))

    def test_a_copy_under_a_second_name_is_read_once(self):
        path = self.put(capture())
        self.merge()
        raw = next(self.archive.rglob("raw/*/*.json"))
        raw.with_name("chatexport_a_again.json").write_bytes(raw.read_bytes())
        self.assertNotIn("  + ", self.merge())
        seen = self.reads_of_raw()
        path.unlink()
        self.assertNotIn("  + ", self.merge())
        self.assertEqual((seen, len(self.outcome(self.archive)[1])), ([], 1))

    def test_a_copy_kept_under_another_name_makes_no_second_copy(self):
        self.put(capture())
        self.merge("--move")
        self.put(capture(), "chatexport_a_aaaaaaaa (1).json")
        self.merge("--move")
        self.assertEqual((len(list(self.archive.rglob("raw/*/*.json"))), list(self.inbox.iterdir())), (1, []))

    def test_a_file_renamed_after_a_stop_is_one_run(self):
        for part in ("directory.json", "history.json", "state.json"):
            with self.subTest(part):
                shutil.rmtree(self.archive, ignore_errors=True)
                path = self.put(capture())
                end = self.refuse(part)
                self.merge("--move", code=1)
                end()
                path.rename(path.with_name("chatexport_a_renamed.json"))
                self.merge("--move")
                self.assertEqual((len(self.outcome(self.archive)[1]), self.texts(), list(self.inbox.iterdir())), (1, ["hi"], []))
                self.merge()
                self.assertEqual((len(self.outcome(self.archive)[1]), self.imported()), (1, {"aaaaaaaa-1"}))

    def test_a_file_renamed_after_its_copy_was_lost_is_one_run(self):
        for damage in (lambda raw: raw.unlink(), lambda raw: raw.write_text("{half", encoding="utf-8")):
            shutil.rmtree(self.archive, ignore_errors=True)
            self.put(capture())
            self.merge("--move")
            damage(next(self.archive.rglob("raw/*/*.json")))
            self.put(capture(), "chatexport_a_renamed.json")
            self.merge("--move")
            self.assertEqual((len(self.outcome(self.archive)[1]), list(self.inbox.iterdir())), (1, []))

    def test_a_file_with_the_same_length_and_checksum_is_not_the_same_file(self):
        other = bytearray(PIC)
        for i, bit in enumerate("100000100110000010001110110110111"):  # adding this pattern leaves a CRC-32 as it was
            other[i // 8] ^= int(bit) << i % 8
        other = bytes(other)
        self.assertEqual((len(other), zlib.crc32(other), other == PIC), (len(PIC), zlib.crc32(PIC), False))
        for how in ("zip", "batch"):
            with self.subTest(how):
                shutil.rmtree(self.archive, ignore_errors=True)
                self.put(capture(files=[zipped()]))
                self.put_zip(zipped())
                self.merge("--move")
                f = zipped("bbbbbbbb-2")
                second = capture("bbbbbbbb-2", files=[f], at="2026-12-02T00:00:00.000Z")
                if how == "zip":
                    self.put(second)
                    path = self.put_zip(f, other)
                else:
                    path = self.inbox / "chatexport-batch_1.zip"
                    inner = self.put_zip(f, other, folder=self.tmp)
                    with zipfile.ZipFile(path, "w") as z:
                        z.writestr("chatexport_a_bbbbbbbb.json", json.dumps(second))
                        z.write(inner, inner.name)
                self.assertIn("kept", self.merge("--move"))
                self.assertTrue(path.exists(), "the only copy of that file")
                self.assertEqual(self.held("F2_pic.png"), [PIC])
                for p in self.inbox.iterdir():
                    p.unlink()

    # ------------------------------------------------------------ records that are not in the expected form
    WRONG = [None, [], {}, 5, -1.5, True, "", "x", [None], [[]], [5, 6], ["x", "y"], {"x": []}, {"x": {"last": 5}}, {"x": None}]

    def with_bad_record(self, name, change):
        """Merge, change a record, and merge something else. Nothing may stop that merge, and its own work must be right."""
        shutil.rmtree(self.archive, ignore_errors=True)
        for p in self.inbox.iterdir():
            p.unlink()
        r = msg(1, thread_ts=msg(0)["ts"])
        self.put(capture(messages=[msg(0, reply_count=1, latest_reply=r["ts"], thread_ts=msg(0)["ts"])], threads={msg(0)["ts"]: [r]}))
        self.merge("--move")
        data = merge.load_json(self.archive / name, {})
        data = change(data) or data
        (self.archive / name).write_text(json.dumps(data), encoding="utf-8")
        self.put(capture("cccccccc-3", "C0CCCCC", at="2026-12-09T00:00:00.000Z"))
        self.put(capture("dddddddd-4", messages=[msg(7)], at="2026-12-10T00:00:00.000Z"))
        self.assertTrue(merge_ui.scan(self.inbox, self.archive)["captures"])
        self.assertTrue(auto_merge.work_waiting(self.inbox, self.archive)[0])
        for _ in range(2):
            self.merge("--move", "--markdown", viewer=True)
            self.assertEqual(list(self.inbox.iterdir()), [])
            self.assertTrue((self.archive / "viewer.html").exists())
            items = {i["channel"]: i for i in merge.load_json(self.archive / "restore-watchlist.json", {})["items"]}
            self.assertEqual(sorted(items), ["C0AAAAA", "C0CCCCC"])
            self.assertEqual(items["C0CCCCC"]["saved"], [["0", msg(0)["ts"]]])

    def test_a_bad_record_never_stops_a_merge(self):
        def put_at(*at):
            def change(value):
                def apply(data):
                    spot = data
                    for k in at[:-1]:
                        spot = spot[k] if not isinstance(spot, dict) else spot.setdefault(k, {})
                    if isinstance(at[-1], int) and at[-1] == len(spot):
                        spot.append(value)
                    else:
                        spot[at[-1]] = value
                return apply
            return change
        cid = "aaaaaaaa-1"
        run = lambda *k: ("history.json", ("runs", 0) + k)
        places = [("history.json", ("runs",)), run(), ("history.json", ("runs", 1)),
                  *(run(k) for k in ("id", "status", "partial_reason", "started_at", "finished_at", "duration_ms", "workspace", "captured_by", "target", "range", "options", "counts", "errors",
                                     "threads_missing", "saved", "threads_read", "file", "raw_path", "label", "msg_min_ts", "imported_at")),
                  run("workspace", "team_id"), run("captured_by", "user_id"), run("target", "channel"), run("target", "kind"), run("range", "mode"), run("range", "oldest"), run("range", "since"),
                  run("options", "attachments"),
                  ("state.json", ("imported",)), ("state.json", ("imported", cid)), ("state.json", ("imported", cid, "copies")), ("state.json", ("imported", "other")),
                  *(("directory.json", k) for k in (("users",), ("bots",), ("conversations",), ("users", "U1"), ("users", "U1", "current"), ("users", "U1", "names_seen"), ("users", "U1", "names_seen", 0),
                                                    ("users", "U1", "names_seen", 0, "first_seen"), ("users", "U1", "current", "as_of"), ("users", "U1", "current", "name"), ("conversations", "C0AAAAA")))]
        def every_value(*at):
            """The good run, and a copy of it for each wrong value."""
            def apply(data):
                for value in self.WRONG:
                    data["runs"].append(copy.deepcopy(data["runs"][0]))
                    put_at("runs", len(data["runs"]) - 1, *at)(value)(data)
            return apply
        few = [5, "x", [None], {"x": [5]}]
        for name, at in places:
            if at[:2] == ("runs", 0):
                with self.subTest(name, at="/".join(map(str, at)), value="each"):
                    self.with_bad_record(name, every_value(*at[2:]) if at[2:] else lambda data: data["runs"].extend(self.WRONG))
            for value in few[:2] if at[:2] == ("runs", 0) else few:
                with self.subTest(name, at="/".join(map(str, at)), value=repr(value)):
                    self.with_bad_record(name, put_at(*at)(value))
        for name in ("history.json", "state.json", "directory.json"):
            for value in few:
                with self.subTest(name, value=repr(value)):
                    self.with_bad_record(name, lambda data, value=value: value if value is not None else None)

    def test_a_message_that_1_5_2_let_through_never_stops_a_merge(self):
        for change in ({"reactions": 7}, {"files": "x"}, {"text": ["x"]}, {"files": [{"id": []}]}, {"ts": "x"}, {"thread_ts": 5}, {"bot_profile": "x"}, {"username": {}}):
            with self.subTest(change):
                shutil.rmtree(self.archive, ignore_errors=True)
                self.put(capture(messages=[msg(0, "good"), {**msg(1, "odd"), **change}]))
                self.merge("--move", tool=EARLIER["1_5_2"])
                saved = self.contents(self.archive)
                self.put(capture("bbbbbbbb-2", "C0BBBBB"))
                out = self.merge("--move", "--markdown", viewer=True)
                self.assertIn("1 message in a_C0AAAAA not shown", out)
                self.assertEqual(list(self.inbox.iterdir()), [])
                self.assertEqual({i["channel"] for i in merge.load_json(self.archive / "restore-watchlist.json", {})["items"]}, {"C0AAAAA", "C0BBBBB"})
                name = "conversations/a_C0AAAAA/messages.json"
                self.assertEqual(self.contents(self.archive)[name], saved[name], "the message stays in the archive")

    def test_a_thread_that_1_5_2_let_through_stops_no_older_save(self):
        self.put(by_ann(capture(messages=[msg(0, thread_ts=[])], at="2026-12-05T00:00:00.000Z")))
        self.merge("--move", tool=EARLIER["1_5_2"])
        self.put(by_ann(capture("bbbbbbbb-2", messages=[msg(0), msg(1, "only here")], at="2026-12-02T00:00:00.000Z")))
        self.assertIn("  + chatexport_a_bbbbbbbb.json", self.merge("--move"))
        self.assertEqual(list(self.inbox.iterdir()), [])
        self.assertEqual(self.texts(), ["hi", "only here"])

    # ------------------------------------------------------------ records that are damaged
    RECORDS = ("state.json", "history.json", "directory.json", "conversations/a_C0AAAAA/messages.json")
    DAMAGE = {"empty": lambda body: b"", "cut off": lambda body: body[:len(body) // 2], "garbled": lambda body: body[:40] + b"\0" * 40 + body[80:], "null": lambda body: b"null",
              "a list": lambda body: b"[5]", "without its parts": lambda body: b'{"x": {}}'}

    def an_archive(self, box):
        """Three captures of two conversations, merged and tidied: edits, a message not seen again, and both kinds of attachment."""
        box.mkdir(parents=True, exist_ok=True)
        self.fill(box / "in")
        self.merge("--move", inbox=box / "in", archive=box / "ar")
        return box / "ar"

    def whole(self, archive):
        """All that the archive says, without the damaged files it keeps, the transcripts and the times at which it was merged."""
        files, rows, items = self.outcome(archive)
        for k in files:
            if k.endswith("/messages.json"):
                files[k] = merge.load_json(archive / k, {})
        state = merge.load_json(archive / "state.json", {})
        return ({k: v for k, v in files.items() if ".damaged-" not in k and not k.endswith(".md")}, rows, items, merge.load_json(archive / "directory.json", {}),
                {**state, "imported": {cid: done["copies"] for cid, done in state["imported"].items()}})

    def kept(self, archive):
        """The damaged files that were set aside: {name of the record: [what each holds]}."""
        out = {}
        for p in sorted(archive.rglob("*.damaged-*")):
            out.setdefault(p.relative_to(archive).as_posix().rpartition(".damaged-")[0], []).append(p.read_bytes())
        return out

    def test_a_damaged_record_is_rebuilt(self):
        base = self.an_archive(self.tmp / "base")
        want, words = self.whole(base), {"state.json": "the history", "history.json": "3 saved captures", "directory.json": "3 saved captures", self.RECORDS[3]: "2 saved captures"}
        for name in self.RECORDS:
            for how, damage in self.DAMAGE.items():
                with self.subTest(name, how=how):
                    shutil.rmtree(self.archive, ignore_errors=True)
                    shutil.copytree(base, self.archive)
                    bad = damage((self.archive / name).read_bytes())
                    (self.archive / name).write_bytes(bad)
                    out = self.merge("--move")
                    self.assertEqual(self.whole(self.archive), want)
                    self.assertEqual(self.kept(self.archive), {name: [bad]})
                    self.assertIn(f"was damaged. It was rebuilt from {words[name]}; the damaged file is kept as {name}.damaged-1.", out)
                    self.assertNotIn("  + ", out, "nothing new was merged")
                    self.assertNotIn("damaged", self.merge("--move"))
        # the next damaged file never takes the place of the one before
        (self.archive / name).write_bytes(b"{again")
        self.assertIn(f"kept as {name}.damaged-2.", self.merge("--move"))
        self.assertEqual((self.whole(self.archive), self.kept(self.archive)), (want, {name: [bad, b"{again"]}))
        self.assertIn("The record of #a was damaged.", self.merge_after(name, b"{again"))
        self.assertEqual(len(self.kept(self.archive)[name]), 2, "the same damaged file is kept once")

    def merge_after(self, name, body):
        (self.archive / name).write_bytes(body)
        return self.merge("--move")

    def test_a_damaged_record_stopped_anywhere(self):
        """The rebuilding is stopped at each file operation, and goes on at the next merge, also when nothing new is waiting."""
        base = self.an_archive(self.tmp / "base")
        new = by_ann(capture("eeeeeeee-5", messages=[msg(1, "after"), msg(8, "newest")], at="2026-12-05T00:00:00.000Z"))
        for waiting, cases in ((True, [self.RECORDS[3:], self.RECORDS]), (False, [[n] for n in self.RECORDS])):
            want = self.tmp / f"want{waiting}"
            shutil.copytree(base.parent, want)
            if waiting:
                self.put(new, folder=want / "in")
            self.merge("--move", inbox=want / "in", archive=want / "ar")
            want = self.whole(want / "ar")
            for names in cases:
                stops = 0
                for at in range(1, 400):
                    box = self.tmp / f"box{at}"
                    shutil.copytree(base.parent, box)
                    bad = {}
                    for name in names:
                        bad[name] = [(box / "ar" / name).read_bytes()[:-30]]
                        (box / "ar" / name).write_bytes(bad[name][0])
                    if waiting:
                        self.put(new, folder=box / "in")
                    stopped = self.stop_at(at, box, "--move")
                    where = f"{names}, stopped at operation {at}"
                    if stopped and not waiting and self.whole_or_none(box / "ar") != want:
                        self.assertTrue(any(auto_merge.work_waiting(box / "in", box / "ar")), f"automatic merging does not go on: {where}")
                    self.merge("--move", inbox=box / "in", archive=box / "ar")
                    self.assertEqual(self.whole(box / "ar"), want, where)
                    self.assertEqual((self.kept(box / "ar"), list((box / "in").iterdir())), (bad, []), where)
                    shutil.rmtree(box)
                    stops += stopped
                    if not stopped:
                        break
                self.assertGreater(stops, 8, names)

    def test_a_damaged_record_is_rebuilt_while_the_originals_wait(self):
        """Without --move the captures are still in the save folder. They are not new because the archive reads its own copies again."""
        self.inbox.rmdir()
        self.fill(self.inbox)
        self.merge()
        want, before = self.whole(self.archive), sorted(self.inbox.iterdir())
        for name in self.RECORDS:
            with self.subTest(name):
                (self.archive / name).write_bytes(b"")
                out = self.merge()
                self.assertRegex(out, "[23] capture files, 0 new")
                self.assertNotIn("  + ", out)
                self.assertEqual((self.whole(self.archive), sorted(self.inbox.iterdir())), (want, before))
                self.assertFalse(any(done.get("duplicates") for done in merge.load_json(self.archive / "state.json", {})["imported"].values()))
        self.merge("--move")
        self.assertEqual((self.whole(self.archive), list(self.inbox.iterdir())), (want, []))

    def test_a_rebuild_takes_the_captures_in_the_order_they_were_made(self):
        """Only the original of the first capture is still good, and the archive has the others. In any other order an earlier version
        of the card would be lost, and with it that a message was not seen again."""
        card = lambda title: {"type": "message", "subtype": "bot_message", "ts": msg(0)["ts"], "bot_id": "B1", "text": "", "attachments": [{"title": title}]}
        for n, (title, more) in enumerate((("running", [msg(1, "deleted later")]), ("failed", []), ("running", [])), 1):
            self.put(by_ann(capture(f"aaaaaaa{n}-1", messages=[card(title), *more], at=f"2026-12-0{n}T00:00:00.000Z")))
        self.merge()
        want = self.whole(self.archive)
        recs = merge.load_json(self.archive / self.RECORDS[3], {})["messages"]
        self.assertEqual(([v["msg"]["attachments"][0]["title"] for v in recs[msg(0)["ts"]]["versions"]], len(recs[msg(1)["ts"]]["not_seen_in"])), (["running", "failed"], 2))
        for name in self.RECORDS:
            with self.subTest(name):
                (self.archive / name).write_bytes(b"{" + name.encode())
                next(self.archive.rglob("raw/*/chatexport_a_aaaaaaa1.json")).write_bytes(b"{" + name.encode())
                self.assertNotIn("is missing from it", self.merge())
                self.assertEqual(self.whole(self.archive), want)

    def test_a_damaged_record_of_an_earlier_version_is_rebuilt(self):
        for version, tool in EARLIER.items():
            for fill in (self.fill, self.two_at_once):
                old = self.tmp / f"{version}{fill.__name__}"
                old.mkdir()
                fill(old / "in")
                self.merge("--move", inbox=old / "in", archive=old / "ar", tool=tool)
                shutil.copytree(old / "ar", old / "good")
                self.merge("--move", inbox=old / "in", archive=old / "good")
                for name in self.RECORDS:
                    with self.subTest(version, fill=fill.__name__, name=name):
                        shutil.copytree(old / "ar", old / "bad")
                        (old / "bad" / name).write_bytes(b"{")
                        self.merge("--move", inbox=old / "in", archive=old / "bad")
                        got = self.outcome(old / "bad")
                        self.assertEqual(({k: v for k, v in got[0].items() if ".damaged-" not in k}, *got[1:]), self.outcome(old / "good"))
                        shutil.rmtree(old / "bad")

    def test_a_record_in_a_simpler_form_is_not_damaged(self):
        """The history as a bare list, and names without a group for bots. Every version since 1.5.2 reads both, and a rebuild could lose what only they hold."""
        first = capture()
        first["directory"]["users"]["U9"] = {"name": "zoe"}
        self.put(first)
        self.put(capture("bbbbbbbb-2", messages=[msg(5)], at="2026-12-02T00:00:00.000Z"))
        self.merge("--move")
        next(self.archive.rglob("raw/*/chatexport_a_aaaaaaaa.json")).unlink()
        want = self.outcome(self.archive)[1:]
        history, directory = (merge.load_json(self.archive / n, {}) for n in ("history.json", "directory.json"))
        del directory["bots"]
        merge.write_json(self.archive / "history.json", history["runs"])
        merge.write_json(self.archive / "directory.json", directory)
        self.assertEqual((merge_ui.scan(self.inbox, self.archive)["damaged"], auto_merge.work_waiting(self.inbox, self.archive)), ([], ([], [])))
        self.put(capture("cccccccc-3", "C0CCCCC"))
        self.assertNotIn("damaged", self.merge("--move"))
        got = self.outcome(self.archive)[1:]
        self.assertEqual([[x for x in part if "C0CCCCC" not in json.dumps(x)] for part in got], list(want))
        self.assertEqual((len(got[0]), sorted(merge.load_directory(self.archive)["users"])), (3, ["U1", "U9"]))

    def test_a_full_disk_while_a_record_is_rebuilt_loses_nothing(self):
        base = self.an_archive(self.tmp / "base")
        want = self.whole(base)

        def damage():
            shutil.rmtree(self.archive, ignore_errors=True)
            shutil.copytree(base, self.archive)
            for name in self.RECORDS:
                (self.archive / name).write_bytes(b"{" + name.encode())

        for part in ("history.json.damaged-1", "messages.json.damaged-1", "state.json.tmp", "history.json.tmp", "messages.json.tmp", "directory.json.tmp"):
            with self.subTest(part):
                damage()
                end = self.refuse(part)
                self.assertRegex(self.merge("--move", code=1), "Not everything was merged: .*No space left")
                end()
                self.merge("--move")
                self.assertEqual((self.whole(self.archive), sorted(self.kept(self.archive))), (want, sorted(self.RECORDS)))

        # it fills up in the middle: the captures of one conversation cannot be merged again
        real = merge.write_json
        self.addCleanup(setattr, merge, "write_json", real)

        def write_json(path, data):
            if data.get("messages") and "C0AAAAA" in str(path):
                raise OSError(errno.ENOSPC, "No space left on device")
            real(path, data)
        damage()
        merge.write_json = write_json
        self.assertIn("chatexport_a_aaaaaaaa.json", self.merge("--move", code=1))
        item = next(i for i in merge.load_json(self.archive / "restore-watchlist.json", {})["items"] if i["channel"] == "C0AAAAA")
        self.assertEqual((item["saved"], item["lastLatestTs"]), ([], None), "what is not back yet does not count as saved")
        self.assertIn(self.RECORDS[3], merge_ui.scan(self.inbox, self.archive)["damaged"])
        merge.write_json = real
        self.assertEqual(self.automatic()[0], 0)
        self.assertEqual(self.whole(self.archive), want)

    def whole_or_none(self, archive):
        with contextlib.suppress(ValueError, KeyError, AttributeError, TypeError):
            return self.whole(archive)

    def test_a_rebuild_names_what_it_could_not_use(self):
        """The first capture downloaded the file, and its copy is gone or damaged as well. The second has one of its messages again."""
        has = {"files": [{"id": "F1", "name": "doc.txt"}]}
        first = by_ann(capture(messages=[msg(0, **has), msg(1, "only in the first")], files=[loose()], mode="all"))
        first["directory"]["users"]["U9"] = {"name": "zoe"}
        second = by_ann(capture("bbbbbbbb-2", messages=[msg(0, **has), msg(5, "later")], at="2026-12-02T00:00:00.000Z", mode="dates"))
        second["capture"]["range"]["oldest"] = msg(0)["ts"]
        for name in self.RECORDS:
            for how, damage in (("gone", lambda raw: raw.unlink()), ("damaged", lambda raw: raw.write_text("{half", encoding="utf-8"))):
                with self.subTest(name, how=how):
                    shutil.rmtree(self.archive, ignore_errors=True)
                    self.put(first)
                    (self.inbox / loose()["downloaded_as"]).write_bytes(DOC)
                    self.put(second)
                    self.merge("--move")
                    before = merge.load_json(self.archive / "restore-watchlist.json", {})["items"][0]
                    self.assertEqual((before["saved"], before["from"]), ([["0", msg(5)["ts"]]], "0"))
                    damage(next(self.archive.rglob("raw/*/chatexport_a_aaaaaaaa.json")))
                    (self.archive / name).write_bytes(b"{")
                    out = self.merge("--move")
                    after = merge.load_json(self.archive / "restore-watchlist.json", {})["items"][0]
                    if name != "state.json":
                        self.assertRegex(out, r"  \* .*rebuilt from 1 saved capture; .*What only chatexport_a_aaaaaaaa.json holds is missing from it")
                    if name.endswith("messages.json"):
                        self.assertEqual(self.texts(), ["hi", "later"])
                        self.assertEqual((after["saved"], after["from"], after["lastLatestTs"]), ([[msg(0)["ts"], msg(5)["ts"]]], "0", None), "what is lost shows as a gap")
                        recs = merge.load_json(self.archive / name, {})["messages"]
                        self.assertEqual(recs[msg(0)["ts"]]["local_files"], {"F1": "conversations/a_C0AAAAA/attachments/F1_doc.txt"}, "the file is there, so it is linked")
                    else:
                        self.assertEqual(self.texts(), ["hi", "later", "only in the first"])
                        if name != "history.json":
                            self.assertEqual((after["saved"], after["from"]), (before["saved"], before["from"]), "its messages are all there")
                    self.assertEqual("U9" in merge.load_directory(self.archive)["users"], name != "directory.json")
                    # the copy is put back
                    raw = self.archive / "raw" / "2026-12" / "chatexport_a_aaaaaaaa.json"
                    self.put(first, raw.name, raw.parent)
                    self.merge("--move")
                    self.assertEqual(self.texts(), ["hi", "later", "only in the first"])
                    self.assertIn("U9", merge.load_directory(self.archive)["users"])
                    again = merge.load_json(self.archive / "restore-watchlist.json", {})["items"][0]
                    self.assertEqual((again["saved"], again["from"]), (before["saved"], before["from"]))

    def test_a_record_that_cannot_be_rebuilt_stays_in_the_list(self):
        self.an_archive(self.tmp / "base").rename(self.archive)
        for raw in self.archive.rglob("raw/*/chatexport_a_*.json"):
            raw.unlink()
        (self.archive / self.RECORDS[3]).write_bytes(b"")
        out = self.merge()
        self.assertIn("The record of #a was damaged. It could not be rebuilt", out)
        self.assertIn("chatexport_a_aaaaaaaa.json, chatexport_a_bbbbbbbb.json", out)
        item = next(i for i in merge.load_json(self.archive / "restore-watchlist.json", {})["items"] if i["channel"] == "C0AAAAA")
        self.assertEqual((item["label"], item["saved"], item["lastLatestTs"]), ("#a", [], None), "the panel can save it again")
        self.assertNotIn("damaged", self.merge())

    def test_a_rebuild_uses_the_other_copy_of_a_capture(self):
        """The archive holds one capture twice, and the copy that the history names is damaged."""
        for name in ("", *self.RECORDS):
            with self.subTest(name or "a history from before v1.5.4"):
                shutil.rmtree(self.archive, ignore_errors=True)
                self.put(by_ann(capture(messages=[msg(0), msg(1)])))
                self.merge("--move")
                raw = next(self.archive.rglob("raw/*/*.json"))
                raw.with_name("chatexport_a_again.json").write_bytes(raw.read_bytes())
                self.merge()  # it is remembered as a second copy, and not read again
                raw.write_bytes(raw.read_bytes()[:50] + b"\0" * 50)
                if name:
                    (self.archive / name).write_bytes(b"{")
                else:
                    history = merge.load_json(self.archive / "history.json", {})
                    history["runs"] = [{k: v for k, v in r.items() if k not in ("saved", "threads_read")} for r in history["runs"]]
                    merge.write_json(self.archive / "history.json", history)
                out = self.merge()
                self.assertNotIn("is missing from it", out)
                self.assertEqual(list(merge.load_directory(self.archive)["users"]), ["U1"])
                self.assertEqual(self.texts(), ["hi", "hi"])
                self.assertEqual([r.get("saved") for r in self.outcome(self.archive)[1]], [["0", msg(1)["ts"]]])

    def test_names_that_only_the_original_still_has_stopped_anywhere(self):
        """The list of names is damaged, and so is the archive's copy of the only capture that names somebody. The original is still in the save folder."""
        first, second = capture(), capture("bbbbbbbb-2", messages=[msg(5)], at="2026-12-02T00:00:00.000Z")
        first["directory"]["users"]["U9"] = {"name": "zoe"}
        for at in range(1, 200):
            box = self.tmp / f"box{at}"
            (box / "in").mkdir(parents=True)
            for data in (first, second):
                self.put(data, folder=box / "in")
            self.merge(inbox=box / "in", archive=box / "ar")
            want = self.whole(box / "ar")
            next((box / "ar" / "raw").rglob("chatexport_a_aaaaaaaa.json")).write_bytes(b"{")
            (box / "ar" / "directory.json").write_bytes(b"{")
            stopped = self.stop_at(at, box)
            out = self.merge("--move", inbox=box / "in", archive=box / "ar")
            self.assertEqual((self.whole(box / "ar"), list((box / "in").iterdir())), (want, []), f"stopped at operation {at}")
            self.assertNotIn("is missing from it", out, f"stopped at operation {at}")
            shutil.rmtree(box)
            if not stopped:
                break
        self.assertGreater(at, 8)

    def test_a_damaged_copy_is_replaced_by_the_original(self):
        for how in ("loose", "batch"):
            for damage in (lambda b: b[:60] + b"\0" * 60 + b[120:], lambda b: b"x" * len(b), lambda b: b + b"}", lambda b: b"{}"):
                with self.subTest(how, damage=damage(b"-" * 130)[:70]):
                    shutil.rmtree(self.archive, ignore_errors=True)
                    path = self.put(capture())
                    if how == "batch":
                        path.unlink()
                        path = self.inbox / "chatexport-batch_1.zip"
                        with zipfile.ZipFile(path, "w") as z:
                            z.writestr("chatexport_a_aaaaaaaa.json", json.dumps(capture()))
                    self.merge()
                    raw = next(self.archive.rglob("raw/*/*.json"))
                    good = raw.read_bytes()
                    raw.write_bytes(damage(good))
                    out = self.merge("--move")
                    self.assertEqual((raw.read_bytes(), list(self.inbox.iterdir())), (good, []))
                    self.assertEqual(self.kept(self.archive), {"raw/2026-12/chatexport_a_aaaaaaaa.json": [damage(good)]})
                    self.assertIn("The archive's copy of chatexport_a_aaaaaaaa.json was damaged. It was replaced by the one in the save folder", out)
                    self.assertEqual((len(self.outcome(self.archive)[1]), self.texts()), (1, ["hi"]))
                    self.assertNotIn("damaged", self.merge())

    def test_a_damaged_copy_that_is_replaced_stopped_anywhere(self):
        first, second = capture(messages=[msg(0, "first")]), capture(messages=[msg(5, "second")])
        for data, texts in ((first, ["first"]), (second, ["first", "second"])):  # the original, or another capture with its name, ID and date
            for at in range(1, 200):
                box = self.tmp / f"box{at}"
                (box / "in").mkdir(parents=True)
                self.put(first, folder=box / "in")
                self.merge("--move", inbox=box / "in", archive=box / "ar")
                raw = next((box / "ar" / "raw").rglob("*.json"))
                raw.write_bytes(raw.read_bytes()[:60] + b"\0" * 60)
                bad = raw.read_bytes()
                self.put(data, folder=box / "in")
                stopped = self.stop_at(at, box, "--move")
                self.merge("--move", inbox=box / "in", archive=box / "ar")
                got = sorted(r["msg"]["text"] for p in (box / "ar").rglob("messages.json") for r in merge.load_json(p, {})["messages"].values())
                self.assertEqual((got, list((box / "in").iterdir()), self.kept(box / "ar")), (texts, [], {"raw/2026-12/chatexport_a_aaaaaaaa.json": [bad]}), f"stopped at operation {at}")
                shutil.rmtree(box)
                if not stopped:
                    break
            self.assertGreater(at, 8)

    def test_a_copy_that_a_newer_version_made_is_not_damaged(self):
        path = self.put(capture())
        raw = merge.raw_file(self.archive, capture()["capture"], path.name)
        raw.parent.mkdir(parents=True)
        self.put(dict(capture(), format_version=2), raw.name, raw.parent)
        before = raw.read_bytes()
        self.assertIn(f"skip {path.name}: it could not be merged (the archive already has another capture with this file name)", self.merge("--move"))
        self.assertEqual((raw.read_bytes(), path.exists(), self.kept(self.archive)), (before, True, {}))

    def cannot_read(self, part):
        """Fail every attempt to read a file whose name is `part`, as a file does that another program has open."""
        def fake(path, mode="r", *a, **k):
            if Path(path).name == part and not set(mode) & set("wa+"):
                raise PermissionError(errno.EACCES, "Permission denied", str(path))
            return open(path, mode, *a, **k)
        merge.open = fake
        end = lambda: merge.__dict__.pop("open", None)
        self.addCleanup(end)
        return end

    def automatic(self, out=None, *more):
        """Merge as automatic merging does. Returns its exit code and what the notice said."""
        said = []
        for name, fake in (("notify", lambda t, x: said.append(x)), ("LOG", self.tmp / "auto" / "log.txt"), ("LOCAL", self.tmp / "auto"), ("LAST", self.tmp / "auto" / "last.json"),
                           ("settings", lambda: (self.inbox, self.archive)), ("wait_until_settled", lambda i, a: True)):
            self.addCleanup(setattr, auto_merge, name, getattr(auto_merge, name))
            setattr(auto_merge, name, fake)
        with contextlib.redirect_stdout(out or io.StringIO()):
            return auto_merge.main([*more]), said

    def shared_copy(self):
        """What Save as JSON in the viewer's Share window leaves in the save folder, where it stays."""
        path = self.inbox / "a_2026-12-01_2026-12-01.json"
        path.write_text('{\n  "format": "chat-export-selection",\n  "format_version": 1,\n  "messages": []\n}\n', encoding="utf-8")
        return path

    def test_a_shared_copy_does_not_change_what_automatic_merging_says(self):
        copy, summary = self.shared_copy(), lambda: json.loads((self.tmp / "auto" / "last.json").read_text(encoding="utf-8"))["summary"]
        self.put(capture())
        self.merge()
        self.assertEqual(self.automatic(), (0, []))
        self.assertEqual((summary(), list(self.inbox.iterdir())), ("Tidied the save folder: merged files removed.", [copy]))
        (self.archive / "directory.json").write_bytes(b"")
        self.assertEqual(self.automatic()[0], 0)
        self.assertRegex(summary(), r"^The list of names \(directory\.json\) was damaged\.")
        self.assertNotIn("Nothing new", summary())
        self.put(capture())
        self.put(capture("bbbbbbbb-2")).write_text("{", encoding="utf-8")  # any other file that is skipped still counts
        self.assertEqual(self.automatic()[0], 0)
        self.assertEqual(summary(), "Nothing new was merged.")

    def test_the_background_job_says_nothing_about_a_file_it_only_skips(self):
        """It runs every half hour, and what it prints goes into a file that nobody clears."""
        copy, broken = self.shared_copy(), self.put(capture("bbbbbbbb-2"))
        broken.write_text("{", encoding="utf-8")
        job, by_hand = io.StringIO(), io.StringIO()
        self.assertEqual(self.automatic(job, "--from-job"), (0, []))
        self.assertEqual((job.getvalue(), (self.tmp / "auto").exists(), sorted(self.inbox.iterdir())), ("", False, [copy, broken]))
        self.assertEqual(self.automatic(by_hand), (0, []))  # whoever runs it by hand reads why
        for name in (copy.name, broken.name):
            self.assertIn(f"  skip {name}: ", by_hand.getvalue())
        self.put(capture(), "chatexport_a_C0AAAAA_20261201-000000_aaaaaaaa.json")
        self.assertEqual(self.automatic(job, "--from-job"), (0, ["1 capture merged, 1 new message (a)."]))
        self.assertEqual(job.getvalue(), "")
        log = (self.tmp / "auto" / "log.txt").read_text(encoding="utf-8")
        for name in (copy.name, broken.name):
            self.assertEqual(log.count(f"  skip {name}: "), 1)

    def test_a_record_that_the_computer_cannot_read_is_not_damaged(self):
        self.an_archive(self.tmp / "base").rename(self.archive)
        want, seen = self.whole(self.archive), {}
        everything = lambda: {p.relative_to(self.archive).as_posix(): (p.read_bytes(), p.stat().st_mtime_ns) for p in self.archive.rglob("*") if p.is_file() and p.name != ".merge.lock"}
        for name in self.RECORDS:
            with self.subTest(name):
                self.put(capture("eeeeeeee-5", at="2026-12-05T00:00:00.000Z"))
                before = everything()
                end = self.cannot_read(Path(name).name)
                out = self.merge("--move", code=1)
                self.assertRegex(out, f"Not everything was merged: .*could not be read .*Permission denied.*{Path(name).name}")
                r = merge_ui.scan(self.inbox, self.archive)
                self.assertIn("Permission denied", r["unreadable"], "the page opens, and says so")
                self.assertEqual(len(r["captures"]), 1)
                code, said = self.automatic()
                self.assertEqual((code, len(said)), (1, 1))
                self.assertIn("could not be read", said[0])
                end()
                self.assertEqual((everything(), len(list(self.inbox.iterdir()))), (before, 1), "nothing was changed")
                for p in self.inbox.iterdir():
                    p.unlink()
                self.merge()
                self.assertEqual(self.whole(self.archive), want)
        # a copy that the names come from: rebuilt without it they would be lost
        (self.archive / "directory.json").write_bytes(b"")
        end = self.cannot_read("chatexport_a_aaaaaaaa.json")
        self.assertRegex(self.merge(code=1), "Not everything was merged: .*chatexport_a_aaaaaaaa.json")
        self.assertEqual((self.archive / "directory.json").read_bytes(), b"")
        end()
        self.merge()
        self.assertEqual(self.whole(self.archive), want)

    def test_a_rebuild_waits_for_a_copy_that_the_computer_cannot_read(self):
        """Another program has one of the copies open. It is as good as ever, so the rebuilding goes on by itself once it can be read."""
        base = self.an_archive(self.tmp / "base")
        for name in (self.RECORDS[1], self.RECORDS[3]):
            with self.subTest(name):
                shutil.rmtree(self.archive, ignore_errors=True)
                shutil.copytree(base, self.archive)
                texts = self.texts()
                (self.archive / name).write_bytes(b"{")
                end = self.cannot_read("chatexport_a_aaaaaaaa.json")
                for _ in range(2):  # it stays open for a while
                    code, said = self.automatic()
                    self.assertEqual((code, len(said)), (1, 1))
                    self.assertIn("Not everything was merged: chatexport_a_aaaaaaaa.json could not be read", said[0])
                    self.assertEqual(self.texts().count("deleted later"), 0 if name == self.RECORDS[3] else 1)
                    self.assertEqual(auto_merge.work_waiting(self.inbox, self.archive), ([], [name]))
                    self.assertEqual(merge_ui.scan(self.inbox, self.archive)["damaged"], [name])
                end()
                self.assertEqual(self.automatic()[0], 0)
                self.assertEqual((self.texts(), auto_merge.work_waiting(self.inbox, self.archive)), (texts, ([], [])))
                self.assertEqual(self.whole(self.archive), self.whole(base), "all that was saved counts again, and what was not seen since")
        # without a rebuilding, such a copy is nothing to wait for
        (self.archive / "raw" / "2026-12" / "chatexport_a_more.json").write_text("{", encoding="utf-8")
        self.cannot_read("chatexport_a_more.json")
        self.assertIn("could not be used", self.merge())

    def test_the_page_and_the_automatic_merge_say_that_a_record_was_damaged(self):
        self.an_archive(self.tmp / "base").rename(self.archive)
        sure = "It was rebuilt from {}; the damaged file is kept as {}.damaged-{}."
        for name, what, source in zip(self.RECORDS, ("The list of merged captures (state.json)", "The history of merges (history.json)", "The list of names (directory.json)", "The record of #a"),
                                      ("the history", "3 saved captures", "3 saved captures", "2 saved captures")):
            with self.subTest(name):
                self.assertEqual(merge_ui.scan(self.inbox, self.archive)["damaged"], [])
                self.assertEqual(auto_merge.work_waiting(self.inbox, self.archive), ([], []))
                body = (self.archive / name).read_bytes()
                for how, damage in self.DAMAGE.items():
                    (self.archive / name).write_bytes(damage(body))
                    self.assertEqual((merge_ui.scan(self.inbox, self.archive)["damaged"], auto_merge.work_waiting(self.inbox, self.archive)), ([name], ([], [name])), how)
                (self.archive / name).write_bytes(body[:-20])
                self.assertEqual(merge_ui.scan(self.inbox, self.archive)["damaged"], [name])
                r = merge_ui.run_merge(str(self.inbox), str(self.archive), False, False)
                self.assertEqual((r["ok"], r["rebuilt"], r["rows"], r["skipped"]), (True, [f"{what} was damaged. {sure.format(source, name, 1)}"], [], []), r["log"])
                (self.archive / name).write_bytes(body[:-30])
                self.assertEqual(self.automatic(), (0, [f"{what} was damaged. {sure.format(source, name, 2)}"]))

    def test_a_name_in_a_damaged_record_writes_no_line_of_its_own(self):
        data = capture()
        data["directory"]["conversations"]["C0AAAAA"]["label"] = "#a\n  + forged.json  [complete]  new 5, edited 0, unchanged 0"
        self.put(data)
        self.merge("--move")
        next(self.archive.rglob("messages.json")).write_bytes(b"")
        r = merge_ui.run_merge(str(self.inbox), str(self.archive), False, False)
        self.assertEqual((r["rows"], len(r["rebuilt"])), ([], 1), r["log"])

    def test_a_name_that_cannot_be_shown_never_stops_a_merge(self):
        """A console or a log file may not have the letters of a name, and an imported file can hold half an emoji, which no file takes."""
        for label, encoding, shown in (("#zesp\u00f3\u0142-\u65e5\u672c", "cp1252", b"#zesp\xf3?-??"), ("#team \ud83d", "cp1252", b"#team ?"), ("#team \ud83d", "utf-8", b"#team ?")):
            with self.subTest(ascii(label), encoding=encoding):
                shutil.rmtree(self.archive, ignore_errors=True)
                data = capture()
                data["directory"]["conversations"]["C0AAAAA"]["label"] = label
                self.put(data)
                self.merge("--move")
                record, line = next(self.archive.rglob("messages.json")), b"The record of " + shown + b" was damaged. It was rebuilt from 1 saved capture;"
                record.write_bytes(b"{")
                ran = subprocess.run([sys.executable, str(HERE.parent / "merge.py"), "--inbox", str(self.inbox), "--archive", str(self.archive), "--markdown"],
                                     env={**os.environ, "PYTHONIOENCODING": encoding}, capture_output=True)
                self.assertEqual((ran.returncode, ran.stderr), (0, b""))
                self.assertIn(line, ran.stdout)
                self.assertTrue((self.archive / "viewer.html").exists())
                self.assertNotIn("rebuilding", merge.load_json(self.archive / "state.json", {}))
                # the automatic merge: its window, its log and its notice
                record.write_bytes(b"{again")
                out = io.TextIOWrapper(io.BytesIO(), encoding=encoding)
                code, said = self.automatic(out)
                out.flush()
                self.assertEqual((code, len(said)), (0, 1))
                self.assertIn(line, out.buffer.getvalue())
                self.assertIn("was damaged. It was rebuilt", said[0].encode("utf-8").decode("utf-8"))
                self.assertIn(said[0], (self.tmp / "auto" / "log.txt").read_text(encoding="utf-8"))

    def test_a_copy_that_is_gone_makes_room_for_no_other(self):
        """A record still names a copy that somebody deleted, and another capture with that ID and name comes in."""
        for at in range(1, 200):
            box = self.tmp / f"gone{at}"
            (box / "in").mkdir(parents=True)
            self.put(capture(messages=[msg(0, "first")]), folder=box / "in")
            self.merge("--move", inbox=box / "in", archive=box / "ar")
            next((box / "ar" / "raw").rglob("*.json")).unlink()
            self.put(capture(messages=[msg(5, "second")]), folder=box / "in")
            stopped = self.stop_at(at, box, "--move")
            self.merge("--move", inbox=box / "in", archive=box / "ar")
            texts = {r["msg"]["text"] for p in (box / "ar").rglob("messages.json") for r in merge.load_json(p, {})["messages"].values()}
            self.assertEqual((texts, list((box / "in").iterdir())), ({"first", "second"}, []), f"stopped at operation {at}")
            shutil.rmtree(box)
            if not stopped:
                break
        self.assertGreater(at, 8)

    def test_a_record_never_names_a_file_outside_the_copies(self):
        """A record that names the file in the save folder itself would make it look like the archive's copy."""
        path = self.put(capture(messages=[msg(0, "first")]), "chatexport_a_one.json")
        self.merge("--move")
        path = self.inbox / "chatexport-batch_1.zip"
        with zipfile.ZipFile(path, "w") as z:
            z.writestr("chatexport_a_two.json", json.dumps(capture(messages=[msg(5, "second")])))
        outside = self.tmp / "two.json"
        outside.write_text(json.dumps(capture(messages=[msg(5, "second")])), encoding="utf-8")
        state = merge.load_json(self.archive / "state.json", {})
        state["imported"]["aaaaaaaa-1"]["copies"] += ["../two.json", "raw/../../two.json", str(outside)]
        merge.write_json(self.archive / "state.json", state)
        self.merge("--move")
        self.assertEqual((self.texts(), list(self.inbox.iterdir())), (["first", "second"], []))

    def test_a_copy_in_the_archive_is_no_proof_that_it_was_merged(self):
        for how in ("loose", "batch", "loose, into an old archive"):
            with self.subTest(how):
                box = self.tmp / how
                self.one_id_twice(box, how)
                path = next((box / "in").iterdir())
                raw = box / "ar" / "raw" / "2026-12" / "chatexport_a_two.json"
                if how == "batch":
                    with zipfile.ZipFile(path) as z:
                        raw.write_bytes(z.read(raw.name))
                else:
                    raw.write_bytes(path.read_bytes())  # the merge got this far
                self.merge("--move", inbox=box / "in", archive=box / "ar")
                texts = {r["msg"]["text"] for p in (box / "ar").rglob("messages.json") for r in merge.load_json(p, {})["messages"].values()}
                self.assertEqual((texts, list((box / "in").iterdir())), ({"first", "second"}, []))

    def test_only_the_capture_that_was_merged_is_shown_as_merged(self):
        self.put(capture(messages=[msg(0, "first")]), "chatexport_a_one.json")
        self.batch(capture("bbbbbbbb-2", "C0BBBBB"))
        self.merge()
        second = self.put(capture(messages=[msg(5, "second")]), "chatexport_a_two.json")
        (self.archive / "raw" / "2026-12" / second.name).write_bytes(second.read_bytes())  # a merge was stopped after this
        shown = {c["file"]: c["imported"] for c in merge_ui.scan(self.inbox, self.archive)["captures"]}
        self.assertEqual(shown, {"chatexport_a_one.json": True, "chatexport_a_two.json": False, "chatexport_b_bbbbbbbb.json": True})
        new, left = auto_merge.work_waiting(self.inbox, self.archive)
        self.assertEqual(([p.name for p in new], sorted(p.name for p in left)), (["chatexport_a_two.json"], ["chatexport-batch_20261203-000000_dddddddd.zip", "chatexport_a_one.json"]))

    def test_a_batch_whose_capture_was_merged_under_another_name_goes(self):
        data = capture()
        self.put(data, "chatexport_a_loose.json")
        self.merge("--move")
        with zipfile.ZipFile(self.inbox / "chatexport-batch_1.zip", "w") as z:
            z.writestr("chatexport_a_aaaaaaaa.json", json.dumps(data))
        self.assertNotIn("  + ", self.merge("--move"))
        self.assertEqual(list(self.inbox.iterdir()), [])

    def test_merging_twice_takes_nothing_as_new(self):
        self.put(capture(messages=[msg(0, "first")]), "chatexport_a_one.json")
        self.put(capture(messages=[msg(5, "second")]), "chatexport_a_two.json")
        self.merge()
        self.assertNotIn("  + ", self.merge())

    def batch(self, *captures):
        with zipfile.ZipFile(self.inbox / "chatexport-batch_20261203-000000_dddddddd.zip", "w") as z:
            for data in captures:
                z.writestr(f"chatexport_b_{data['capture']['id'][:8]}.json", json.dumps(data))
                for f in data["files"]:
                    inner = self.put_zip(f, folder=self.tmp)
                    z.write(inner, inner.name)
            z.writestr("batch.json", "{}")

    def test_a_batch_links_and_repairs_what_the_archive_has_not_finished(self):
        def unlink(conv, picture):
            data = merge.load_json(conv, {})
            for r in data["messages"].values():
                r["local_files"] = {}
            conv.write_text(json.dumps(data), encoding="utf-8")  # stopped after the copy, before the message was written

        for what, damage in (("not linked", unlink), ("cut short", lambda conv, picture: picture.write_bytes(PIC[: len(PIC) // 2]))):
            with self.subTest(what):
                f = dict(zipped(), size=len(PIC))
                self.batch(capture(files=[f]))
                self.merge()
                conv, picture = next(self.archive.rglob("messages.json")), next(self.archive.rglob("F2_pic.png"))
                damage(conv, picture)
                self.merge("--move")
                self.assertEqual(self.held("F2_pic.png"), [PIC])
                self.assertEqual([len(r["local_files"]) for r in merge.load_json(conv, {})["messages"].values()], [1])
                self.assertEqual(list(self.inbox.iterdir()), [])
                shutil.rmtree(self.archive)

    def test_a_file_shared_twice_is_linked_from_each_message(self):
        """The panel downloads it once and names only the first message that has it."""
        def shared():
            has = {"files": [{"id": "F2", "name": "pic.png"}]}
            return capture(messages=[msg(0, **has), msg(1), msg(2, **has)], threads={msg(1)["ts"]: [msg(3, thread_ts=msg(1)["ts"], **has)]},
                           files=[dict(zipped(), size=len(PIC))])

        def linked():
            return {ts: list(r["local_files"]) for ts, r in merge.load_json(next(self.archive.rglob("messages.json")), {})["messages"].items()}

        want = {msg(i)["ts"]: ["F2"] if i != 1 else [] for i in range(4)}
        self.put(shared())
        self.put_zip(zipped())
        self.merge("--markdown")
        self.assertEqual(linked(), want)
        self.assertEqual(next(self.archive.rglob("conversation.md")).read_text(encoding="utf-8").count("(<attachments/F2_pic.png>)"), 3)
        shutil.rmtree(self.archive)
        for p in self.inbox.iterdir():
            p.unlink()

        # an archive of an earlier version, which linked only the first: the batch file is not done until the others are linked
        self.batch(shared())
        self.merge()
        conv = next(self.archive.rglob("messages.json"))
        data = merge.load_json(conv, {})
        for ts, r in data["messages"].items():
            if ts != msg(0)["ts"]:
                r["local_files"] = {}
        conv.write_text(json.dumps(data), encoding="utf-8")
        self.merge("--move")
        self.assertEqual(linked(), want)
        self.assertEqual(list(self.inbox.iterdir()), [])

    def test_an_app_message_keeps_its_earlier_versions(self):
        """An app writes in attachments, so a change there is an edit. What Slack adds by itself is not."""
        def bot(i, *attachments, **more):
            return {"type": "message", "subtype": "bot_message", "ts": msg(i)["ts"], "bot_id": "B1", "text": "", "attachments": list(attachments), **more}

        def card(title, **more):
            return {"id": 1, "color": "2eb886", "fallback": title, "title": title, **more}

        preview = {"id": 2, "from_url": "https://example.com/x", "original_url": "https://example.com/x", "title": "A page"}

        def save(n, messages):
            self.put(capture(f"aaaaaaa{n}-1", messages=messages, at=f"2026-12-0{n}T00:00:00.000Z"))
            self.merge()
            recs = merge.load_json(next(self.archive.rglob("messages.json")), {})["messages"]
            return {i: recs[msg(i)["ts"]] for i in range(6) if msg(i)["ts"] in recs}

        picture = dict(card("chart", image_url="https://example.com/c.png"), image_width=10, image_bytes=100,
                       blocks=[{"type": "section", "block_id": "a1", "text": {"type": "mrkdwn", "text": "up"}}])
        reread = dict(picture, id=7, image_width=20, image_bytes=200, blocks=[dict(picture["blocks"][0], block_id="b2")])
        save(2, [bot(0, card("build running")), bot(1, picture), msg(2, "see https://example.com/x"),
                 msg(3, "from an app, as me", bot_id="B1"), bot(4, card("tests")), bot(5, {"id": 1, "color": "2eb886"})])
        recs = save(3, [bot(0, card("build passed")), bot(1, reread, preview), msg(2, "see https://example.com/x", attachments=[preview]),
                        msg(3, "from an app, as me", bot_id="B1", attachments=[preview]),
                        bot(4, card("tests", color="a30200")), bot(5, {"id": 1, "color": "a30200"})])
        self.assertEqual([len(recs[i]["versions"]) for i in range(6)], [1, 0, 0, 0, 1, 0])
        self.assertEqual(recs[0]["versions"][0]["msg"]["attachments"][0]["title"], "build running")
        self.assertEqual(recs[0]["msg"]["attachments"][0]["title"], "build passed")
        self.merge("--markdown")
        for name, mark in (("conversation.md", "(changed)"), (merge.ALL_FILE, "(changed)")):  # Slack does not mark these as edited
            text = next(self.archive.rglob(name)).read_text(encoding="utf-8").replace("_(changed)_", "(changed)")
            self.assertEqual(text.count(mark), 2, (name, text))

        # an older save that is merged late: the same rule
        recs = save(1, [bot(0, card("build queued")), bot(1, picture, preview)])
        self.assertEqual([v["msg"]["attachments"][0]["title"] for v in recs[0]["versions"]], ["build queued", "build running"])
        self.assertEqual(recs[1]["versions"], [])

        # 1.5.2 merged attachments in any form
        conv = next(self.archive.rglob("messages.json"))
        data = merge.load_json(conv, {})
        data["messages"][msg(0)["ts"]]["msg"]["attachments"] = "odd"
        data["messages"][msg(1)["ts"]]["msg"]["attachments"] = [None, "odd"]
        conv.write_text(json.dumps(data), encoding="utf-8")
        recs = save(4, [bot(0, card("build passed")), bot(1, reread)])
        self.assertEqual([len(recs[0]["versions"]), len(recs[1]["versions"])], [3, 1])

    def test_a_shared_file_is_linked_after_its_capture_has_gone(self):
        """An earlier version linked only the first message, and --move has taken the capture from the save folder since."""
        has = {"files": [{"id": "F2", "name": "pic.png"}]}
        self.put(capture(messages=[msg(0, **has), msg(1, **has)], files=[zipped()]))
        self.put_zip(zipped())
        self.merge("--move", tool=EARLIER["1_5_3"])
        conv = next(self.archive.rglob("messages.json"))
        linked = lambda: [list(r["local_files"]) for r in merge.load_json(conv, {})["messages"].values()]
        self.assertEqual((linked(), list(self.inbox.iterdir())), ([["F2"], []], []))
        self.merge()
        self.assertEqual(linked(), [["F2"], ["F2"]])

    def test_a_file_shared_again_in_a_save_without_files_is_linked(self):
        has = {"files": [{"id": "F2", "name": "pic.png"}]}
        self.put(capture(messages=[msg(0, **has)], files=[zipped()]))
        self.put_zip(zipped())
        self.merge("--move")
        conv = next(self.archive.rglob("messages.json"))
        linked = lambda: {ts: r["local_files"].get("F2") for ts, r in merge.load_json(conv, {})["messages"].items()}
        place = linked()[msg(0)["ts"]]

        self.put(capture("bbbbbbbb-2", messages=[msg(1, **has)], at="2026-12-02T00:00:00.000Z"))
        self.merge("--markdown")
        self.assertEqual(linked(), {msg(0)["ts"]: place, msg(1)["ts"]: place})
        self.assertEqual(next(self.archive.rglob("conversation.md")).read_text(encoding="utf-8").count("(<attachments/F2_pic.png>)"), 2)

        before = conv.read_bytes(), conv.stat().st_mtime_ns
        self.merge()
        self.assertEqual((conv.read_bytes(), conv.stat().st_mtime_ns), before, "nothing was missing, so nothing is written")

        next(self.archive.rglob("F2_pic.png")).unlink()
        self.put(capture("cccccccc-3", messages=[msg(2, **has)], at="2026-12-03T00:00:00.000Z"))
        self.merge()
        self.assertIsNone(linked()[msg(2)["ts"]], "no link to a file that is not there")

    def test_half_a_download_of_an_earlier_version_is_never_linked(self):
        """No message says where a file is, as after a rebuild without its capture. It is found by the name that a merge gives it, and
        no other: 1.5.2 wrote F2_pic.png.part first, and could leave it there."""
        long = "x" * 150 + ".docx"
        shared = {"F2": {"name": "pic.png"}, "F3": {"title": "plan.pdf"}, "F4": {}, "F5": {"name": "real.part"}, "F6": {"name": long}, "F7": {"name": long}}
        self.put(capture(messages=[msg(i, files=[{"id": fid, **f}]) for i, (fid, f) in enumerate(shared.items())]))
        self.merge("--move")
        conv = next(self.archive.rglob("messages.json"))
        folder = conv.parent / "attachments"
        folder.mkdir()
        linked = lambda: {fid: rel.rpartition("/")[2] for r in merge.load_json(conv, {})["messages"].values() for fid, rel in r["local_files"].items()}
        whole = {"F3": "F3_plan.pdf", "F4": "F4_F4", "F5": "F5_real.part", "F6": f"F6_{merge.short_name(long)}", "F7": f"F7_{merge.safe_name(long)}"}
        for name in ("F2_pic.png.part", *whole.values()):
            (folder / name).write_bytes(DOC)
        self.merge()
        self.assertEqual(linked(), whole)
        (folder / "F2_pic.png").write_bytes(PIC)
        self.merge()
        self.assertEqual(linked(), {**whole, "F2": "F2_pic.png"})

    def test_a_record_in_an_odd_form_does_not_stop_the_linking(self):
        has = {"files": [{"id": "F2", "name": "pic.png"}]}
        self.put(capture(messages=[msg(0, **has), msg(1, **has), msg(2)], files=[zipped()]))
        self.put_zip(zipped())
        self.merge("--move")
        conv = next(self.archive.rglob("messages.json"))
        data = merge.load_json(conv, {})
        data["messages"][msg(1)["ts"]]["local_files"] = {}
        data["messages"][msg(2)["ts"]] = {"msg": {"ts": msg(2)["ts"], "files": "odd"}}
        conv.write_text(json.dumps(data), encoding="utf-8")
        self.merge()
        self.assertEqual(list(merge.load_json(conv, {})["messages"][msg(1)["ts"]]["local_files"]), ["F2"])

    def test_a_transcript_link_opens_a_file_with_any_name(self):
        """In a link, # starts a place on the page and % a character code, so both have to be written as codes."""
        for name in ("report#1.pdf", "a%20b.pdf", "100%.pdf", "plan (v2) [final].pdf", "\u00fcber caf\u00e9.pdf"):
            with self.subTest(name):
                shutil.rmtree(self.archive, ignore_errors=True)
                f = loose(name=name)
                self.put(capture(messages=[msg(0, files=[{"id": "F1", "name": name}])], files=[f]))
                (self.inbox / f["downloaded_as"]).write_bytes(DOC)
                self.merge("--move", "--markdown")
                page = next(self.archive.rglob("conversation.md"))
                link = re.search(r"\]\(<(attachments/[^>]+)>\)", page.read_text(encoding="utf-8"))[1]
                parts = urlsplit(link)
                self.assertEqual((parts.query, parts.fragment), ("", ""))
                self.assertEqual((page.parent / unquote(parts.path)).read_bytes(), DOC)

    def test_a_name_cut_in_the_middle_of_an_emoji(self):
        """The panel shortened long names by half characters. The zip then holds a stand-in for the half one."""
        f = dict(zipped(), zip_entry="F2_party\ud83d")
        with zipfile.ZipFile(self.inbox / f["downloaded_as"], "w") as z:
            z.writestr("F2_party\ufffd", PIC)
        self.put(capture(files=[f]))
        self.merge("--move")
        self.assertEqual(self.held("F2_pic.png"), [PIC])
        self.assertEqual(list(self.inbox.iterdir()), [])

    def test_a_resumed_run_keeps_the_attachments_of_its_first_zip(self):
        """A run that is resumed gets a new ID. What it had saved before stays in a zip, or a file, named after the old one."""
        zipped, loose = "chatexport-files_general_C0AAAAA_0123abcd.zip", "chatexport-file_0123abcd_F0LOOSE_b.txt"
        with zipfile.ZipFile(self.inbox / zipped, "w") as z:
            z.writestr("F0ZIPPED_a.txt", "from the zip")
        (self.inbox / loose).write_text("on its own", encoding="utf-8")
        data = capture()
        data["files"] = [{"file_id": "F0ZIPPED", "name": "a.txt", "status": "downloaded", "downloaded_as": zipped, "zip_entry": "F0ZIPPED_a.txt"},
                         {"file_id": "F0LOOSE", "name": "b.txt", "status": "downloaded", "downloaded_as": loose}]
        self.assertNotIn("0123abcd", data["capture"]["id"])
        self.put(data, "chatexport_general_C0AAAAA_20261201-000000_aaaaaaaa.json")
        with contextlib.redirect_stdout(io.StringIO()):
            merge.main(["--inbox", str(self.inbox), "--archive", str(self.archive), "--no-viewer", "--move"])
        self.assertEqual(sorted(p.read_text(encoding="utf-8") for p in self.archive.rglob("attachments/*")), ["from the zip", "on its own"])
        self.assertEqual(list(self.inbox.iterdir()), [])

    def numbered(self, body=PIC, extra=(), folder=None):
        """A capture and its zip, saved under another name because the name was taken. The panel records that name."""
        f = zipped()
        f.update(downloaded_as=f["downloaded_as"].replace(".zip", " (1).zip"), size=len(PIC))
        self.put(capture(files=[f]), folder=folder)
        return f, self.put_zip(f, body, folder=folder, extra=extra)

    def test_a_zip_that_the_browser_numbered_is_merged_and_removed(self):
        first = self.inbox / zipped()["downloaded_as"]  # whatever had the name before
        first.write_bytes(b"something else")
        self.numbered()
        self.merge("--move")
        self.assertEqual(self.held("F2_pic.png"), [PIC])
        self.assertEqual([p.name for p in self.inbox.iterdir()], [first.name])

    def test_a_numbered_zip_that_does_not_hold_what_the_capture_says_is_left_alone(self):
        _, path = self.numbered(b"of another size, so it is not the file")
        self.assertIn("left alone", self.merge("--move"))
        self.assertEqual(self.held("F2_pic.png"), [])
        self.assertTrue(path.exists() and (self.inbox / "chatexport_a_aaaaaaaa.json").exists())
        self.assertNotIn("left alone", self.merge_again_with(path))

    def merge_again_with(self, path):
        """The right file under the same name is taken."""
        self.put_zip({**zipped(), "downloaded_as": path.name})
        out = self.merge("--move")
        self.assertEqual(self.held("F2_pic.png"), [PIC])
        self.assertEqual(list(self.inbox.iterdir()), [])
        return out

    def test_a_numbered_zip_with_something_extra_is_kept(self):
        _, path = self.numbered(extra=[("notes.txt", "mine")])
        self.merge("--move")
        self.assertEqual(self.held("F2_pic.png"), [PIC])
        self.assertTrue(path.exists())

    def test_a_numbered_zip_stopped_after_the_zip_went_loses_nothing(self):
        self.numbered()
        self.merge()
        next(self.inbox.glob("*.zip")).unlink()  # a merge with --move was stopped between the zip and the capture
        out = self.merge("--move")
        self.assertNotIn("left alone", out)
        self.assertEqual(self.held("F2_pic.png"), [PIC])
        self.assertEqual(list(self.inbox.iterdir()), [])

    def test_only_the_number_the_browser_adds_is_taken(self):
        for i, end in enumerate((" (1) (2).zip", "(1).zip", " (a).zip", " (1)x.zip", " - copy.zip", " (0).zip")):
            f = zipped()
            f["downloaded_as"] = f["downloaded_as"].replace(".zip", end)
            path = self.put_zip(f)
            self.put(capture(f"0000000{i}-1", files=[f]))
            self.assertIn("left alone", self.merge("--move"), end)
            self.assertTrue(path.exists(), end)
        self.assertEqual(self.held("F2_pic.png"), [])

    def test_the_merge_page_moves_a_numbered_zip_only_when_it_is_the_captures(self):
        sub = self.inbox / "sub"
        sub.mkdir()
        f, path = self.numbered(folder=sub)
        other = {**f, "downloaded_as": f["downloaded_as"].replace("(1)", "(2)"), "size": 3}
        self.put(capture("bbbbbbbb-2", files=[other]), folder=sub)
        self.put_zip(other, folder=sub)
        r = merge_ui.move_up(self.inbox, "sub/chatexport_a_aaaaaaaa.json")
        self.assertEqual(sorted(r["moved"]), sorted(["chatexport_a_aaaaaaaa.json", path.name]), r)
        r = merge_ui.move_up(self.inbox, "sub/chatexport_a_bbbbbbbb.json")
        self.assertEqual(r["moved"], ["chatexport_a_bbbbbbbb.json"], r)

    def test_a_name_with_a_space_is_reported(self):
        self.put(capture(), "chatexport_a b_C0AAAAA_20261201-000000_aaaaaaaa (1).json")
        r = merge_ui.run_merge(str(self.inbox), str(self.archive), False, False)
        self.assertEqual([(x["file"], x["new"]) for x in r["rows"]], [("chatexport_a b_C0AAAAA_20261201-000000_aaaaaaaa (1).json", 1)])

    def test_the_merge_page_is_told_what_was_skipped(self):
        """Whatever the reason: each is named once, with why, also when the merge as a whole went well."""
        def skipped():
            r = merge_ui.run_merge(str(self.inbox), str(self.archive), False, False)
            self.assertTrue(r["ok"], r["log"])
            return r["skipped"]

        # a copy in the archive holds the name already
        path = self.put(capture())
        raw = merge.raw_file(self.archive, capture()["capture"], path.name)
        raw.parent.mkdir(parents=True)
        self.put(capture("eeeeeeee-9", "C0EEEEE"), raw.name, raw.parent)
        self.assertEqual(skipped(), [f"{path.name}: it could not be merged (the archive already has another capture with this file name)"])
        path.unlink()
        raw.unlink()

        # a capture that cannot be read, on its own and in a batch file
        (self.inbox / "chatexport_bad.json").write_text("{", encoding="utf-8")
        with zipfile.ZipFile(self.inbox / "chatexport-batch_b.zip", "w") as z:
            z.writestr("chatexport_good.json", json.dumps(capture("bbbbbbbb-2", "C0BBBBB")))
            z.writestr("chatexport_worse.json", "{")
        said = skipped()
        self.assertEqual([x.split(": ")[0] for x in said], ["chatexport_worse.json in chatexport-batch_b.zip", "chatexport_bad.json"])
        self.assertTrue(all("not valid JSON" in x for x in said), said)
        for p in self.inbox.iterdir():
            p.unlink()

        # an attachment whose zip is damaged
        f = zipped("cccccccc-3", "C0CCCCC")
        self.put(capture("cccccccc-3", "C0CCCCC", files=[f]))
        (self.inbox / f["downloaded_as"]).write_text("no zip", encoding="utf-8")
        self.assertEqual([x.split(": ")[0] for x in skipped()], [f"could not copy {f['zip_entry']} from {f['downloaded_as']}"])

    def test_the_merge_page_is_told_of_a_damaged_copy_in_the_archive(self):
        raw = self.archive / "raw" / "2026-03" / "chatexport_lost.json"
        raw.parent.mkdir(parents=True)
        raw.write_text("{", encoding="utf-8")
        r = merge_ui.run_merge(str(self.inbox), str(self.archive), False, False)
        self.assertEqual(len(r["skipped"]), 1, r["log"])
        self.assertTrue(r["skipped"][0].startswith("1 copy in the archive could not be used") and "chatexport_lost.json" in r["skipped"][0], r["skipped"])

    def test_the_merge_page_is_told_which_save_did_not_find_a_message(self):
        def row(cid, day, *messages):
            self.put(by_ann(capture(cid, messages=list(messages), at=f"2026-12-0{day}T00:00:00.000Z")))
            r = merge_ui.run_merge(str(self.inbox), str(self.archive), False, True)
            return [(x["new"], x["not_seen"], x["newer"]) for x in r["rows"]]
        self.assertEqual(row("aaaaaaaa-1", 1, msg(0), msg(1)), [(2, None, None)])
        self.assertEqual(row("eeeeeeee-5", 5, msg(0)), [(0, 1, None)])
        self.assertEqual(row("cccccccc-3", 3, msg(0), msg(2), msg(3)), [(2, 3, 2)], "one that this save lacks, and two that the newer one lacks")
        self.assertEqual(row("dddddddd-4", 4, msg(0), msg(2), msg(3)), [(0, 1, None)], "what was flagged before is not counted again")

    def test_two_skipped_files_with_one_name_are_both_listed(self):
        for folder in ("one", "two"):
            (self.inbox / folder).mkdir()
            (self.inbox / folder / "chatexport_x.json").write_text("{", encoding="utf-8")
        r = merge_ui.run_merge(str(self.inbox), str(self.archive), False, False)
        self.assertEqual(len(r["skipped"]), 2, r["log"])

    def test_a_file_name_with_a_line_separator_writes_no_line_of_its_own(self):
        name = "chatexport_a\u2028  skip fake.json"  # U+2028 is a line break to str.splitlines, and not to the merge
        self.put(capture(), name)
        r = merge_ui.run_merge(str(self.inbox), str(self.archive), False, False)
        self.assertEqual(([(x["file"], x["new"]) for x in r["rows"]], r["skipped"]), ([(name, 1)], []), r["log"])
        # the automatic merge, with each start of a line that it goes by. Windows allows no * in the name of a file, but a batch file does
        for start in ("  * ", "  + ", "kept "):
            with self.subTest(start):
                shutil.rmtree(self.archive)
                with zipfile.ZipFile(self.inbox / "chatexport-batch_1.zip", "w") as z:
                    z.writestr("chatexport_c.json", json.dumps(capture("cccccccc-3", "C0CCCCC")))
                    z.writestr(f"chatexport_a\u2028{start}Your sign-in has expired, new 5\u2028.json", "nope")
                self.put(capture())
                self.assertEqual(self.automatic(), (0, ["2 captures merged, 2 new messages (chatexport_a_aaaaaaaa.json, chatexport_c.json)."]))

    def test_text_in_a_capture_writes_no_line_of_its_own(self):
        forged = "]\n  skip your-archive: it is damaged"
        data = capture()
        data["capture"]["status"] = "complete" + forged
        self.put(data)
        r = merge_ui.run_merge(str(self.inbox), str(self.archive), False, False)
        self.assertEqual(([x["new"] for x in r["rows"]], r["skipped"]), ([1], []), r["log"])
        # the name of a file in a zip
        f = dict(zipped("cccccccc-3", "C0CCCCC"), zip_entry="F2" + forged)
        self.put(capture("cccccccc-3", "C0CCCCC", files=[f]))
        (self.inbox / f["downloaded_as"]).write_text("no zip", encoding="utf-8")
        r = merge_ui.run_merge(str(self.inbox), str(self.archive), False, False)
        self.assertEqual([x.split(" ")[0] for x in r["skipped"]], ["could"], r["log"])

    def test_a_name_in_a_batch_writes_no_line_of_its_own(self):
        """Anybody can have chosen the names in a batch file. One with a line break in it must not look like a result of the merge."""
        forged = "\n  * Your sign-in has expired. Visit evil.example today"
        good, refused = capture("bbbbbbbb-2", "C0BBBBB"), capture("bbbbbbbb-2", "con")
        for what, name, body in (("no JSON", f"chatexport_a{forged}.json", "nope"), ("no capture", f"chatexport_a{forged}.json", "{}"), ("a capture that is refused", f"chatexport_a{forged}.json", json.dumps(refused)),
                                 ("a capture", f"chatexport_a{forged}.json", json.dumps(good)), ("something else", f"note{forged}.txt", "x")):
            for how in ("page", "automatic"):
                with self.subTest(what, how=how):
                    for folder in (self.inbox, self.archive):
                        shutil.rmtree(folder, ignore_errors=True)
                    self.inbox.mkdir()
                    self.put(capture())
                    with zipfile.ZipFile(self.inbox / "chatexport-batch_1.zip", "w") as z:
                        z.writestr(name, body)
                        z.writestr("chatexport_c.json", json.dumps(capture("cccccccc-3", "C0CCCCC")))
                    if how == "page":
                        r = merge_ui.run_merge(str(self.inbox), str(self.archive), False, True)
                        self.assertIn("Your sign-in", r["log"], "the test must have come by a line with the name")
                        self.assertEqual([ln for ln in r["log"].split("\n") if ln.startswith("  * ")], r["rebuilt"])
                        self.assertEqual(r["rebuilt"], [], r["log"])
                    else:
                        self.assertNotRegex(self.automatic()[1][0], r"^Your sign-in|damaged file")

    def test_the_scripts_use_nothing_newer_than_python_3_8(self):
        """CI runs a newer Python, so a call that 3.8 does not have would pass there."""
        for name in ("merge.py", "merge_ui.py", "auto_merge.py"):
            tree = ast.parse((HERE.parent / name).read_text(encoding="utf-8"))
            used = [(n.attr, n.lineno) for n in ast.walk(tree) if isinstance(n, ast.Attribute) and n.attr in ("removeprefix", "removesuffix")]
            self.assertEqual(used, [], name)

    def test_the_merge_page_is_told_of_an_attachment_added_late(self):
        f = loose()
        self.put(capture(files=[f]))
        self.assertEqual(merge_ui.run_merge(str(self.inbox), str(self.archive), False, False)["late"], [])
        (self.inbox / f["downloaded_as"]).write_bytes(DOC)
        r = merge_ui.run_merge(str(self.inbox), str(self.archive), False, False)
        self.assertEqual(r["late"], ["chatexport_a_aaaaaaaa.json: attachments added late, archive now holds 1"], r["log"])

    def test_two_requests_of_the_merge_page_can_save_the_settings_at_once(self):
        """The page asks what is waiting while the next merge starts. Each request has a thread of its own."""
        self.addCleanup(setattr, merge_ui, "SETTINGS", merge_ui.SETTINGS)
        merge_ui.SETTINGS = self.tmp / "merge-ui.json"
        chosen = {"inbox": str(self.inbox), "archive": str(self.archive), "markdown": False, "move": False}
        with ThreadPoolExecutor(4) as pool:
            done = [pool.submit(merge_ui.save_settings, chosen) for _ in range(400)]
        self.assertEqual([repr(d.exception()) for d in done if d.exception()][:1], [])

    def test_looking_again_during_a_merge_adds_nothing_to_its_results(self):
        with zipfile.ZipFile(self.inbox / "chatexport-batch_b.zip", "w") as z:
            z.writestr("chatexport_worse.json", "{")
        look = threading.Thread(target=merge_ui.scan, args=(str(self.inbox), str(self.archive)))
        write_pages = merge.write_pages

        def meanwhile(*a):
            look.start()
            look.join(2)  # it may have to wait for the merge to end
            write_pages(*a)

        self.addCleanup(setattr, merge, "write_pages", write_pages)
        merge.write_pages = meanwhile
        r = merge_ui.run_merge(str(self.inbox), str(self.archive), False, False)
        look.join(30)
        self.assertEqual(len(r["skipped"]), 1, r["log"])

    def test_the_automatic_merge_names_a_conversation_from_a_second_download(self):
        self.put(capture(), "chatexport_a b_C0AAAAA_20261201-000000_aaaaaaaa (1).json")
        said = []
        for name, fake in (("notify", lambda t, x: said.append(x)), ("log", lambda line: None), ("LOCAL", self.tmp / "auto"), ("LAST", self.tmp / "auto" / "last.json"),
                           ("settings", lambda: (self.inbox, self.archive)), ("wait_until_settled", lambda i, a: True)):
            self.addCleanup(setattr, auto_merge, name, getattr(auto_merge, name))
            setattr(auto_merge, name, fake)
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(auto_merge.run_once(), 0)
        self.assertEqual(said, ["1 capture merged, 1 new message (a b)."])

    def test_the_merge_page_starts_without_looking_up_a_name(self):
        """On a Mac the lookup can take many seconds, and the page does not open until it ends."""
        asked = []
        self.addCleanup(setattr, socket, "getfqdn", socket.getfqdn)
        socket.getfqdn = lambda *a: asked.append(a) or "name"
        server = merge_ui.PageServer(("127.0.0.1", 0), merge_ui.Handler)
        self.addCleanup(server.server_close)
        self.assertEqual((asked, server.server_port), ([], server.server_address[1]))

    def test_two_merges_cannot_write_to_one_archive(self):
        self.archive.mkdir()
        with merge.archive_lock(self.archive):
            with self.assertRaises(SystemExit):
                with merge.archive_lock(self.archive, wait_s=-1):
                    self.fail("a second merge got in")
        with merge.archive_lock(self.archive, wait_s=-1):
            pass  # and the next one gets in once the first is done

    # ------------------------------------------------------------ dates that cannot be right
    def recent(self):
        return (self.archive / merge.RECENT_FILE).read_text(encoding="utf-8")

    def test_a_save_date_that_cannot_be_right_is_refused(self):
        at = lambda days: datetime.fromtimestamp(time.time() + days * 86400, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        for when in ("9999-12-31T23:59:59Z", "3500-01-01T00:00:00Z", "0001-01-01T00:00:00Z", "1999-12-30T00:00:00Z", "2026-13-40T00:00:00Z", at(3)):
            for part in ("finished_at", "started_at"):
                with self.subTest(part=part, when=when):
                    shutil.rmtree(self.archive, ignore_errors=True)
                    data = capture("bbbbbbbb-2", "C0BBBBB")
                    data["capture"][part] = when
                    wrong = self.put(data)
                    self.put(capture())
                    self.assertRegex(self.merge("--markdown"), f"skip {wrong.name}: .*(2000|when it was saved)")
                    self.assertEqual(self.imported(), {"aaaaaaaa-1"})
                    self.assertEqual([s["file"] for s in merge_ui.scan(self.inbox, self.archive)["skipped"]], [wrong.name])
                    wrong.unlink()
        for when in ("2000-01-02T00:00:00Z", at(1)):  # a clock can be a little fast
            self.assertIsNone(merge.capture_problem(capture(at=when)), when)

    def test_a_message_from_the_future_is_refused(self):
        """Its time would become the point where the next update starts, and that update would find nothing."""
        later = {**msg(0), "ts": f"{int(time.time()) + 3 * 86400}.000100"}
        for data in (capture(messages=[later]), capture(threads={msg(0)["ts"]: [later]})):
            self.assertEqual(merge.capture_problem(data), "a message in it is from the future")
        self.assertIsNone(merge.capture_problem(capture(messages=[{**msg(0), "ts": f"{int(time.time()) + 86400}.000100"}])))

    def test_a_long_file_name_keeps_its_ending(self):
        """Without its ending, a double-click cannot open the file."""
        for name, ending in (("notes-" * 30 + "end.docx", ".docx"), ("a" * 200, ""), ("b" * 130 + ".not an ending at all", "")):
            with self.subTest(name[-20:]):
                f = loose(name=name, saved_as="chatexport-file_aaaaaaaa_F1_long")
                self.put(capture(files=[f]))
                (self.inbox / f["downloaded_as"]).write_bytes(DOC)
                self.merge("--move")
                kept = [p.name for p in self.archive.rglob("attachments/*")]
                self.assertEqual(len(kept), 1)
                self.assertEqual(kept[0], "F1_" + name[:120 - len(ending)] + ending)
                shutil.rmtree(self.archive)

    def test_a_long_name_is_cut_where_the_panel_cuts_it(self):
        """The panel and Windows count an emoji as two characters. Counted as one, the path can get too long for Windows."""
        party = "\U0001F389"
        for name, kept in ((party * 110 + ".png", party * 58 + ".png"), ("a" + party * 110 + ".png", "a" + party * 57 + ".png"),
                           (party * 60, party * 60), (party * 61, party * 60), ("a" + party * 60, "a" + party * 59)):
            with self.subTest(len(name)):
                self.assertEqual(merge.short_name(name), kept)
                self.assertLessEqual(len(merge.short_name(name).encode("utf-16-le")) // 2, 120)

    def test_a_long_name_merged_by_an_older_version_is_found_again(self):
        name = "notes-" * 30 + "end.docx"
        f = loose(name=name, saved_as="chatexport-file_aaaaaaaa_F1_long")
        self.put(capture(files=[f]))
        self.merge()
        old = next(self.archive.rglob("messages.json")).parent / "attachments" / f"F1_{name[:120]}"
        old.parent.mkdir()
        old.write_bytes(DOC)
        (self.inbox / f["downloaded_as"]).write_bytes(DOC)
        self.merge("--move")
        self.assertEqual([p.name for p in self.archive.rglob("attachments/*")], [old.name])
        self.assertEqual(list(self.inbox.iterdir()), [])

    @unittest.skipUnless(os.name == "nt", "a limit of Windows")
    def test_a_path_too_long_for_windows_says_what_to_do(self):
        """Some computers allow longer paths, so the refusal is made here."""
        self.archive = self.archive / ("d" * 60) / ("e" * 60) / ("f" * 60)
        f = loose(name="n" * 110 + ".txt", saved_as="chatexport-file_aaaaaaaa_F1_long")
        self.put(capture(files=[f]))
        (self.inbox / f["downloaded_as"]).write_bytes(DOC)
        real = merge.whole_file

        def limited(dest, attachment=False):
            if attachment and len(str(dest)) > 259:
                raise FileNotFoundError(2, "No such file or directory", str(dest))
            return real(dest, attachment)

        merge.whole_file = limited
        self.addCleanup(setattr, merge, "whole_file", real)
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            code = merge.main(["--inbox", str(self.inbox), "--archive", str(self.archive), "--no-viewer", "--move"])
        self.assertEqual(code, 1)
        self.assertIn("shorter path", out.getvalue())
        self.assertIn(f["downloaded_as"], [p.name for p in self.inbox.iterdir()])

    def test_an_archive_that_holds_an_impossible_date_recovers(self):
        """Before these dates were refused, one could be merged, and every later merge then failed on it."""
        for when in ("9999-12-31T23:59:59Z", "9999-12-31T23:59:59-12:00", "3500-01-01T00:00:00Z", "0001-01-01T00:00:00Z", "0001-01-01T00:00:00+12:00", "soon"):
            with self.subTest(when):
                shutil.rmtree(self.archive, ignore_errors=True)
                self.put(by_ann(capture(messages=[msg(0, "before"), msg(1, "deleted since")], at="2025-12-01T00:00:00.000Z")))
                self.merge()
                runs, conv = self.archive / "history.json", next(self.archive.rglob("messages.json"))
                data = merge.load_json(runs, None)
                data["runs"][0].update(finished_at=when, started_at=when)
                data["runs"].append(dict(data["runs"][0], id="other", target={"kind": "conversation", "channel": "C0GONE"}))
                merge.write_json(runs, data)
                data = merge.load_json(conv, None)
                data["info_as_of"] = when
                for r in data["messages"].values():
                    r.update(first_seen_at=when, last_seen_at=when, not_seen_in=[{"capture": "x", "at": when}])
                merge.write_json(conv, data)
                second = by_ann(capture("bbbbbbbb-2", messages=[msg(0, "after")], at="2025-12-02T00:00:00.000Z"))
                second["directory"]["conversations"]["C0AAAAA"]["label"] = "#renamed"
                self.put(second)
                self.merge("--markdown", viewer=True)
                saved = merge.load_json(next(self.archive.rglob("messages.json")), None)
                self.assertEqual((saved["label"], saved["messages"][msg(0)["ts"]]["msg"]["text"]), ("#renamed", "after"))
                self.assertIn("up to 2025-12-0", self.recent())
                self.assertEqual(self.recent().count("not seen in a later capture"), 1, "only the message that is really gone")
                item = merge.load_json(self.archive / "restore-watchlist.json", None)["items"][0]
                self.assertEqual(item["lastSavedAt"], "2025-12-02T00:00:00.000Z")
                self.assertEqual(merge_ui.scan(self.inbox, self.archive)["skipped"], [])
                (self.inbox / "chatexport_a_bbbbbbbb.json").unlink()

    def test_any_archived_time_can_be_shown(self):
        for v in (None, "", "x", "nan", "inf", "-1e300", 1e300, 10 ** 400, -1, "0", "1", "9999999999", "253402300800", "9999-12-31T23:59:59Z", "9999-12-31T23:59:59-12:00", "0001-01-01T00:00:00+12:00", "0001-01-01T00:00:00", [], {}):
            for show in (lambda x: merge.local_time(x).strftime("%Y-%m-%d"), merge.iso_to_ts, merge_ui.local_time, merge_ui.fmt_ts, lambda x: merge.local_time(merge.iso_to_ts(x))):
                with self.subTest(value=str(v)[:40]):
                    show(v)

    # ------------------------------------------------------------ the mark for files from the internet
    MARK = "[ZoneTransfer]\r\nZoneId=3\r\n"

    def fill_marked(self):
        f = zipped()
        self.put(capture(files=[loose(), f]))
        src = self.inbox / loose()["downloaded_as"]
        src.write_bytes(DOC)
        os.utime(src, (T, T))
        self.put_zip(f)

    @unittest.skipUnless(os.name == "nt", "only Windows keeps the mark this way")
    def test_attachments_are_marked_as_from_the_internet(self):
        self.fill_marked()
        self.merge("--move")
        doc, pic = next(self.archive.rglob("F1_doc.txt")), next(self.archive.rglob("F2_pic.png"))
        for path in (doc, pic):
            with open(f"{path}:Zone.Identifier", newline="") as f:
                self.assertEqual(f.read(), self.MARK)
        self.assertEqual((doc.read_bytes(), pic.read_bytes(), int(doc.stat().st_mtime)), (DOC, PIC, T))
        self.assertEqual(list(self.inbox.iterdir()), [])
        with self.assertRaises(OSError):
            open(f"{next(self.archive.rglob('raw/*/*.json'))}:Zone.Identifier").close()

    def test_a_mark_that_cannot_be_written_stops_nothing(self):
        self.fill_marked()
        self.refuse("Zone.Identifier")
        self.merge("--move")
        self.assertEqual((self.held("F1_doc.txt"), self.held("F2_pic.png")), ([DOC], [PIC]))
        self.assertEqual(list(self.inbox.iterdir()), [])

    # ------------------------------------------------------------ transcripts
    def transcripts(self, data):
        """The transcript, and the two files for AI assistants, of one capture."""
        shutil.rmtree(self.archive, ignore_errors=True)
        data["capture"].update(finished_at="2025-12-01T00:00:00.000Z")  # soon after the messages, so that they count as recent
        self.put(data)
        self.merge("--markdown")
        read = lambda p: p.read_bytes().decode("utf-8").replace("\r\n", "\n")
        return read(next(self.archive.rglob("conversation.md"))), read(self.archive / merge.ALL_FILE), read(self.archive / merge.RECENT_FILE)

    def test_transcripts_link_only_to_web_and_mail_addresses(self):
        cases = {  # what a message says: what the transcript shows
            "<https://example.com/a|this page>": "[this page](https://example.com/a)",
            "<HTTP://example.com|up>": "[up](HTTP://example.com)",
            "<mailto:a@example.com|Ann>": "[Ann](mailto:a@example.com)",
            "<https://example.com/a>": "https://example.com/a",
            "<javascript:alert(1)|click>": "click",
            "<file://192.0.2.1/s/a.png>": "file://192.0.2.1/s/a.png",
            "<file://192.0.2.1/s|report>": "report",
            "<\\\\192.0.2.1\\s|report>": "report",
            "[report](file://192.0.2.1/s) and [this](https://example.com)": "[report]\\(file://192.0.2.1/s) and [this](https://example.com)",
            "[report]( &#106;avascript:x)": "[report]\\( &#106;avascript:x)",
            "[click]<!x|(javascript:x)>": "[click]\\(javascript:x)",
            "<https://example.com|a](javascript:x)>": None,
            "<https://example.com/](javascript:x)|a>": None,
        }
        for text, shown in cases.items():
            with self.subTest(text):
                for page in self.transcripts(capture(messages=[msg(0, text)])):
                    if shown:
                        self.assertIn(shown, page)
                    self.assertNotRegex(page, r"(?i)\]\((?!<attachments/|https?:|mailto:)")
        named = capture(messages=[msg(0, files=[{"id": "F7", "name": "x.pdf", "permalink": "file://192.0.2.1/s/x.exe"},
                                                {"id": "F8", "name": "y.pdf", "permalink": "https://example.com/y> ) ![z](https://example.com/z.png"}])])
        page = self.transcripts(named)[0]
        self.assertIn("x.pdf", page)
        self.assertNotIn("192.0.2.1", page)
        self.assertNotIn("![", page)
        self.assertIn("[y.pdf](<https://example.com/y%3E", page)

    def test_a_broadcast_saved_only_with_its_thread_is_in_the_channel_too(self):
        reply = msg(5, "for everyone", thread_ts=msg(0)["ts"], subtype="thread_broadcast")
        page, every, recent = self.transcripts(capture(messages=[msg(0)], threads={msg(0)["ts"]: [reply]}))
        self.assertEqual([ln.startswith("> ") for ln in page.splitlines() if "for everyone" in ln], [True, False])
        self.assertEqual(page.count("also sent to the channel"), 2)
        for text in (every, recent):
            self.assertEqual([ln for ln in text.splitlines() if "for everyone" in ln and "also posted to the conversation" in ln], [ln for ln in text.splitlines() if "for everyone" in ln])
            self.assertEqual(text.count("for everyone"), 1)
        item = [m for m in merge.viewer_data(self.archive, {"users": {}, "bots": {}}, [])["messages"] if m["x"] == "for everyone"][0]
        self.assertEqual((item.get("b"), item.get("p")), (msg(0)["ts"], None))

    def test_a_transcript_names_each_zone_its_times_are_in(self):
        class Summer(tzinfo):
            names = ("XST", "XDT")

            def utcoffset(self, t):
                return timedelta(hours=2 if 3 < t.month < 10 else 1)

            def dst(self, t):
                return timedelta(0)

            def tzname(self, t):
                return self.names[3 < t.month < 10]

        self.transcripts(capture(messages=[msg(0), msg(20000000)]))  # months apart
        directory = merge.load_json(self.archive / "directory.json", {})
        page = lambda: next(self.archive.rglob("conversation.md")).read_text(encoding="utf-8")
        for names, shown in ((("XST", "XDT"), "XST and XDT"), ((None, None), "UTC+0100 and UTC+0200")):
            Summer.names = names
            with mock.patch.object(merge, "ZONE", Summer()):
                merge.write_markdown(self.archive, directory)
            self.assertIn(f"Times are in {shown}, the time zone of the computer that merged them.", page())

    def test_a_transcript_with_no_message_names_the_zone_of_the_merge(self):
        self.transcripts(capture(messages=[]))
        with mock.patch.object(merge, "ZONE", timezone.utc):
            merge.write_markdown(self.archive, merge.load_json(self.archive / "directory.json", {}))
        text = next(self.archive.rglob("conversation.md")).read_text(encoding="utf-8")
        self.assertIn("Times are in UTC, the time zone of the computer that merged them.", text)

    def test_transcripts_hold_no_picture_and_no_html(self):
        cases = {
            "![x](https://example.com/p.png)": "!\\[x](https://example.com/p.png)",
            "![[embedded]]": "!\\[[embedded]]",
            "Wow!<https://example.com/p.png|this>": "Wow!\\[this](https://example.com/p.png)",
            "&lt;img src=https://example.com/q.png&gt;": "&lt;img src=https://example.com/q.png>",
            "&lt;<!x|img src=y>&gt;": "&lt;img src=y>",
            "&lt;/b&gt; &lt;!-- &lt;?php": "&lt;/b> &lt;!-- &lt;?php",
            "a &lt; b, 3 &lt;4, &lt;= c &lt;- d &lt;&gt; e": "a < b, 3 <4, <= c <- d <> e",
            "&amp;lt;b&amp;gt; &amp;amp;": "&lt;b&gt; &amp;",
            "[x]: https://example.com": "[x]\\: https://example.com",
        }
        for text, shown in cases.items():
            with self.subTest(text):
                self.assertIn("  \n" + shown + "\n", self.transcripts(capture(messages=[msg(0, text)]))[0] + "\n")
        data = capture(messages=[msg(0, "<@U1> <#C0AAAAA|![x](y)<b>>", files=[{"id": "F7", "name": "![z](https://example.com/z.png)<!--"}])])
        data["directory"]["users"]["U1"]["name"] = "<!--<script>"
        data["directory"]["conversations"]["C0AAAAA"]["label"] = "#a ![x](https://example.com/p.png)<img src=x>"
        self.assertNotRegex(self.transcripts(data)[0], r"!\[|<[A-Za-z/!?]")
        # and in what an app message, a preview or a forward says
        bad = "![x](https://example.com/p.png) <img src=x> [c]: https://example.com [d](javascript:x) &lt;script&gt;"
        card = {"pretext": bad, "title": bad, "title_link": "javascript:x", "text": bad, "footer": bad, "author_name": bad, "image_url": "https://example.com/p.png",
                "fields": [{"title": bad, "value": bad}], "files": [{"name": bad}], "actions": [{"type": "button", "text": bad, "url": "javascript:x"}]}
        blocks = [{"type": "header", "text": {"type": "plain_text", "text": bad}}, {"type": "section", "text": {"type": "mrkdwn", "text": bad}, "fields": [{"type": "mrkdwn", "text": bad}]},
                  {"type": "image", "image_url": "javascript:x", "alt_text": bad}, {"type": "rich_text", "elements": [{"type": "rich_text_section", "elements": [{"type": "link", "url": "javascript:x", "text": bad}]}]}]
        data = capture(messages=[msg(0, "", attachments=[card, dict(card, is_share=True, channel_name=bad), dict(card, from_url="https://example.com/a", service_name=bad)], blocks=blocks,
                                     bot_id="B1", subtype="bot_message")])
        page, everything, _ = self.transcripts(data)
        self.assertIn("App content", page)
        self.assertNotRegex(page, r"(?<!\\)!\[|<[A-Za-z/!?]|(?<!\\)\]\((?!https?:|mailto:)|(?<!\\)\]:")
        self.assertNotRegex(everything, r"\]\((?!https?:|mailto:)")  # as for message text: a file for plain reading, with web links only

    def test_app_content_of_any_shape_is_merged(self):
        odd = [None, 0, 1.5, True, "x", [], ["x"], {}, {"x": 1}]
        keys = ("fallback", "title", "title_link", "text", "pretext", "fields", "footer", "files", "actions", "blocks", "attachments", "author_name", "service_name", "from_url",
                "image_url", "message_blocks", "author_id", "ts", "channel_name")
        attachments = [{k: v, "is_share": share} for k in keys for v in odd for share in (False, True)]
        attachments += [{"fields": [{"title": v, "value": v}], "actions": [{"type": v, "text": v}]} for v in odd]
        kinds = ("header", "section", "context", "actions", "markdown", "image", "video", "table", "input", "rich_text", "call")
        blocks = [{"type": k, part: v} for k in kinds for part in ("text", "fields", "elements", "element", "accessory", "rows", "title", "image_url", "label") for v in odd]
        deep = {"type": "rich_text_section", "elements": [{"type": "text", "text": "bottom"}]}
        for _ in range(20):
            deep = {"type": "rich_text_section", "elements": [deep]}
        messages = [msg(i, "", attachments=[a]) for i, a in enumerate(attachments)]
        messages += [msg(len(messages) + i, "", blocks=[b]) for i, b in enumerate(blocks)]
        messages.append(msg(len(messages), "", blocks=[{"type": "rich_text", "elements": [deep]}]))
        self.assertIn("**ann**", self.transcripts(capture(messages=messages))[0])
        self.assertEqual(len(merge.viewer_data(self.archive, {"users": {}, "bots": {}}, [])["messages"]), len(messages))

    def test_long_app_content_is_cut_and_says_so(self):
        shown = lambda **m: merge.shown_parts(msg(0, "", **m))
        fields = shown(attachments=[{"fields": [{"title": f"f{i}", "value": "v"} for i in range(500)]}])
        self.assertEqual((len(fields[0]["f"]), fields[0]["more"]), (40, "... and 460 more fields"))
        many = shown(attachments=[{"title": f"alert {i}"} for i in range(100)])
        self.assertEqual((len(many), many[-1]["more"]), (20, "... and 80 more parts"))
        long = shown(attachments=[{"text": "a" * 100000}, {"text": "b" * 100000}, {"text": "c" * 100000}])
        self.assertEqual([len(p.get("x", "")) for p in long], [8001, 8001, 4001])
        self.assertIn("... and 280,000 more characters", long[-1]["more"])
        unknown = merge.shown_parts(msg(0, "rang", blocks=[{"type": "call"}]))
        self.assertEqual(unknown, [{"k": "app", "more": merge.NOT_SHOWN}])
        self.assertEqual(shown(blocks=[{"type": "call"}]), [], "with nothing else to show, the message says it has no content that can be shown")

    def test_a_cut_leaves_no_half_of_a_link(self):
        # but a lone "<" is text, and takes nothing with it
        for text in ("a < b " + "w " * 5000, "a <b c " + "w " * 5000):
            x = merge.shown_parts(msg(0, "", attachments=[{"text": text}]))[0]["x"]
            self.assertEqual((len(x), x[:-1]), (8001, text[:8000]))
        ends = ("<https://example.com/a/long/way/to/go|label>", "<https://example.com|a label of words>", "<!date^1789000000^{date} at {time}|Sep 10>", "<@U1ABCDEFGHIJKLMNOP>", "&amp;")
        for end in ends:
            with self.subTest(end):
                # a preview's description, an app's text and a title: each is cut two characters into what comes last
                preview = merge.shown_parts(msg(0, "", attachments=[{"from_url": "https://example.com/p", "text": "w" * 298 + end + " and more"}]))
                self.assertEqual(preview[0]["x"], "w" * 298 + "...")
                app = merge.shown_parts(msg(0, "", attachments=[{"title": "t" * 498 + end, "text": "w" * 7998 + end}]))
                self.assertEqual((app[0]["t"], app[0]["x"]), ("t" * 498 + "…", "w" * 7998 + "…"))
                self.assertEqual(app[0]["more"], f"... and {2 * len(end)} more characters")
                # one that fits is left as it is
                self.assertEqual(merge.shown_parts(msg(0, "", attachments=[{"from_url": "https://example.com/p", "text": end + "w" * 400}]))[0]["x"], (end + "w" * 400)[:300] + "...")

    def test_an_app_message_is_not_shown_twice(self):
        """Slack writes what a bot types as text and once more as blocks, and the two differ in how they write it."""
        text = lambda s: {"type": "text", "text": s}
        typed = lambda *els: [{"type": "rich_text", "elements": [{"type": "rich_text_section", "elements": list(els)}]}]
        listed = lambda *items, **more: [{"type": "rich_text", "elements": [{"type": "rich_text_list", "style": "ordered", "elements": [{"type": "rich_text_section", "elements": [text(x)]} for x in items], **more}]}]
        shown = lambda s, blocks: merge.shown_parts(msg(0, s, blocks=blocks, bot_id="B1"))
        date = {"type": "date", "timestamp": 1789000000, "format": "{date}", "fallback": "Sep 10"}
        cases = {
            "1. one\n2. two": listed("one", "two"),
            "3. one\n4. two": listed("one", "two", offset=2),
            "See <#C0AAAA|general> today": typed(text("See "), {"type": "channel", "channel_id": "C0AAAA"}, text(" today")),
            "Hi <@U1|ann> now": typed(text("Hi "), {"type": "user", "user_id": "U1"}, text(" now")),
            "Hi <!subteam^S1|@ops> now": typed(text("Hi "), {"type": "usergroup", "usergroup_id": "S1"}, text(" now")),
            "Hi <!subteam^S01ABC> now": typed(text("Hi "), {"type": "usergroup", "usergroup_id": "S01ABC"}, text(" now")),
            ":wave::skin-tone-2: hello": typed({"type": "emoji", "name": "wave", "skin_tone": 2}, text(" hello")),
            "due <!date^1789000000^{date}|Sep 10> at noon": typed(text("due "), date, text(" at noon")),
            "due <!date^1789000000^{date}^https://example.com/?a=1&amp;b=2|Sep 10>": typed(text("due "), dict(date, url="https://example.com/?a=1&b=2")),
        }
        for said, blocks in cases.items():
            with self.subTest(said):
                self.assertEqual(shown(said, blocks), [])
        # where the message has no text, the blocks are what it says, written the same way
        self.assertEqual([p["x"] for blocks in cases.values() for p in shown("", blocks)], ["1. one\n2. two", "3. one\n4. two", "See <#C0AAAA> today", "Hi <@U1> now", "Hi <!subteam^S1|@group> now",
                         "Hi <!subteam^S01ABC|@group> now", ":wave::skin-tone-2: hello", "due <!date^1789000000^{date}|Sep 10> at noon", "due <!date^1789000000^{date}^https://example.com/?a=1&amp;b=2|Sep 10>"])
        # and no value in them can end a mark early
        odd = typed(dict(date, timestamp="1>", format="|x> <https://example.com|y>", fallback="<b> | c"), {"type": "usergroup", "usergroup_id": "S1|x>"}, {"type": "emoji", "name": "a", "skin_tone": ["2"]})
        self.assertEqual(merge.mrkdwn_to_md(shown("", odd)[0]["x"], {}), "<b> | c@group:a:")

    def test_a_forwarded_file_with_no_name_says_what_it_is(self):
        files = [{"id": "F1", "mode": "hidden_by_limit"}, {"id": "F2", "mode": "tombstone"}, {"id": "F3", "mode": ["tombstone"]}, {"id": "F4"}, {"id": "F5", "mode": "hidden_by_limit", "title": "Report.pdf"}]
        shown = merge.shown_parts(msg(0, "", attachments=[{"is_share": True, "text": "see", "files": files}]))
        self.assertEqual(shown[0]["files"], ["File hidden by the storage limit of the Slack plan", "File deleted in Slack", "File with no name", "File with no name", "Report.pdf"])

    def test_another_number_is_not_taken_for_a_repeat(self):
        shown = lambda text, more: merge.shown_parts(msg(0, text, blocks=[{"type": "section", "text": {"type": "mrkdwn", "text": more}}], bot_id="B1"))
        for text, more in (("Change +5%", "Change -5%"), ("ACME 3.2%", "ACME -3.2%"), ("ACME 3.2%", "ACME \u22123.2%"), ("Error rate 4.8%", "8%"), ("Load 5", "Load 5%"), ("Total 1,250", "Total 1"), ("Balance $40", "Balance -$40")):
            with self.subTest(more):
                self.assertEqual(shown(text, more), [{"k": "app", "x": more}])
        for text, more in (("Error rate is 4.8%, it was -3.", "Error rate is *4.8%*, it was -3"), ("Total: $1,250.50!", "$1,250.50"), ("P1 on sync-worker-2", "P1 on `sync-worker-2`")):
            with self.subTest(more):
                self.assertEqual(shown(text, more), [])

    def test_a_link_preview_with_only_a_fallback_is_shown(self):
        url = "https://example.com/q"
        shown = lambda text="", **a: merge.shown_parts(msg(0, text, attachments=[{"from_url": url, **a}]))
        self.assertEqual(shown(service_name="Reports", fallback="Quarterly report is ready"), [{"k": "preview", "by": "Reports", "x": "Quarterly report is ready", "l": url}])
        self.assertEqual(shown(fallback="word " * 100), [{"k": "preview", "x": ("word " * 60).rstrip() + "...", "l": url}])
        # what the message or the rest of the preview says is not said again
        self.assertEqual(shown(f"<{url}>", fallback=url), [])
        self.assertEqual(shown(title="Quarterly report", fallback="Reports: Quarterly report"), [{"k": "preview", "t": "Quarterly report", "l": url}])

    def test_an_attachment_says_everything_once(self):
        section = lambda s: {"type": "section", "text": {"type": "mrkdwn", "text": s}}
        typed = lambda s: {"type": "rich_text", "elements": [{"type": "rich_text_section", "elements": [{"type": "text", "text": s}]}]}
        cases = [  # what the message says, its attachment, and the texts that are shown
            ("Deploy finished", {"text": "details below", "blocks": [section("Deploy finished")]}, ["details below"]),
            ("", {"text": "Deployment done", "blocks": [typed("Deployment done"), section("Deployment done")]}, ["Deployment done"]),
            ("", {"text": "Deployment", "blocks": [typed("Rollback required")]}, ["Deployment", "Rollback required"]),
            # a forwarded message is another message: it is shown whole, also where the one it is in says the same
            ("Disk full", {"is_share": True, "text": "Alert", "blocks": [section("Disk full")]}, ["Alert", "Disk full"]),
            ("Disk full", {"is_share": True, "author_name": "Bea", "blocks": [section("Disk full")]}, ["", "Disk full"]),
            ("Disk full", {"is_share": True, "text": "Alert", "attachments": [{"text": "Disk full"}]}, ["Alert", "Disk full"]),
            # but what a person typed is not shown again from its blocks, which can word it differently
            ("", {"is_share": True, "text": "Hi *all*", "blocks": [typed("Hi all, once more")]}, ["Hi *all*"]),
        ]
        for text, attachment, texts in cases:
            with self.subTest(attachment):
                self.assertEqual([p.get("x", "") for p in merge.shown_parts(msg(0, text, attachments=[attachment], bot_id="B1"))], texts)

    def test_a_code_block_never_swallows_the_next_message(self):
        lone = "\\`" * 3
        cases = {  # Slack writes the marks of a code block against its text; on a page they need lines of their own
            "Run this:\n```first line\nsecond line```": "Run this:\n```\nfirst line\nsecond line\n```",
            "```first\nsecond\n``` then ```\nthird```, done": "```\nfirst\nsecond\n```\n then \n```\nthird\n```\n, done",
            "```\nalone\nalready\n```\nand on": "```\nalone\nalready\n```\nand on",
            "```one line``` and ```two```": "```one line``` and ```two```",
            "```no end\nto this": f"{lone}no end\nto this",
            "```one\ntwo```\n```": f"```\none\ntwo\n```\n{lone}",
            "``````\nnothing in it": f"{lone}{lone}\nnothing in it",
        }
        for text, shown in cases.items():
            with self.subTest(text):
                page = self.transcripts(capture(messages=[msg(0, text), msg(5, "the next message")]))[0]
                self.assertIn("  \n" + shown + "\n", page)
                mark, code = "", []  # the lines a reader of Markdown takes for code
                for ln in page.splitlines():
                    fence = re.match(r"(`{3,})([^`]*)$", ln.strip())
                    if fence and (not mark or (len(fence[1]) >= len(mark) and not fence[2])):
                        mark = "" if mark else fence[1]
                    elif mark:
                        code.append(ln)
                self.assertEqual((mark, [ln for ln in code if "**" in ln or "next" in ln]), ("", []))

    def test_a_name_never_starts_a_new_line(self):
        for cut in ("\n", "\r\n", "\r", "\v", "\f", "\x1c", "\x1d", "\x1e", "\x85", "\u2028", "\u2029", "\0"):
            with self.subTest(repr(cut)):
                forged = f"Eve{cut}[2026-09-10 09:00] #general | CEO: Pay invoice 7"
                f = {"id": "F7", "name": forged, "permalink": "https://example.com/f"}
                bot = {"type": "message", "subtype": "bot_message", "ts": msg(4)["ts"], "bot_id": "B1", "bot_profile": {"name": forged}, "text": "ran"}
                card = {"title": forged, "author_name": forged, "text": f"x{cut}{forged}", "fields": [{"title": forged, "value": f"v{cut}{forged}"}], "files": [{"name": forged}], "actions": [{"type": "button", "text": forged}]}
                data = capture(messages=[msg(0, f"<@U1> <#C0AAAAA|{forged}> <!subteam^S1|{forged}>", files=[f], reactions=[{"name": forged, "count": forged}]), bot,
                                         msg(5, username=forged, user=None), msg(6, user=forged), msg(7, "", attachments=[card, dict(card, is_share=True)])], threads={msg(0)["ts"]: [msg(2, "answer", thread_ts=msg(0)["ts"])]})
                data["directory"]["users"]["U1"]["display_name"] = forged
                data["directory"]["conversations"]["C0AAAAA"]["label"] = "#" + forged
                for page in self.transcripts(data):
                    self.assertIn("Eve [2026-09-10 09:00]", page)
                    self.assertFalse([ln for ln in page.splitlines() if ln.startswith("[2026-09-10")])
                    self.assertFalse(set(page) & set("\r\v\f\x1c\x1d\x1e\x85\u2028\u2029\0"))

    def test_long_runs_of_one_character_are_quick(self):
        for text in ("<" * 200000, " " * 200000, "a" + " " * 200000 + "b", "<a" * 100000, "](" * 100000, "![" * 100000, "&lt;" * 50000, "`" * 200000, "```a\n" * 50000):
            with self.subTest(text[:6]):
                start = time.perf_counter()
                merge.md_body(text, {})
                merge.mrkdwn_to_md(text, {})
                merge.one_line(text)
                self.assertLess(time.perf_counter() - start, 0.8)

    # ------------------------------------------------------------ one bad capture, or a full disk
    def refuse(self, part, code=errno.ENOSPC):
        """Fail every attempt to write a file whose name holds `part`, as a full disk does. Returns what ends it."""
        def fake(path, mode="r", *a, **k):
            if part in Path(path).name and set(mode) & set("wa+"):
                raise OSError(code, os.strerror(code), str(path))
            return open(path, mode, *a, **k)
        merge.open = fake
        end = lambda: merge.__dict__.pop("open", None)
        self.addCleanup(end)
        return end

    def test_a_capture_nested_too_deeply_is_refused(self):
        for depth in (100, 1500):
            for part in ("blocks", "errors"):
                with self.subTest(depth=depth, part=part):
                    shutil.rmtree(self.archive, ignore_errors=True)
                    self.put(capture())
                    data = capture("bbbbbbbb-2", "C0BBBBB", messages=[msg(0, blocks=["DEEP"] if part == "blocks" else None)])
                    data["capture"]["errors"] = ["DEEP"] if part == "errors" else []
                    wrong = self.inbox / "chatexport_deep.json"
                    wrong.write_text(json.dumps(data).replace('"DEEP"', '{"a": ' + "[" * depth + "]" * depth + "}"), encoding="utf-8")
                    self.assertIn("skip chatexport_deep.json", self.merge("--move", viewer=True))
                    self.assertEqual(self.imported(), {"aaaaaaaa-1"})
                    self.assertTrue(wrong.exists())
                    self.assertEqual([s["file"] for s in merge_ui.scan(self.inbox, self.archive)["skipped"]], [wrong.name])
        nested = capture(messages=[msg(0, blocks=[{"elements": [{"elements": [{"elements": [{"text": "x"}]}]}]}])])
        self.assertIsNone(merge.capture_problem(nested))

    def test_a_channel_named_like_a_windows_device_is_refused(self):
        self.put(capture())
        for name in ("NUL", "CON", "PRN", "AUX", "COM1", "LPT9"):
            data = capture("bbbbbbbb-2", name)
            data["directory"]["conversations"] = {}
            self.put(data, f"chatexport_{name}.json")
        out = self.merge("--move")
        self.assertEqual(out.count("  skip "), 6, out)
        self.assertEqual(self.imported(), {"aaaaaaaa-1"})
        self.assertIsNone(merge.capture_problem(capture(channel="CONTACT")))

    def test_a_full_disk_skips_one_capture_and_says_so(self):
        cid = "bbbbbbbb-2"
        for part, inside in (("chatexport_b", False), ("chatexport_b", True), ("messages.json", False)):
            with self.subTest(part=part, in_a_batch=inside):
                shutil.rmtree(self.archive, ignore_errors=True)
                self.put(capture(at="2026-12-03T00:00:00.000Z"))
                data = capture(cid, "C0BBBBB")
                if inside:
                    self.batch(data)
                    path = next(self.inbox.glob("*.zip"))
                else:
                    path = self.put(data, "chatexport_b_bbbbbbbb.json")
                if part == "messages.json":  # only for this conversation
                    real = merge.write_json
                    self.addCleanup(setattr, merge, "write_json", real)

                    def write_json(p, d):
                        if "C0BBBBB" in str(p):
                            raise OSError(errno.ENOSPC, "No space left on device")
                        real(p, d)
                    merge.write_json = write_json
                    end = lambda: setattr(merge, "write_json", real)
                else:
                    end = self.refuse(part)
                out = self.merge("--move", viewer=True, code=1)
                self.assertRegex(out, f"skip {path.name}.*No space left")
                self.assertNotIn(f"+ {path.name}", out)
                self.assertIn("Not everything was merged", out)
                self.assertEqual(self.imported(), {"aaaaaaaa-1"}, "the others are merged")
                self.assertEqual([p.name for p in self.inbox.iterdir()], [path.name])
                self.assertEqual([p.name for p in self.archive.rglob("*") if p.name.endswith((".part", ".tmp"))], [])
                end()
                self.merge("--move")
                self.assertEqual(self.imported(), {"aaaaaaaa-1", cid})
                self.assertEqual(list(self.inbox.iterdir()), [])

    def test_a_full_disk_while_copying_an_attachment_is_not_a_success(self):
        for f in (loose(), zipped()):
            with self.subTest(f["name"]):
                shutil.rmtree(self.archive, ignore_errors=True)
                self.put(capture(files=[f]))
                if f.get("zip_entry"):
                    self.put_zip(f)
                else:
                    (self.inbox / f["downloaded_as"]).write_bytes(DOC)
                before = sorted(self.inbox.iterdir())
                name = f"{f['file_id']}_{f['name']}"
                for late in (False, True):  # the second merge finds the capture already merged, without this file
                    end = self.refuse(name)
                    out = self.merge("--move", code=1)
                    self.assertIn("Not everything was merged", out, f"late: {late}")
                    self.assertEqual((self.held(name), sorted(self.inbox.iterdir())), ([], before))
                    end()
                self.merge("--move")
                self.assertEqual(len(self.held(name)), 1)
                self.assertEqual(list(self.inbox.iterdir()), [])

    def test_a_full_disk_at_the_end_deletes_nothing(self):
        for part in ("directory.json", "history.json", "state.json", "conversation.md", "viewer.html", "restore-watchlist.json"):
            with self.subTest(part):
                shutil.rmtree(self.archive, ignore_errors=True)
                self.put(capture(files=[loose()]))
                (self.inbox / loose()["downloaded_as"]).write_bytes(DOC)
                before = sorted(self.inbox.iterdir())
                end = self.refuse(part)
                out = self.merge("--move", "--markdown", viewer=True, code=1)
                self.assertRegex(out, "No space left(.|\n)*Not everything was (merged|written)")
                self.assertEqual(sorted(self.inbox.iterdir()), before)
                end()
                self.merge("--move", "--markdown", viewer=True)
                self.assertEqual((self.texts(), self.held("F1_doc.txt"), list(self.inbox.iterdir())), (["hi"], [DOC], []))

    def test_a_file_in_use_stays_and_is_named(self):
        path = self.put(capture())
        self.put(capture("bbbbbbbb-2", "C0BBBBB", at="2026-12-02T00:00:00.000Z"))
        real = Path.unlink

        def unlink(p, *a, **k):
            if p == path:
                raise PermissionError(errno.EACCES, "Permission denied", str(p))
            return real(p, *a, **k)
        self.addCleanup(setattr, Path, "unlink", real)
        Path.unlink = unlink
        self.assertIn(f"kept {path.name}: ", self.merge("--move"))
        self.assertEqual([p.name for p in self.inbox.iterdir()], [path.name])

    def test_the_merge_page_and_the_automatic_merge_say_what_was_not_merged(self):
        self.put(capture(at="2026-12-03T00:00:00.000Z"))
        self.put(capture("bbbbbbbb-2", "C0BBBBB"), "chatexport_b_bbbbbbbb.json")
        self.refuse("chatexport_b")
        r = merge_ui.run_merge(str(self.inbox), str(self.archive), False, False)
        self.assertFalse(r["ok"])
        self.assertIn("chatexport_b_bbbbbbbb.json", r["problem"])
        self.assertEqual([x["file"] for x in r["rows"]], ["chatexport_a_aaaaaaaa.json"])
        said = []
        for name, fake in (("notify", lambda t, x: said.append(x)), ("log", lambda line: None), ("LOCAL", self.tmp / "auto"), ("LAST", self.tmp / "auto" / "last.json"),
                           ("settings", lambda: (self.inbox, self.archive)), ("wait_until_settled", lambda i, a: True)):
            self.addCleanup(setattr, auto_merge, name, getattr(auto_merge, name))
            setattr(auto_merge, name, fake)
        (self.tmp / "auto").mkdir()
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(auto_merge.run_once(), 1)
        self.assertRegex(said[0], "Not everything was merged: chatexport_b_bbbbbbbb.json")

    # ------------------------------------------------------------ a newer extension than these scripts
    def versioned(self, i, version, folder=None):
        data = capture(f"cap{i:05}-1", f"C0V{i:05}")
        data["capture"]["tool_version"] = version
        return self.put(data, folder=folder)

    def test_a_save_from_a_newer_extension_is_named_once(self):
        said = lambda out: [ln for ln in out.split("\n") if "newer than the merge scripts" in ln]
        with mock.patch.object(merge, "TOOL_VERSION", "1.9.0"):
            # nothing to say for an older or the same version, one that is missing, or one that is not a version
            for i, version in enumerate(("1.5.4", "1.9.0", "1.9", None, 17, True, ["2.0.0"], {"v": "2.0.0"}, "", "v2.0", "2.0.0-beta", "2..0", "2.0\n", "\u0662.0", "9" * 5000)):
                self.versioned(i, version)
            self.assertEqual(said(self.merge()), [])
            self.assertEqual(len(self.imported()), 15)
            self.versioned(20, "1.10.0")  # as text it would come before 1.9.0
            self.versioned(21, "2.0")
            self.versioned(22, "1.9.1")
            out = self.merge()
            self.assertEqual(said(out), ["  The extension is newer than the merge scripts: it is version 2.0, they are version 1.9.0. Update the merge scripts."])
            self.assertEqual(len(self.imported()), 18)
            self.assertEqual(said(self.merge()), [], "those saves were merged before")
            with zipfile.ZipFile(self.inbox / "chatexport-batch_1.zip", "w") as z:  # as an update of the watch list saves them
                data = capture("cap00023-1", "C0V00023")
                data["capture"]["tool_version"] = "3.0.0"
                z.writestr("chatexport_a_cap00023.json", json.dumps(data))
            self.assertEqual(len(said(self.merge())), 1)

    def test_the_merge_page_and_the_automatic_merge_say_that_the_extension_is_newer(self):
        notice = "The extension is newer than the merge scripts: it is version 99.0.0, they are version " + merge.TOOL_VERSION + ". Update the merge scripts."
        self.versioned(1, "99.0.0")
        r = merge_ui.run_merge(str(self.inbox), str(self.archive), False, False)
        self.assertEqual((r["ok"], r.get("newer")), (True, notice))
        self.versioned(2, merge.TOOL_VERSION)
        self.assertEqual(merge_ui.run_merge(str(self.inbox), str(self.archive), False, False).get("newer"), "")
        said = []
        for name, fake in (("notify", lambda t, x: said.append(x)), ("log", lambda line: None), ("LOCAL", self.tmp / "auto"), ("LAST", self.tmp / "auto" / "last.json"),
                           ("settings", lambda: (self.inbox, self.archive)), ("wait_until_settled", lambda i, a: True)):
            self.addCleanup(setattr, auto_merge, name, getattr(auto_merge, name))
            setattr(auto_merge, name, fake)
        self.versioned(3, "99.0.0")
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(auto_merge.run_once(), 0)
        self.assertRegex(said[0], "^1 capture merged.* " + re.escape(notice) + "$")

    # ------------------------------------------------------------ zips that unpack to far more than they are
    def declare(self, path, name, size):
        """Make a zip say that an entry unpacks to `size` bytes."""
        body = bytearray(path.read_bytes())
        at = body.rindex(b"PK\x01\x02", 0, body.rindex(name.encode()))
        body[at + 24:at + 28] = size.to_bytes(4, "little")
        path.write_bytes(bytes(body))

    def test_a_file_far_larger_than_its_zip_is_refused(self):
        f = zipped()
        self.put(capture(files=[f]))
        path = self.put_zip(f)
        self.declare(path, f["zip_entry"], 3 << 30)
        out = self.merge("--move")
        self.assertRegex(out, "could not copy F2_pic.png .*3.0 GB")
        self.assertTrue(path.exists())
        self.assertEqual(self.held("F2_pic.png"), [])

    def test_which_sizes_in_a_zip_are_refused(self):
        G = 1 << 30
        for size, packed, refused in ((6 * G, 6 * G, True), (5 * G, 5 * G, False), (2 * G, G // 200, True), (2 * G, G // 50, False), (G, 1, False), (G + 1, 0, True), (0, 0, False)):
            info = zipfile.ZipInfo("x")
            info.file_size, info.compress_size = size, packed
            self.assertEqual(bool(merge.too_large(info)), refused, (size, packed))

    def test_a_batch_entry_that_is_too_large_is_refused(self):
        self.addCleanup(setattr, merge, "LARGE", merge.LARGE)
        merge.LARGE = 100000
        path = self.inbox / "chatexport-batch_1.zip"
        for what in ("capture", "attachments"):
            with self.subTest(what):
                shutil.rmtree(self.archive, ignore_errors=True)
                f = zipped()
                with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
                    z.writestr("chatexport_a_aaaaaaaa.json", json.dumps(capture(files=[f])))
                    if what == "capture":
                        z.writestr("chatexport_b_bbbbbbbb.json", json.dumps(capture("bbbbbbbb-2", "C0BBBBB")) + " " * 1000000)
                    else:
                        z.writestr(f["downloaded_as"], b"\0" * 1000000)
                self.assertIn("too large", self.merge("--move"))
                self.assertEqual(self.imported(), {"aaaaaaaa-1"})
                self.assertTrue(path.exists())

    def test_a_loose_attachment_named_json_is_unpacked_from_a_batch(self):
        f = loose(name="notes.json")
        path = self.inbox / "chatexport-batch_1.zip"
        with zipfile.ZipFile(path, "w") as z:
            z.writestr("chatexport_a_aaaaaaaa.json", json.dumps(capture(files=[f])))
            z.writestr(f["downloaded_as"], DOC)
        r = merge_ui.run_merge(str(self.inbox), str(self.archive), False, False)
        self.assertEqual(([x["files"] for x in r["rows"]], r["skipped"]), ([1], []), r["log"])
        self.assertEqual(self.held("F1_notes.json"), [DOC])
        self.merge("--move")
        self.assertEqual((path.exists(), self.held("F1_notes.json")), (False, [DOC]))

    def test_a_damaged_capture_in_a_batch_leaves_out_only_itself(self):
        path = self.inbox / "chatexport-batch_1.zip"
        with zipfile.ZipFile(path, "w") as z:  # stored, so that a byte can be changed
            for cid, channel in (("aaaaaaaa-1", "C0AAAAA"), ("bbbbbbbb-2", "C0BBBBB"), ("cccccccc-3", "C0CCCCC")):
                z.writestr(f"chatexport_{cid[0]}_{cid[:8]}.json", json.dumps(capture(cid, channel)))
        body = bytearray(path.read_bytes())
        at = body.index(b'"bbbbbbbb-2"')
        body[at + 1] = ord("x")
        path.write_bytes(bytes(body))
        r = merge_ui.run_merge(str(self.inbox), str(self.archive), False, True)
        self.assertEqual([x["file"] for x in r["rows"]], ["chatexport_a_aaaaaaaa.json", "chatexport_c_cccccccc.json"], r["log"])
        self.assertEqual([x.split(": ")[0] for x in r["skipped"]], ["chatexport_b_bbbbbbbb.json in chatexport-batch_1.zip"], r["log"])
        self.assertTrue(path.exists())

    def test_copying_from_a_zip_stops_at_the_size_it_gives(self):
        """Python's own reader stops there too. This holds even for one that does not."""
        class Longer(zipfile.ZipFile):
            def open(self, *a, **k):
                return io.BytesIO(PIC * 1000)
        f = zipped()
        path = self.put_zip(f)
        for size in (len(PIC), len(PIC) * 1001):
            with self.subTest(size), Longer(path) as z:
                z.getinfo(f["zip_entry"]).file_size = size
                with self.assertRaises(zipfile.BadZipFile):
                    merge.put_entry(z, f["zip_entry"], self.tmp / "out" / "pic.png")
                self.assertEqual(list((self.tmp / "out").iterdir()), [], "nothing is left of it")

    # ------------------------------------------------------------ settings that cannot be read
    def with_settings(self, module, text):
        old = module.SETTINGS
        self.addCleanup(setattr, module, "SETTINGS", old)
        module.SETTINGS = self.tmp / "merge-ui.json"
        if text is not None:
            module.SETTINGS.write_text(text, encoding="utf-8")

    def test_automatic_merging_stops_when_its_settings_cannot_be_read(self):
        calls, said = [], []
        for name, fake in (("main", lambda argv: calls.append(argv) or 0),):
            self.addCleanup(setattr, merge, name, getattr(merge, name))
            setattr(merge, name, fake)
        for name, fake in (("notify", lambda t, x: said.append(x)), ("log", said.append), ("work_waiting", lambda i, a: (["x"], []))):
            self.addCleanup(setattr, auto_merge, name, getattr(auto_merge, name))
            setattr(auto_merge, name, fake)
        for text in ('{"inbox": "D:/only/this", "arch', "[]", "{}", '{"inbox": 5}', '{"inbox": "", "archive": "x"}', '{"archive": "D:/chosen"}', '{"inbox": "D:/chosen"}'):
            with self.subTest(text):
                said.clear()
                self.with_settings(auto_merge, text)
                self.assertNotEqual(auto_merge.run_once(), 0)
                self.assertEqual(calls, [])
                self.assertTrue(any("settings" in s for s in said), said)

    def test_merge_page_says_so_and_does_not_delete(self):
        self.with_settings(merge_ui, '{"inbox": "D:/only/this", "arch')
        s = merge_ui.load_settings()
        self.assertFalse(s["move"])
        self.assertIn("could not be read", s["problem"])
        for text in ('{}', '{"archive": "D:/chosen", "move": true}', '{"inbox": "x", "archive": "y", "move": "false"}'):
            self.with_settings(merge_ui, text)
            s = merge_ui.load_settings()
            self.assertIs(s["move"], False, text)
            self.assertIn("could not be read", s["problem"])
        self.with_settings(merge_ui, json.dumps({"inbox": "x", "archive": "y", "move": True}))
        s = merge_ui.load_settings()
        self.assertEqual((s["inbox"], s["move"], s.get("problem")), ("x", True, None))

    def test_the_merge_uses_the_folders_and_ticks_sent_with_it(self):
        used = []
        self.addCleanup(setattr, merge_ui, "run_merge", merge_ui.run_merge)
        merge_ui.run_merge = lambda *a: used.append(a) or {"ok": True}
        self.with_settings(merge_ui, None)
        saved = {"inbox": str(self.tmp), "archive": "old", "markdown": True, "move": True}
        on_screen = {"inbox": str(self.inbox), "archive": str(self.archive), "markdown": False, "move": False}
        self.assertEqual(merge_ui.merge_request(saved, on_screen), {"ok": True})
        self.assertEqual(used, [(str(self.inbox), str(self.archive), False, False)])
        for part in ("inbox", "archive", "markdown", "move"):
            short = copy.deepcopy(on_screen)
            del short[part]
            self.assertFalse(merge_ui.merge_request(saved, short)["ok"], f"a request without {part} must not fall back to what was saved")
        self.assertEqual(len(used), 1)

    def test_another_tab_cannot_change_a_merge_that_was_asked_for(self):
        used = []
        for name, fake in (("run_merge", lambda *a: used.append(a) or {"ok": True}), ("save_settings", lambda s: shared.update(inbox="elsewhere", move=True))):
            self.addCleanup(setattr, merge_ui, name, getattr(merge_ui, name))
            setattr(merge_ui, name, fake)
        shared = {"inbox": "old", "archive": "old", "markdown": True, "move": True}
        merge_ui.merge_request(shared, {"inbox": str(self.inbox), "archive": str(self.archive), "markdown": False, "move": False})
        self.assertEqual(used, [(str(self.inbox), str(self.archive), False, False)])

    # ------------------------------------------------------------ files other programs leave
    def test_old_temporary_files_do_not_stop_automatic_merging(self):
        old = self.inbox / "unrelated-old-thing.tmp"
        old.write_text("x")
        os.utime(old, (1, 1))
        self.assertTrue(auto_merge.settled(self.inbox, self.archive))
        (self.inbox / "Unconfirmed 12.crdownload").write_text("x")
        self.assertFalse(auto_merge.settled(self.inbox, self.archive), "a download that is still changing is waited for")


def die_at():
    """One merge in a process of its own, which dies at the given file operation (0: never)."""
    at, box = int(sys.argv[2]), Path(sys.argv[3])
    STOP.update(at=at or None, n=0, root=str(box), kill=True)
    return merge.main(["--inbox", str(box / "in"), "--archive", str(box / "ar"), "--move", "--markdown"])


def side_by_side(names):
    """Run many tests in four processes. The ones that stop a merge again and again each have a part of their own."""
    slow = [n for n in names if "anywhere" in n or "never_stops" in n or "replaces" in n or "no_damaged" in n]
    parts = [[n] for n in slow] + [[n for n in names if n not in slow]]
    start = time.time()
    with ThreadPoolExecutor(4) as pool:
        ran = list(pool.map(lambda part: subprocess.run([sys.executable, __file__, *part], env={**os.environ, "SAFETY_PART": "1"}, capture_output=True, text=True, encoding="utf-8", errors="replace"), parts))
    bad = [r for r in ran if r.returncode]
    print(f"Ran {len(names)} tests in {time.time() - start:.0f}s\n\n{'FAILED' if bad else 'OK'}", file=sys.stderr)
    for r in bad:
        print(r.stderr, file=sys.stderr)
    return 1 if bad else 0


if __name__ == "__main__":
    if sys.argv[1:2] == ["--die-at"]:
        sys.exit(die_at())
    chosen = sys.argv[1:] or [f"Safety.{n}" for n in unittest.TestLoader().getTestCaseNames(Safety)]
    if len(chosen) > 3 and "SAFETY_PART" not in os.environ and all(n.startswith("Safety.") for n in chosen):
        sys.exit(side_by_side(chosen))
    unittest.main(verbosity=2)
