#!/usr/bin/env python3
"""Checks that the archive knows which periods were saved, and never claims more.

    python3 tests/test_merge_periods.py

The restore file tells the panel where to carry on. If it claims a period that was not saved, the next update
skips those messages without a word. Everything here is made up and lives in temporary folders.
Python 3 standard library only; no browser needed.
"""
import contextlib
import io
import itertools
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

    def save(self, days, mode="all", run=40, status="complete", reason=None, kind="conversation", threads=None, saved="old", errors=(), replies=None, who="T1/U1", cid=None, extra=(), lacks=None, thread_ts=None, without=(), **rng):
        """One capture holding a message for each of `days`, made on day `run`. `replies` names the days whose message
        has replies, or gives the time of the newest reply for each. `lacks` is the capture's own list of missing threads.
        `without` names the parts that a damaged one lacks."""
        self.n += 1
        name, cid = f"chatexport_a_{self.n:08d}.json", cid or f"{self.n:08d}-x"
        newest = lambda d: {"latest_reply": replies[d]} if isinstance(replies, dict) else {}
        msgs = [{"type": "message", "ts": at(d), "user": "U1", "text": f"day {d}", **({"reply_count": 2, "thread_ts": at(d), **newest(d)} if d in (replies or ()) else {})} for d in days] + list(extra)
        team, _, user = who.partition("/")
        cap = {"id": cid, "status": status, "partial_reason": reason, "started_at": iso(run), "finished_at": iso(run + self.n / 1000), "workspace": {"team_id": team or None}, "captured_by": {"user_id": user} if user else None,
               "target": {"kind": kind, "channel": "C0AAAAA", "thread_ts": thread_ts}, "range": {"mode": mode, "oldest": None, "latest": None, **rng}, "options": {"attachments": "none"}, "counts": {}, "errors": list(errors)}
        if saved != "old":
            cap["saved"] = saved
        if lacks is not None:
            cap["threads_missing"] = lacks
        data = {"format": "chat-export-capture", "format_version": 1, "capture": cap, "conversation": {}, "messages": msgs, "threads": threads or {}, "files": [],
                "directory": {"users": {}, "bots": {}, "conversations": {"C0AAAAA": {"label": "#a", "type": "channel"}}}}
        (self.inbox / name).write_text(json.dumps({k: v for k, v in data.items() if k not in without}), encoding="utf-8")

    def items(self):
        with contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(merge.main(["--inbox", str(self.inbox), "--archive", str(self.archive), "--no-viewer"]), 0, out.getvalue())
        self.said = out.getvalue()
        return merge.load_json(self.archive / "restore-watchlist.json", {})["items"]

    def item(self):
        items = self.items()
        self.assertEqual(len(items), 1)
        return items[0]

    def empty_inbox(self):
        for p in self.inbox.iterdir():
            p.unlink()

    def runs(self):
        return merge.load_json(self.archive / "history.json", {})["runs"]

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

    def test_an_update_that_hits_the_limit_remembers_where_it_was_to_start(self):
        limit = dict(status="partial", reason="Messages per run limit (2) reached; older messages in the range were not saved")
        for how in ({}, {"saved": {"from": at(20), "to": at(30)}}):
            with self.subTest(how):
                shutil.rmtree(self.archive, True)
                self.empty_inbox()
                self.save([20, 30], "since_last", oldest=at(-4), since=at(10), **limit, **how)
                self.expect([[at(20), at(30)]], None, at(10))
                self.save([15], "dates", oldest=at(10), latest=at(20))
                self.expect([[at(10), at(30)]], at(30), at(10))

    def test_a_save_stopped_by_the_request_limit_leaves_a_gap(self):
        """It proves no period. What it was asked for must not be forgotten when a later save covers less."""
        self.save([20, 30], "all", status="partial", reason="API calls per run limit (5) reached", saved=None)
        self.save([35, 38], "dates", oldest=at(33, 0), latest=at(39, 0), saved={"from": at(33, 0), "to": at(39, 0)})
        self.expect([[at(33, 0), at(39, 0)]], None, "0")

    def test_a_cancelled_save_asks_for_nothing(self):
        self.save([20, 30], "all", status="cancelled", reason="Saved after cancel or interruption", saved=None)
        self.save([35, 38], "dates", oldest=at(33, 0), latest=at(39, 0), saved={"from": at(33, 0), "to": at(39, 0)})
        self.expect([[at(33, 0), at(39, 0)]], at(39, 0), at(33, 0))

    def test_the_panels_own_word_is_used(self):
        self.save([3, 9], saved={"from": at(2, 0), "to": at(9)}, mode="dates", oldest=at(2, 0))
        self.expect([[at(2, 0), at(9)]], at(9), at(2, 0))

    def test_a_period_that_ends_in_the_future_proves_nothing(self):
        far = f"{int(time.time()) + 5 * 86400}.000000"
        data = {"capture": {"target": {"kind": "conversation"}, "status": "complete", "saved": {"from": "0", "to": at(9)}}}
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

    # ------------------------------------------------------------ whose save can say that a message is gone
    def gone(self):
        """Merge, and return the texts of the messages that show as not seen."""
        self.items()
        recs = merge.load_json(next(self.archive.rglob("messages.json")), {})["messages"].values()
        return sorted(r["msg"]["text"] for r in recs if merge.gone(r))

    def thread(self, *names):
        return {at(1): [{"type": "message", "ts": at(1, n), "thread_ts": at(1), "user": "U1", "text": f"reply {n}"} for n in names]}

    def forget(self):
        """Make the records as an earlier version wrote them, which did not say who had seen a message."""
        path = next(self.archive.rglob("messages.json"))
        conv = merge.load_json(path, {})
        for r in conv["messages"].values():
            r.pop("seen_by", None)
        merge.write_json(path, conv)

    def test_only_the_person_who_had_a_message_can_miss_it(self):
        self.save([1, 2], who="T1/U1", run=10, replies=[1], threads=self.thread(5, 6))
        self.save([1], who="T1/U2", run=11, replies=[1], threads=self.thread(5))
        self.assertEqual(self.gone(), [], "U2 may never have had them")
        self.save([1], who="T1/U1", run=12, replies=[1], threads=self.thread(5))
        self.assertEqual(self.gone(), ["day 2", "reply 6"])

    def test_a_save_that_names_no_person_marks_nothing(self):
        for who in ("T1/", "/U1"):
            with self.subTest(who):
                shutil.rmtree(self.archive, True)
                self.empty_inbox()
                self.save([1, 2], who=who, run=10, replies=[1], threads=self.thread(5, 6))
                self.save([1], who=who, run=11, replies=[1], threads=self.thread(5))
                self.assertEqual(self.gone(), [])

    def test_a_save_without_its_list_of_messages_marks_nothing(self):
        gone, null, empty = lambda d: d.pop("messages"), lambda d: d.update(messages=None), lambda d: d.update(messages=[])
        for change, who, merged, marked in ((gone, "T1/U1", False, []), (null, "T1/U1", False, []), (null, "T1/", True, []), (empty, "T1/U1", True, ["day 1", "day 2"])):
            with self.subTest(merged=merged, marked=marked):
                shutil.rmtree(self.archive, True)
                self.empty_inbox()
                self.save([1, 2], run=10)
                self.items()
                self.empty_inbox()
                self.save([], run=20, who=who)
                path = next(self.inbox.iterdir())
                data = json.loads(path.read_text(encoding="utf-8"))
                change(data)
                path.write_text(json.dumps(data), encoding="utf-8")
                self.assertEqual(self.gone(), marked)
                self.assertIn(f"  + {path.name}" if merged else f"  skip {path.name}: it could not be merged (it has no list of messages)", self.said)
                self.assertEqual(len(self.runs()), 1 + merged)

    def test_an_id_that_slack_would_not_use_is_not_copied_into_the_records(self):
        self.save(range(1, 51), who="T" * 100_000 + "/U1", run=60)
        self.items()
        path = next(self.archive.rglob("messages.json"))
        self.assertLess(path.stat().st_size, 100_000)
        self.assertFalse([r for r in merge.load_json(path, {})["messages"].values() if "seen_by" in r])

    def test_a_save_merged_late_marks_only_what_that_person_had_by_then(self):
        self.save([1, 2], who="T1/U2", run=10)
        self.save([1, 2], who="T1/U1", run=30)
        self.items()
        self.save([1], who="T1/U1", run=20)  # before U1 is known to have had day 2
        self.items()
        recs = merge.load_json(next(self.archive.rglob("messages.json")), {})["messages"]
        self.assertEqual(recs[at(2)]["not_seen_in"], [])

    def test_an_archive_from_before_still_marks_what_its_history_proves(self):
        # U1's save is the first that a record names, or the last: both are proof, and stay so when a later save comes
        for first, then in (("T1/U1", "T1/U2"), ("T1/U2", "T1/U1")):
            with self.subTest(first=first):
                shutil.rmtree(self.archive, True)
                self.empty_inbox()
                self.save([1, 2], who=first, run=10, replies=[1], threads=self.thread(5, 6))
                self.save([1, 2], who=then, run=11, replies=[1], threads=self.thread(5, 6))
                self.items()
                self.forget()
                self.save([1, 2], who="T1/U2", run=12, replies=[1], threads=self.thread(5, 6))
                self.items()
                self.save([1], who="T1/U1", run=13, replies=[1], threads=self.thread(5))
                self.assertEqual(self.gone(), ["day 2", "reply 6"])

    def test_nothing_is_marked_without_proof_and_marks_stay(self):
        self.save([1, 2, 3], who="T1/U1", run=10)
        self.save([1, 2], who="T1/U1", run=11)
        self.assertEqual(self.gone(), ["day 3"])
        self.forget()
        history = merge.load_json(self.archive / "history.json", {})
        for r in history["runs"]:
            r.pop("captured_by", None)
        merge.write_json(self.archive / "history.json", history)
        self.save([1], who="T1/U1", run=12)
        self.assertEqual(self.gone(), ["day 3"], "who had day 2 is not known")

    # ------------------------------------------------------------ an older save that is merged after a newer one
    def in_any_order(self, **saves):
        """Merge the saves one at a time, in every order, and return which of them no longer found each message. That must be the same each time."""
        shutil.rmtree(self.archive, True)
        self.empty_inbox()
        for cid, how in saves.items():
            self.save(**{"cid": cid, **how})
        files, first = {p: p.read_bytes() for p in sorted(self.inbox.iterdir())}, None
        for order in itertools.permutations(files):
            shutil.rmtree(self.archive, True)
            for p in order:
                self.empty_inbox()
                p.write_bytes(files[p])
                self.items()
            marks = {r["msg"]["text"]: [(n["capture"], n["at"]) for n in r["not_seen_in"]] for r in self.conversation().values() if r["not_seen_in"]}
            first = marks if first is None else first
            self.assertEqual(marks, first, f"merged in the order {[p.stem[-1] for p in order]}")
        return {text: "".join(cid for cid, _ in notes) for text, notes in first.items()}

    def test_a_deletion_shows_in_whatever_order_the_saves_are_merged(self):
        whole, none = dict(days=[1, 2], run=10), dict(days=[1])
        self.assertEqual(self.in_any_order(a=whole, b=dict(none, run=20), c=dict(none, run=30)), {"day 2": "bc"})
        self.assertEqual(self.in_any_order(a=whole, b=dict(none, run=20), c=dict(whole, run=30), d=dict(none, run=40)), {"day 2": "bd"}, "it came back for a while")
        self.assertEqual(self.in_any_order(a=whole, b=dict(none, run=20, cid="x"), c=dict(whole, run=30, cid="x")), {"day 2": "x"}, "two saves with one ID")

    def test_an_older_save_never_marks_what_a_newer_one_could_not_find(self):
        whole, none = dict(days=[1, 2, 8], run=10), dict(days=[1], run=20)
        self.assertEqual(self.in_any_order(a=whole, b=dict(none, mode="dates", oldest=at(0), latest=at(5))), {"day 2": "b"}, "only within its range")
        posted, busy = dict(days=[1, 20.0005], run=20), dict(none, mode="dates", oldest=at(0), latest=at(25))
        self.assertEqual(self.in_any_order(a=posted, b=busy), {}, "posted while the longer save was running, which had read that part")
        for what in (dict(status="partial"), dict(status="cancelled"), dict(who="T1/U2"), dict(who="T1/"), dict(kind="thread", mode="thread")):
            with self.subTest(what):
                self.assertEqual(self.in_any_order(a=whole, b={**none, **what}), {})
        self.assertEqual(self.in_any_order(a=dict(whole, who="T1/U2"), b=none, c=dict(whole, run=30), d=dict(none, run=40)), {"day 2": "d", "day 8": "d"}, "only what that person had by then")

    def test_a_deleted_reply_shows_in_whatever_order_the_saves_are_merged(self):
        both, one = dict(days=[1], replies=[1], threads=self.thread(5, 6)), dict(days=[1], replies=[1], threads=self.thread(5))
        unread, thread = dict(days=[1], replies={1: at(1, 6)}), dict(days=[1], kind="thread", mode="thread", threads={at(1): []})
        self.assertEqual(self.in_any_order(a=dict(both, run=10), b=dict(one, run=20), c=dict(unread, run=30), d=dict(thread, run=40)), {"reply 5": "d", "reply 6": "bd"})
        whole, thread = dict(days=[1], extra=[self.SENT]), dict(days=[1], kind="thread", mode="thread", threads={at(1): [self.SENT]})
        self.assertEqual(self.in_any_order(a=dict(whole, run=10), b=dict(thread, run=20, threads={at(1): []}), c=dict(days=[1], run=30)), {"for everyone": "bc"})
        self.assertEqual(self.in_any_order(a=dict(thread, run=10), b=dict(days=[1], run=20), c=dict(whole, run=30)), {"for everyone": "b"})

    def test_the_last_reply_of_a_thread_deleted_shows_in_whatever_order_the_saves_are_merged(self):
        """The panel writes no list for the thread then: only its target says which one it read."""
        whole = dict(days=[1, 2], extra=[self.SENT], threads={**self.thread(6), at(2): [self.reply(2, 1)]}, run=10)
        thread = dict(days=[1], kind="thread", mode="thread", thread_ts=at(1), run=20)
        self.assertEqual(self.in_any_order(a=whole, b=thread), {"reply 6": "b", "for everyone": "b"})
        self.assertEqual(self.in_any_order(a=dict(thread, threads=self.thread(6), run=10), b=thread, c=dict(thread, run=30)), {"reply 6": "bc"})
        for what in (dict(status="partial"), dict(who="T1/U2"), dict(days=[]), dict(without=["messages"]), dict(without=["threads"])):
            with self.subTest(what):
                self.assertEqual(self.in_any_order(a=whole, b={**thread, **what}), {})

    def test_a_record_that_does_not_say_who_had_a_message_is_not_marked_wrongly(self):
        """An earlier version kept only the first and the last capture that held it. The one between them held it too."""
        for who, run in (("T1/U2", 5), ("T1/U1", 20), ("T1/U1", 30)):
            self.save([1, 2], who=who, run=run)
        self.items()
        self.forget()
        self.save([1, 2], run=10)
        self.items()
        self.assertEqual([r["not_seen_in"] for r in self.conversation().values()], [[], []])

    def test_a_newer_save_marks_nothing_when_its_copy_cannot_say_so(self):
        def gone(copy):
            copy.unlink()

        def damaged(copy):
            copy.write_bytes(copy.read_bytes()[:-9])

        def another(copy):
            copy.write_bytes(copy.read_bytes().replace(b"00000001-x", b"00000009-x"))
        self.save([1], run=20)
        newer = next(self.inbox.iterdir()).read_bytes()
        self.empty_inbox()
        self.save([1, 2], run=10)
        older = next(self.inbox.iterdir()).read_bytes()
        for change in (None, gone, damaged, another):
            with self.subTest(change and change.__name__):
                shutil.rmtree(self.archive, True)
                self.empty_inbox()
                (self.inbox / "chatexport_a_newer.json").write_bytes(newer)
                self.items()
                self.empty_inbox()
                if change:  # what the history says of it was worked out before
                    change(next((self.archive / "raw").rglob("*.json")))
                (self.inbox / "chatexport_a_older.json").write_bytes(older)
                self.assertEqual(self.gone(), [] if change else ["day 2"])

    def test_a_newer_copy_is_read_only_when_it_is_needed_and_once(self):
        for how in (dict(run=20), dict(run=30), dict(run=21, who="T1/U2"), dict(run=22, status="partial")):
            self.save([1, 2, 3], replies={1: at(1, 9)}, **how)  # each knows of a reply that it did not read
        self.items()
        self.empty_inbox()
        reads, name = self.reading("chatexport_a_"), "chatexport_a_{:08d}.json".format
        again = lambda first: sorted(n for n in (Path(p).name for p in reads) if n < name(first))  # copies of what was merged before
        for days, how in (([1], dict(run=5)), ([1, 2, 3], dict(run=40)), ([1, 2, 3], dict(run=6, replies=[1], threads=self.thread(5)))):
            self.save(days, **how)  # nothing that the newer ones looked for
        self.items()
        self.assertEqual(again(5), [])
        self.empty_inbox()
        reads.clear()
        for n in range(7, 11):  # each holds one more message that was deleted before the newer ones
            self.save([1, 2, 3, *(k / 100 for k in range(7, n + 1))], run=n)
        self.items()
        self.assertEqual(again(8), [name(1), name(2), name(6)])
        self.assertEqual([ln.partition("  new ")[2] for ln in self.said.splitlines() if ln.startswith("  + ")],
                         [f"1, edited 0, unchanged {n}, flagged not seen 1 (1 by newer captures)" for n in range(4)])

    # ------------------------------------------------------------ when a thread is complete
    @staticmethod
    def reply(day, n, **more):
        """Reply number n to the message of a day, n minutes after it."""
        return {"type": "message", "ts": at(day, 60 * n), "thread_ts": at(day), "user": "U1", "text": f"reply {n}", **more}

    def test_one_reply_does_not_make_a_thread_complete(self):
        r = self.reply
        self.save([1], run=2, replies={1: r(1, 1)["ts"]}, threads={at(1): [r(1, 1)]}, lacks={})
        self.assertEqual(self.item()["missing_threads"], {})
        self.save([1, 5], run=6, replies={1: r(1, 3)["ts"]}, errors=[f"replies {at(1)}: fatal_error"], lacks={at(1): "failed: fatal_error"})
        self.assertEqual(self.item()["missing_threads"], {at(1): "failed: fatal_error"})
        self.assertEqual(self.item()["threads"], {at(1): r(1, 1)["ts"]}, "what is known of it is still there")
        self.save([5, 8], "since_last", run=9, oldest=at(5), since=at(5), threads={at(1): [r(1, 1), r(1, 2), r(1, 3)]}, lacks={})
        self.assertEqual(self.item()["missing_threads"], {}, "a later capture has all of it")

    def test_a_capture_without_a_list_shows_newer_replies(self):
        r = self.reply
        self.save([1], run=2, replies={1: r(1, 1)["ts"]}, threads={at(1): [r(1, 1)]})
        self.save([1, 5], run=6, replies={1: r(1, 3)["ts"]})
        self.assertEqual(self.item()["missing_threads"], {at(1): "left out"})

    def test_a_reply_posted_to_the_conversation_does_not_make_a_thread_complete(self):
        r = self.reply(1, 4, subtype="thread_broadcast")
        self.save([1, 5], run=6, replies={1: r["ts"]}, extra=[r])
        self.assertEqual(self.item()["missing_threads"], {at(1): "left out"})
        self.save([1, 5], run=7, replies={1: r["ts"]}, extra=[r], threads={at(1): [self.reply(1, 1), r]})
        self.assertEqual(self.item()["missing_threads"], {})
        later = self.reply(1, 9, subtype="thread_broadcast")
        self.save([5], "since_last", run=8, oldest=at(5), since=at(5), extra=[later])
        self.assertEqual(self.item()["missing_threads"], {at(1): "left out"}, "a newer reply came to light")

    def test_part_of_one_thread_does_not_make_it_complete(self):
        r = self.reply
        for lacks in ({at(1): "partly saved"}, None):  # None: a panel from before the list
            with self.subTest(lacks):
                shutil.rmtree(self.archive, True)
                self.empty_inbox()
                self.save([1, 5], run=6, replies={1: r(1, 3)["ts"]}, lacks={at(1): "left out"} if lacks else None)
                self.save([1], "thread", run=7, kind="thread", status="cancelled", replies={1: r(1, 3)["ts"]}, threads={at(1): [r(1, 1)]}, lacks=lacks)
                self.assertEqual(self.item()["missing_threads"], {at(1): "partly saved" if lacks else "left out"})
                self.save([1], "thread", run=8, kind="thread", replies={1: r(1, 3)["ts"]}, threads={at(1): [r(1, 1), r(1, 2), r(1, 3)]}, lacks={} if lacks else None)
                self.assertEqual(self.item()["missing_threads"], {})

    def test_an_older_capture_merged_late_does_not_reopen_a_thread(self):
        r = self.reply
        self.save([1, 5], run=9, replies={1: r(1, 1)["ts"]}, threads={at(1): [r(1, 1)]}, lacks={})
        self.item()
        self.save([1, 5], run=6, replies={1: r(1, 2)["ts"]}, lacks={at(1): "failed: fatal_error"})  # its newest reply was deleted since
        self.assertEqual(self.item()["missing_threads"], {})

    def test_an_odd_list_of_threads_stops_nothing(self):
        self.save([1], lacks={"x": "failed: y", at(1): 5, at(3): "failed: line\nbreak"})
        self.assertEqual(self.item()["missing_threads"], {at(1): "left out", at(3): "failed: line break"})
        self.save([1], lacks=["x"])
        with contextlib.redirect_stdout(io.StringIO()) as out:
            merge.main(["--inbox", str(self.inbox), "--archive", str(self.archive), "--no-viewer"])
        self.assertIn("skip chatexport_a_00000002.json", out.getvalue())

    # ------------------------------------------------------------ several people, one conversation
    def test_each_person_has_an_item(self):
        r = self.reply
        self.save([29, 33], "dates", run=36, who="T1/UANN", oldest=at(28, 0), latest=at(35, 0), replies={29: r(29, 2)["ts"]}, lacks={at(29): "left out"})
        self.save([1, 29, 38], run=39, who="T1/UBEN", replies={29: r(29, 2)["ts"]}, threads={at(29): [r(29, 1), r(29, 2)]}, lacks={})
        items = {i["accounts"][0]: i for i in self.items()}
        self.assertEqual(sorted(items), ["T1/UANN", "T1/UBEN"])
        ann, ben = items["T1/UANN"], items["T1/UBEN"]
        self.assertEqual([i["channel"] for i in (ann, ben)], ["C0AAAAA"] * 2)
        self.assertEqual((ann["saved"], ann["from"], ann["threads"], ann["missing_threads"]), ([[at(28, 0), at(35, 0)]], at(28, 0), {}, {at(29): "left out"}))
        self.assertEqual((ben["saved"], ben["from"], ben["threads"], ben["missing_threads"]), ([["0", at(38)]], "0", {at(29): r(29, 2)["ts"]}, {}))
        self.assertEqual((ann["lastSavedAt"][:10], ben["lastSavedAt"][:10]), (iso(36)[:10], iso(39)[:10]))

    def test_a_panel_that_reads_only_one_starting_point_gets_the_earliest(self):
        """A panel from before v1.5.4 does not know whose an item is, and keeps the highest starting point it finds."""
        self.save([29, 33], "dates", run=36, who="T1/UANN", oldest=at(28, 0), latest=at(35, 0))
        self.save([1, 29, 38], run=39, who="T1/UBEN")
        items = self.items()
        self.assertEqual({i["lastLatestTs"] for i in items}, {at(35, 0)})
        self.assertEqual([i["accounts"] for i in items], [["T1/UBEN"], ["T1/UANN"]], "the earliest comes last")
        self.save([33], "thread", run=39, who="T2/UCAT", kind="thread")
        items = self.items()
        self.assertEqual({i["lastLatestTs"] for i in items}, {None}, "one of them has to start at the beginning")
        self.assertEqual(items[-1]["accounts"], ["T2/UCAT"])

    def test_captures_that_do_not_say_whose_they_are(self):
        self.save([1, 5], "dates", run=7, who="T1/UANN", oldest=at(0, 0), latest=at(6, 0))
        self.save([8, 9], "dates", run=12, who="", oldest=at(7, 0), latest=at(10, 0))
        found = {tuple(i["accounts"]): i["saved"] for i in self.items()}
        self.assertEqual(found, {("T1/UANN",): [[at(0, 0), at(6, 0)]], (): [[at(7, 0), at(10, 0)]]}, "nothing shows that they are this person's")
        self.save([20], "dates", run=30, who="T1/UBEN", oldest=at(19, 0), latest=at(21, 0))
        found = {tuple(i["accounts"]): i["saved"] for i in self.items()}
        self.assertEqual(found, {("T1/UANN",): [[at(0, 0), at(6, 0)]], ("T1/UBEN",): [[at(19, 0), at(21, 0)]], (): [[at(7, 0), at(10, 0)]]})

    # ------------------------------------------------------------ two captures with one ID
    def two_with_one_id(self, order):
        """An early and a late period, saved under one ID and merged one after the other."""
        for how in order:
            if how == "early":
                self.save([1, 3], "dates", cid="same-id", run=20, oldest=at(0, 0), latest=at(5, 0))
            else:
                self.save([30, 33], "dates", cid="same-id", run=36, oldest=at(28, 0), latest=at(35, 0))
            self.items()

    BOTH = ([[at(0, 0), at(5, 0)], [at(28, 0), at(35, 0)]], at(5, 0), at(0, 0))

    def test_two_captures_with_one_id_keep_both_periods(self):
        for order in (("early", "late"), ("late", "early")):
            with self.subTest(order):
                shutil.rmtree(self.archive, True)
                self.empty_inbox()
                self.two_with_one_id(order)
                self.expect(*self.BOTH)
                runs = self.runs()
                self.assertEqual(([r["id"] for r in runs], len({r["raw_path"] for r in runs})), (["same-id"] * 2, 2))
                self.assertEqual(len(merge.viewer_data(self.archive, {"bots": {}}, runs)["runs"]), 2)

    def test_an_archive_that_lost_one_of_them_gets_it_back(self):
        self.two_with_one_id(("early", "late"))
        self.empty_inbox()
        h = merge.load_json(self.archive / "history.json", {})
        h["runs"] = [r for r in h["runs"] if "saved" in r][-1:]  # what an earlier version kept
        merge.write_json(self.archive / "history.json", h)
        self.expect(*self.BOTH)
        self.assertEqual(len(self.runs()), 2)
        early = next(r for r in self.runs() if r["range"]["oldest"] == at(0, 0))
        self.assertEqual((early["label"], early["file"]), ("#a", "chatexport_a_00000001.json"))

    def test_the_same_capture_under_two_names_is_one_run(self):
        self.save([1, 3])
        first = next(self.inbox.iterdir())
        first.with_name(first.stem + " (1).json").write_bytes(first.read_bytes())
        self.item()
        self.item()
        self.assertEqual(len(self.runs()), 1)

    # ------------------------------------------------------------ a copy that cannot be read for a moment
    def reading(self, part, error=None):
        """Count how often the archive's copies whose name holds `part` are read, and make each attempt fail with `error`."""
        seen = []

        def fake(path, mode="r", *a, **k):
            if part in str(path) and "raw" in Path(path).parts and "w" not in mode:
                seen.append(str(path))
                if error:
                    raise error
            return open(path, mode, *a, **k)
        merge.open = fake
        self.addCleanup(lambda: merge.__dict__.pop("open", None))
        return seen

    def test_a_copy_that_cannot_be_read_is_tried_again(self):
        self.save([1, 3], "dates", oldest=at(0, 0), latest=at(5, 0))
        self.save([30, 33], "dates", oldest=at(28, 0), latest=at(35, 0))
        self.item()
        self.empty_inbox()
        h = merge.load_json(self.archive / "history.json", {})
        h["runs"] = [{k: v for k, v in r.items() if k not in ("saved", "threads_read")} for r in h["runs"]]  # from before v1.5.4
        merge.write_json(self.archive / "history.json", h)
        for error in (PermissionError(13, "in use"), FileNotFoundError(2, "the disk is not there")):
            with self.subTest(type(error).__name__):
                self.reading("00000001", error)
                self.expect([[at(28, 0), at(35, 0)]], None, at(0, 0))  # what that capture was asked for is known, and not proven
        merge.__dict__.pop("open", None)
        self.expect([[at(0, 0), at(5, 0)], [at(28, 0), at(35, 0)]], at(5, 0), at(0, 0))

    def test_a_period_that_was_proven_outlives_a_damaged_copy(self):
        self.save([1, 3], "dates", oldest=at(0, 0), latest=at(5, 0))
        self.item()
        self.empty_inbox()
        h = merge.load_json(self.archive / "history.json", {})
        del h["runs"][0]["threads_read"]
        merge.write_json(self.archive / "history.json", h)
        (self.archive / h["runs"][0]["raw_path"]).write_text("{half", encoding="utf-8")
        self.expect([[at(0, 0), at(5, 0)]], at(5, 0), at(0, 0))

    def test_a_copy_that_proves_nothing_is_read_once(self):
        self.save([1, 3], status="cancelled")
        self.item()
        self.empty_inbox()
        self.before_1_5_4()
        seen = self.reading("chatexport_a_")
        self.expect([], None, None)
        self.assertEqual(len(seen), 1)
        self.expect([], None, None)
        self.assertEqual(len(seen), 1, "read once, then left alone")

    def before_1_5_4(self):
        """Take out of the history what earlier versions did not write. Returns its runs."""
        h = merge.load_json(self.archive / "history.json", {})
        h["runs"] = [{k: v for k, v in r.items() if k not in ("saved", "threads_read")} for r in h["runs"]]
        merge.write_json(self.archive / "history.json", h)
        return h["runs"]

    def test_a_record_cannot_claim_what_no_capture_can(self):
        """The period is worked out again from the copy when the history gives one that cannot be right."""
        self.save([1, 9])
        self.item()
        self.empty_inbox()
        h = merge.load_json(self.archive / "history.json", {})
        for wrong in (["0", f"{int(time.time()) + 5 * DAY}.000000"], [at(9), at(1)], ["0"], ["0", at(9), at(9)], ["0", 5], "x"):
            with self.subTest(wrong):
                h["runs"][0]["saved"] = wrong
                merge.write_json(self.archive / "history.json", h)
                self.expect([["0", at(9)]], at(9), "0")

    def test_a_damaged_copy_leaves_a_gap_until_it_is_put_right(self):
        self.save([1, 3], "dates", oldest=at(0, 0), latest=at(5, 0))
        self.save([30, 33], "dates", oldest=at(28, 0), latest=at(35, 0))
        self.item()
        self.empty_inbox()
        copy = self.archive / self.before_1_5_4()[0]["raw_path"]
        whole = copy.read_bytes()
        for damage in (b"{half", b"[]", whole.replace(b'"C0AAAAA"', b'"nothing"')):
            with self.subTest(damage[:9]):
                copy.write_bytes(damage)
                self.expect([[at(28, 0), at(35, 0)]], None, at(0, 0))
        copy.write_bytes(whole)
        self.expect([[at(0, 0), at(5, 0)], [at(28, 0), at(35, 0)]], at(5, 0), at(0, 0))

    def test_a_damaged_copy_without_a_run_is_tried_again(self):
        self.two_with_one_id(("early", "late"))
        self.empty_inbox()
        h = merge.load_json(self.archive / "history.json", {})
        copy = self.archive / h["runs"].pop(0)["raw_path"]
        merge.write_json(self.archive / "history.json", h)
        whole = copy.read_bytes()
        copy.write_text("{half", encoding="utf-8")
        self.item()
        copy.write_bytes(whole)
        self.expect(*self.BOTH)

    def test_a_run_whose_copy_holds_another_capture(self):
        """1.5.2 kept the first of two files with one name, and its history named that file for the second too."""
        self.save([1, 3], "dates", cid="same-id", run=20, oldest=at(0, 0), latest=at(5, 0))
        self.item()
        self.empty_inbox()
        h = {"runs": self.before_1_5_4()}
        h["runs"][0].update(finished_at=iso(36), range={"mode": "dates", "oldest": at(28, 0), "latest": at(35, 0)})
        merge.write_json(self.archive / "history.json", h)
        merge.write_json(self.archive / "state.json", {"imported": {"same-id": {"file": "x"}}})
        self.expect([[at(0, 0), at(5, 0)]], at(5, 0), at(0, 0))
        self.assertEqual(sorted((r["finished_at"][:10], "saved" in r) for r in self.runs()), [(iso(20)[:10], True), (iso(36)[:10], False)])

    def test_only_a_finished_or_partial_save_proves_a_period(self):
        for status in ("cancelled", "failed", "", None):
            with self.subTest(status):
                shutil.rmtree(self.archive, True)
                self.empty_inbox()
                self.save([1, 9], status=status, saved={"from": "0", "to": at(9)})
                self.expect([], None, None)

    def test_a_message_deleted_later_stays_marked_when_an_older_capture_comes_late(self):
        for days, run in (([1, 2], 3), ([1, 2], 7), ([1], 9)):
            self.save(days, run=run)
        self.item()
        self.save([1], run=5)
        self.item()
        self.assertEqual((merge.gone(self.conversation()[at(2)]) or "")[:10], iso(9)[:10])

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

    SENT = {"type": "message", "subtype": "thread_broadcast", "ts": at(1, 5), "thread_ts": at(1), "user": "U1", "text": "for everyone"}  # a reply also sent to the channel

    def test_a_reply_also_sent_to_the_channel_is_filed_there_in_any_order(self):
        whole, thread = dict(extra=[self.SENT]), dict(kind="thread", mode="thread", threads={at(1): [self.SENT]})
        for first, then in ((whole, thread), (thread, whole)):
            for runs in ((10, 20), (20, 10)):  # the second to be merged is the newer one, or the older one
                with self.subTest(first=first.get("kind", "conversation"), runs=runs):
                    shutil.rmtree(self.archive, True)
                    self.empty_inbox()
                    self.save([1], run=runs[0], **first)
                    self.items()
                    self.save([1], run=runs[1], **then)
                    self.items()
                    rec = self.conversation()[at(1, 5)]
                    self.assertEqual((rec["kind"], rec["thread_ts"]), ("top", at(1)))

    def test_a_reply_also_sent_to_the_channel_is_missed_in_either_place(self):
        whole, thread = dict(extra=[self.SENT]), dict(kind="thread", mode="thread", threads={at(1): [self.SENT]})
        for had, lacks in ((thread, dict()), (whole, dict(kind="thread", mode="thread", threads={at(1): []})), (whole, dict(threads={at(1): []}))):
            with self.subTest(had=had.get("kind", "conversation"), lacks=lacks):
                shutil.rmtree(self.archive, True)
                self.empty_inbox()
                self.save([1], run=10, **had)
                self.save([1], run=20, **lacks)
                self.assertEqual(self.gone(), ["for everyone"])
                self.assertEqual(len(self.conversation()[at(1, 5)]["not_seen_in"]), 1)
                self.assertIn("flagged not seen 1", self.said)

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
