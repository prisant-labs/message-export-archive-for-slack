#!/usr/bin/env python3
"""Checks that the archive knows which periods were saved, and never claims more.

    python3 tests/test_merge_periods.py

The restore file tells the panel where to carry on. If it claims a period that was not saved, the next update
skips those messages without a word. Everything here is made up and lives in temporary folders.
Python 3 standard library only; no browser needed.
"""
import contextlib
import io
import json
import shutil
import sys
import tempfile
import time
import unittest
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
import merge  # noqa: E402

DAY = 86400
T = 1764547200  # 1 December 2025, midnight UTC
at = lambda day, extra=0.0001: f"{T + day * DAY + extra:.6f}"
iso = lambda day: datetime.fromtimestamp(T + day * DAY, timezone.utc).isoformat().replace("+00:00", "Z")


class Periods(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="sb-periods-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.inbox, self.archive, self.n = self.tmp / "in", self.tmp / "ar", 0
        self.inbox.mkdir()

    def save(self, days, mode="all", run=40, status="complete", reason=None, kind="conversation", threads=None, saved="old", errors=(), replies=None, **rng):
        """One capture holding a message for each of `days`, made on day `run`."""
        self.n += 1
        cid = f"{self.n:08d}-x"
        msgs = [{"type": "message", "ts": at(d), "user": "U1", "text": f"day {d}", **({"reply_count": 2, "thread_ts": at(d)} if d in (replies or ()) else {})} for d in days]
        cap = {"id": cid, "status": status, "partial_reason": reason, "started_at": iso(run), "finished_at": iso(run + self.n / 1000), "workspace": {"team_id": "T1"}, "captured_by": {"user_id": "U1"},
               "target": {"kind": kind, "channel": "C0AAAAA", "thread_ts": None}, "range": {"mode": mode, "oldest": None, "latest": None, **rng}, "options": {"attachments": "none"}, "counts": {}, "errors": list(errors)}
        if saved != "old":
            cap["saved"] = saved
        data = {"format": "chat-export-capture", "format_version": 1, "capture": cap, "conversation": {}, "messages": msgs, "threads": threads or {}, "files": [],
                "directory": {"users": {}, "bots": {}, "conversations": {"C0AAAAA": {"label": "#a", "type": "channel"}}}}
        (self.inbox / f"chatexport_a_{cid[:8]}.json").write_text(json.dumps(data), encoding="utf-8")

    def item(self):
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(merge.main(["--inbox", str(self.inbox), "--archive", str(self.archive), "--no-viewer"]), 0)
        return merge.load_json(self.archive / "restore-watchlist.json", {})["items"][0]

    def expect(self, saved, left_off, asked):
        i = self.item()
        self.assertEqual((i["saved"], i["lastLatestTs"], i["from"]), (saved, left_off, asked))

    def test_everything(self):
        self.save([1, 5, 9])
        self.expect([["0", at(9)]], at(9), "0")
        self.assertEqual(self.item()["accounts"], ["T1/U1"])

    def test_everything_then_an_update(self):
        self.save([1, 5, 9], run=10)
        self.save([5, 9, 20], "since_last", oldest=at(-5), since=at(9), run=21)
        self.expect([["0", at(20)]], at(20), "0")

    def test_an_update_from_before_the_field_since(self):
        self.save([1, 5, 9], run=10)
        self.save([9, 20], "since_last", oldest=at(9), run=21)
        self.expect([["0", at(20)]], at(20), "0")

    def test_an_old_range_then_a_recent_one_then_an_update(self):
        """The fault this is for: the update went on from the recent range, and the days between were never saved."""
        self.save([1, 3], "dates", oldest=at(0, 0), latest=at(5, 0))
        self.save([30, 33], "dates", oldest=at(28, 0), latest=at(35, 0))
        self.save([22, 30, 33, 38], "since_last", oldest=at(21), since=at(33))
        self.expect([[at(0, 0), at(5, 0)], [at(28, 0), at(38)]], at(5, 0), at(0, 0))
        self.save([7, 15], "dates", oldest=at(5, 0), latest=at(28, 0))
        self.expect([[at(0, 0), at(38)]], at(38), at(0, 0))

    def test_the_other_order(self):
        self.save([30, 33], "dates", oldest=at(28, 0), latest=at(35, 0))
        self.save([1, 3], "dates", oldest=at(0, 0), latest=at(5, 0))
        self.expect([[at(0, 0), at(5, 0)], [at(28, 0), at(35, 0)]], at(5, 0), at(0, 0))

    def test_ranges_that_touch_are_one(self):
        self.save([1], "dates", oldest=at(0, 0), latest=at(5, -0.000001))
        self.save([6], "dates", oldest=at(5, 0), latest=at(9, 0))
        self.expect([[at(0, 0), at(9, 0)]], at(9, 0), at(0, 0))

    def test_a_missing_last_moment_of_a_day_is_a_gap(self):
        self.save([1], "dates", oldest=at(0, 0), latest=at(5, -0.001))  # how versions before 1.5.4 ended a day
        self.save([6], "dates", oldest=at(5, 0), latest=at(9, 0))
        self.assertEqual(len(self.item()["saved"]), 2)

    def test_a_range_up_to_today_ends_at_its_newest_message(self):
        self.save([38, 39], "dates", oldest=at(33, 0), latest=at(41, 0), run=40)
        self.expect([[at(33, 0), at(39)]], at(39), at(33, 0))

    def test_saves_that_prove_nothing(self):
        for how in (dict(kind="thread", mode="thread"), dict(status="cancelled"), dict(status="partial", reason="API calls per run limit (800) reached"), dict(status="complete", days=()),
                    dict(saved=None), dict(saved={"from": "9", "to": "1"}), dict(saved={"from": 1, "to": 2}), dict(saved="x")):
            with self.subTest(how):
                shutil.rmtree(self.archive, True)
                for p in self.inbox.iterdir():
                    p.unlink()
                self.save(how.pop("days", [3]), **how)
                i = self.item()
                self.assertEqual((i["saved"], i["lastLatestTs"], i["from"]), ([], None, None))

    def test_one_thread_after_a_complete_save_changes_nothing(self):
        self.save([1, 9])
        self.save([20], kind="thread", mode="thread")
        self.expect([["0", at(9)]], at(9), "0")

    def test_the_message_limit_leaves_a_gap_that_is_known(self):
        self.save([30, 35, 39], status="partial", reason="Messages per run limit (3) reached; older messages in the range were not saved")
        self.expect([[at(30), at(39)]], None, "0")
        self.save([1, 20, 30], "dates", oldest=None, latest=at(30))
        self.expect([["0", at(39)]], at(39), "0")

    def test_the_panels_own_word_is_used(self):
        self.save([3, 9], saved={"from": at(2, 0), "to": at(9)}, mode="dates", oldest=at(2, 0))
        self.expect([[at(2, 0), at(9)]], at(9), at(2, 0))

    def test_a_period_that_ends_in_the_future_proves_nothing(self):
        far = f"{int(time.time()) + 5 * 86400}.000000"
        data = {"capture": {"target": {"kind": "conversation"}, "saved": {"from": "0", "to": at(9)}}}
        self.assertEqual(merge.saved_period(data), ["0", at(9)])
        data["capture"]["saved"]["to"] = far
        self.assertIsNone(merge.saved_period(data))

    def test_an_archive_from_before_is_worked_out_from_its_own_copies(self):
        self.save([1, 3], "dates", oldest=at(0, 0), latest=at(5, 0))
        self.save([30, 33], "dates", oldest=at(28, 0), latest=at(35, 0))
        self.item()
        for p in self.inbox.iterdir():
            p.unlink()
        h = merge.load_json(self.archive / "history.json", {})
        for r in h["runs"]:
            del r["saved"]
        merge.write_json(self.archive / "history.json", h)
        self.expect([[at(0, 0), at(5, 0)], [at(28, 0), at(35, 0)]], at(5, 0), at(0, 0))
        self.assertTrue(all("saved" in r for r in merge.load_json(self.archive / "history.json", {})["runs"]), "worked out once, then kept")
        for r in h["runs"]:
            r.pop("saved", None)
            (self.archive / r["raw_path"]).write_text("{half", encoding="utf-8")
        merge.write_json(self.archive / "history.json", h)
        self.expect([], None, None)

    def test_missing_threads_are_listed(self):
        reply = lambda d: [{"type": "message", "ts": at(d, 5), "thread_ts": at(d), "user": "U1", "text": "r"}]
        self.save([1, 2, 3, 4], replies=[1, 2, 3], threads={at(1): reply(1)}, errors=[f"replies {at(2)}: fatal_error"])
        self.assertEqual(self.item()["missing_threads"], {at(2): "failed: fatal_error", at(3): "left out"})
        self.save([4], "since_last", oldest=at(4), since=at(4), threads={at(2): reply(2)})
        self.assertEqual(self.item()["missing_threads"], {at(3): "left out"})

    # ------------------------------------------------------------ older captures merged late, and missing first messages
    def conversation(self):
        return merge.load_json(next(self.archive.rglob("messages.json")), {})["messages"]

    def test_an_older_capture_merged_late(self):
        def one(run, text, name):
            self.save([1], run=run)
            p = max(self.inbox.iterdir())
            d = json.loads(p.read_text(encoding="utf-8"))
            d["messages"][0]["text"] = text
            d["directory"]["users"] = {"U1": {"name": name}}
            p.write_text(json.dumps(d), encoding="utf-8")
            self.item()
        for run, text, name in ((20, "second", "new name"), (30, "third", "new name"), (10, "first", "old name"), (5, "first", "old name")):
            one(run, text, name)
        rec = self.conversation()[at(1)]
        self.assertEqual((rec["msg"]["text"], [v["msg"]["text"] for v in rec["versions"]]), ("third", ["first", "second"]))
        self.assertEqual(rec["first_seen_at"][:10], iso(5)[:10])
        self.assertEqual(rec["last_seen_at"][:10], iso(30)[:10])
        self.assertEqual(merge.load_json(self.archive / "directory.json", {})["users"]["U1"]["current"]["name"], "new name")

    def test_replies_without_their_first_message_are_in_the_transcript(self):
        reply = {"type": "message", "ts": at(3), "thread_ts": at(2), "user": "U1", "text": "an answer to something missing"}
        self.save([1, 5], threads={at(2): [reply]})
        with contextlib.redirect_stdout(io.StringIO()):
            merge.main(["--inbox", str(self.inbox), "--archive", str(self.archive), "--no-viewer", "--markdown"])
        text = next(self.archive.rglob("conversation.md")).read_text(encoding="utf-8")
        order = [text.index(x) for x in ("day 1", "is not in the archive", "an answer to something missing", "day 5")]
        self.assertEqual(order, sorted(order))


if __name__ == "__main__":
    unittest.main(verbosity=2)
