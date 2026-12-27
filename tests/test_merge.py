#!/usr/bin/env python3
"""Merge test against the frozen Fernwood Labs captures.

    python3 tests/test_merge.py            run the test
    python3 tests/test_merge.py --update   rewrite tests/expected/ from this run (then review the diff)

Merges tests/fixtures/captures/round1, round2 and round3 into a throwaway archive, in order:
  round1  every conversation, saved in full with all files
  round2  #product-launch, since last save, after new messages, an edit, a deletion and a late thread reply
  round3  #product-launch saved in full again, so the deleted message is flagged as not seen

Then it checks what merge.py promises (counts, edits, deletions, files, the thread re-check) and
compares each conversation's messages.json and conversation.md, the merge output and the viewer's
data with tests/expected/. Times in transcripts are rendered in UTC so the result is the same on
every computer. Python 3 standard library only; no browser needed.
"""
import contextlib
import io
import json
import os
import re
import shutil
import sys
import tempfile
import time
import unittest
import zipfile
from datetime import timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
import merge  # noqa: E402

merge.ZONE = timezone.utc  # the expected transcripts are in UTC

CAPTURES = HERE / "fixtures" / "captures"
EXPECTED = HERE / "expected"
UPDATE = "--update" in sys.argv
ROUNDS = ("round1", "round2", "round3")


def run_merge(inbox, archive):
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(buf):
        code = merge.main(["--inbox", str(inbox), "--archive", str(archive), "--markdown"])
    return code, buf.getvalue()


def stable_output(text, tmp):
    """The merge output without folder names, and with the same slashes on every system."""
    plain = lambda ln: ln.replace(str(Path(tmp).resolve()), "<tmp>").replace(str(tmp), "<tmp>").replace("\\", "/")
    return "\n".join(plain(ln) for ln in text.splitlines() if ln.startswith(("  ", "Inbox", "Archive")))


class MergeFernwood(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = Path(tempfile.mkdtemp(prefix="sb-merge-test-"))
        cls.archive = cls.tmp / "archive"
        cls.outputs = {}
        for r in ROUNDS:
            inbox = cls.tmp / r
            shutil.copytree(CAPTURES / r, inbox)
            code, out = run_merge(inbox, cls.archive)
            cls.outputs[r] = (code, out)
        cls.convs = {merge.folder_id(p.parent): merge.load_json(p, {}) for p in sorted((cls.archive / "conversations").glob("*/messages.json"))}

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def line_for(self, rnd, conv_name):
        return next(ln for ln in self.outputs[rnd][1].splitlines() if ln.startswith("  + ") and f"_{conv_name}_" in ln)

    def recs(self, cid):
        return self.convs[cid]["messages"]

    # ------------------------------------------------------------ what merge.py promises
    def test_every_round_merges_without_error(self):
        for r in ROUNDS:
            self.assertEqual(self.outputs[r][0], 0, self.outputs[r][1])

    def test_all_seventeen_conversations(self):
        self.assertEqual(sorted(self.convs), sorted(["C0GENERAL", "C0MOCK1", "C0MOCK2", "C0ENGBE", "C0INCSYNC", "C0DEPLOYS", "C0RANDOM",
                                                     "D0MOCKIM", "D0FORMER", "G0MOCKMP", "C0SUPPORT", "C0EXTMAPS", "C0REVIEWS", "C0OLD1X",
                                                     "D0SELFDM", "D0SLACKBOT", "G0MPCOPY"]))

    def test_long_thread_over_two_pages(self):
        recs = self.recs("C0SUPPORT")
        by_parent = {}
        for r in recs.values():
            if r["kind"] == "reply":
                by_parent[r["thread_ts"]] = by_parent.get(r["thread_ts"], 0) + 1
        self.assertEqual(max(by_parent.values()), 230, "the ticket log thread has more replies than one page holds")

    def test_forwarded_message_keeps_the_original(self):
        shares = [a for r in self.recs("C0SUPPORT").values() for a in r["msg"].get("attachments") or [] if a.get("is_share")]
        self.assertEqual(len(shares), 2)
        self.assertTrue(all(a.get("text") and a.get("author_id") for a in shares))

    def test_files_slack_cannot_hand_over(self):
        held = lambda cid: [p.name for p in (merge.conv_folder(self.archive, cid) / "attachments").glob("*")]
        self.assertEqual(held("C0EXTMAPS"), [], "a Google Drive file is only a link")
        self.assertFalse(any(n.startswith("F00041") for n in held("C0SUPPORT")), "a file hidden by the plan limit")

    def test_archived_channel_saved(self):
        self.assertTrue(any(r["msg"].get("subtype") == "channel_archive" for r in self.recs("C0OLD1X").values()))

    def test_people_from_another_company_are_named(self):
        users = merge.load_json(self.archive / "directory.json", {}).get("users", {})
        self.assertEqual(users.get("U0TTOMAS", {}).get("current", {}).get("real_name"), "Tomás Ibáñez")

    def viewer(self):
        return merge.viewer_data(self.archive, merge.load_json(self.archive / "directory.json", {}), merge.load_json(self.archive / "history.json", {})["runs"])

    def page_of(self, cid):
        return next((self.archive / "conversations").glob(f"*_{cid}/conversation.md")).read_text(encoding="utf-8")

    def test_a_file_with_no_name_says_what_it_is(self):
        names = [f[0] for m in self.viewer()["messages"] for f in m.get("f", [])]
        self.assertFalse([n for n in names if re.fullmatch(r"F[0-9A-Z]{8}", n)])
        text = self.page_of("C0SUPPORT") + self.page_of("C0MOCK2") + (self.archive / "all-conversations.md").read_text(encoding="utf-8")
        for said in ("File deleted in Slack", "File hidden by the storage limit of the Slack plan"):
            self.assertIn(said, names)
            self.assertIn(f"📎 {said}", text)
            self.assertIn(f"[file: {said}, not saved]", text)
        self.assertFalse(re.search(r"(📎 |\[file: )F[0-9A-Z]{8}\b", text))

    def test_the_direct_message_with_yourself_reads_as_notes(self):
        data = self.viewer()
        labels = {c["id"]: c["label"] for c in data["conversations"]}
        self.assertEqual((labels["D0SELFDM"], labels["D0MOCKIM"]), ("Notes to yourself (Sam)", "DM with Bea"))
        self.assertEqual({r["label"] for r in data["runs"] if r["target"]["channel"] == "D0SELFDM"}, {"Notes to yourself (Sam)"})
        self.assertTrue(self.page_of("D0SELFDM").startswith("# Notes to yourself (Sam)\n"))
        text = (self.archive / "all-conversations.md").read_text(encoding="utf-8")
        self.assertIn("\n## Notes to yourself (Sam)\n", text)
        self.assertNotIn("DM with Sam", text)
        self.assertEqual(self.convs["D0SELFDM"]["label"], "DM with Sam")  # only what is shown changes
        # elsewhere a run keeps the name it was saved under, also after a channel was renamed
        runs = [dict(r, label="#as-it-was") for r in merge.load_json(self.archive / "history.json", {})["runs"]]
        shown = merge.viewer_data(self.archive, {"users": {}, "bots": {}}, runs)["runs"]
        self.assertEqual({r["label"] == "#as-it-was" for r in shown if r["target"]["channel"] != "D0SELFDM"}, {True})
        self.assertEqual({r["label"] for r in shown if r["target"]["channel"] == "D0SELFDM"}, {"Notes to yourself (U01SELF)"})

    def test_people_from_another_company_are_marked(self):
        data = self.viewer()
        ext = next(i for i, c in enumerate(data["conversations"]) if c["id"] == "C0EXTMAPS")
        marked = {data["names"][m["u"]] for m in data["messages"] if m.get("o")}
        unmarked = {data["names"][m["u"]] for m in data["messages"] if m["c"] == ext and not m.get("o")}
        self.assertEqual({m["c"] for m in data["messages"] if m.get("o")}, {ext})
        self.assertTrue(marked and unmarked and not marked & unmarked and "Sam" in unmarked, (marked, unmarked))
        page = self.page_of("C0EXTMAPS")
        for who in marked:
            self.assertRegex(page, rf"\*\*{re.escape(who)}\*\* [^\n]*from another company")
        self.assertNotRegex(page, r"\*\*Sam\*\* [^\n]*from another company")
        self.assertRegex((self.archive / "all-conversations.md").read_text(encoding="utf-8"), rf"\| {re.escape(sorted(marked)[0])} \(from another company")

    def test_no_mark_and_no_new_name_without_proof(self):
        path = self.tmp / "proof" / "messages.json"
        msg = lambda n, who, team: {"msg": {"ts": f"178900000{n}.000100", "user": who, "user_team": team, "text": "x"}, "kind": "top"}
        def shown(runs, records=(("U2", "T0OTHER"),), **info):
            msgs = {r["msg"]["ts"]: r for r in (msg(n, *who) for n, who in enumerate(records))}
            merge.write_json(path, {"id": "D1", "label": "DM with Ann", "type": "im", "conversation": {"is_im": True, "is_ext_shared": True, "user": "U1", **info}, "messages": msgs})
            conv = merge.load_shown(path, {"users": {"U1": {"current": {"display_name": "Ann"}}}, "bots": {}}, runs)
            return conv["label"], conv["outside"]
        run = lambda by="U1", **ws: {"target": {"channel": "D1"}, "captured_by": {"user_id": by}, "workspace": {"team_id": "T0MINE", **ws}}
        self.assertEqual(shown([run()]), ("Notes to yourself (Ann)", {"U2"}))
        self.assertEqual(shown([]), ("DM with Ann", set()))
        self.assertEqual(shown([run(), run(by="U9")])[0], "DM with Ann")  # someone else saved it too: it is between two people
        self.assertEqual(shown([run(by=["U1"])])[0], "DM with Ann")
        self.assertEqual(shown([run()], is_im=False)[0], "DM with Ann")
        for runs in ([run(enterprise_id="E0BIG")], [run(team_id=None)], [run(), run(team_id="T0OTHER")]):
            self.assertEqual(shown(runs)[1], set(), runs)
        self.assertEqual(shown([run()], is_org_shared=True)[1], set())
        # Old messages of a workspace that moved can name its former team, so Slack has to call the conversation shared
        for info in ({"is_ext_shared": False}, {"is_ext_shared": None}, {"is_ext_shared": "yes"}):
            self.assertEqual(shown([run()], **info)[1], set(), info)
        self.assertEqual(shown([run()], records=(("U2", "T0OTHER"), ("U2", "T0MINE")))[1], set())  # in doubt
        self.assertEqual(shown([run()], records=(("U2", None), ("U3", ["T0X"]), ("U4", "E0BIG")))[1], set())

    def test_app_messages_keep_their_layout(self):
        kinds = {b["type"] for r in self.recs("C0REVIEWS").values() for b in r["msg"].get("blocks") or []}
        self.assertTrue({"header", "section", "context", "actions"} <= kinds, kinds)

    def shown(self, cid):
        """The conversation as its two transcripts and the viewer give it."""
        page = (merge.conv_folder(self.archive, cid) / "conversation.md").read_text(encoding="utf-8")
        label = merge.label_of(self.convs[cid])
        lines = "\n".join(ln for ln in (self.archive / merge.ALL_FILE).read_text(encoding="utf-8").splitlines() if f"] {label} | " in ln)
        data = merge.viewer_data(self.archive, merge.load_json(self.archive / "directory.json", {}), [])
        ci = [c["id"] for c in data["conversations"]].index(cid)
        return page, lines, json.dumps([m for m in data["messages"] if m["c"] == ci], ensure_ascii=False)

    def assert_shown(self, cid, *words):
        for where, text in zip(("conversation.md", "all-conversations.md", "the viewer's data"), self.shown(cid)):
            for word in words:
                self.assertIn(word, text, f"{word!r} is not in {where}")

    def assert_labelled(self, cid, label, kind):
        page, lines, data = self.shown(cid)
        self.assertIn(f"> {label}", page)
        self.assertIn(f" / {label}", lines)
        self.assertIn(f'"k": "{kind}"', data)

    def test_an_app_alert_shows_what_it_says(self):
        self.assert_shown("C0INCSYNC", "Sync error rate high", "sync-worker error rate 4.8% (threshold 2%)", "Severity", "P1", "Sync error rate normal")

    def test_a_forwarded_message_and_an_app_layout_are_shown(self):
        self.assert_labelled("C0SUPPORT", "Forwarded message", "forward")
        self.assert_shown("C0SUPPORT", "Ari Lee", "Posted in #general", "Some people may be unable to save trips right now.")
        self.assert_shown("C0REVIEWS", "Review requested", "driftwood/web", "6 files changed", "Approve")
        self.assert_labelled("C0OLD1X", "Link preview", "preview")
        self.assert_shown("C0OLD1X", "help.example.com", "Faster trip loading and photo exports.")
        page = self.shown("C0REVIEWS")[0]
        self.assertEqual(page.count("Invite email template for shared trips]"), 1, "a section that repeats the message's text is shown once")
        self.assertNotIn("(no text", "".join(self.shown("C0REVIEWS")[1]))

    def test_large_conversation_over_several_pages(self):
        self.assertGreater(len(self.recs("C0DEPLOYS")), 400)

    def test_threads_are_replies(self):
        recs = self.recs("C0MOCK1")
        replies = [r for r in recs.values() if r["kind"] == "reply"]
        self.assertGreater(len(replies), 40)
        tops = {r["msg"]["ts"] for r in recs.values() if r["kind"] == "top"}
        self.assertTrue(all(r["thread_ts"] in tops for r in replies), "every reply belongs to a saved thread")

    def test_restore_file_says_where_each_conversation_left_off(self):
        r = merge.load_json(self.archive / "restore-watchlist.json", {})
        self.assertEqual(r.get("format"), "chat-export-watchlist")
        items = {i["channel"]: i for i in r.get("items", [])}
        self.assertEqual(set(items), set(self.convs))
        for ch, conv in self.convs.items():
            msgs = conv.get("messages") or {}
            tops = [ts for ts, m in msgs.items() if m.get("kind") != "reply" and m.get("thread_ts") in (None, ts)]
            if tops:
                self.assertEqual(items[ch]["lastLatestTs"], max(tops, key=float), ch)
            for parent, last in items[ch]["threads"].items():
                self.assertIn(last, msgs, ch)
                self.assertEqual(msgs[last].get("thread_ts"), parent, ch)

    def test_broadcast_reply_is_top_level(self):
        b = [r for r in self.recs("C0MOCK1").values() if r["msg"].get("subtype") == "thread_broadcast"]
        self.assertTrue(b and all(r["kind"] == "top" for r in b))

    def test_viewer_data_says_which_thread_a_broadcast_is_in(self):
        items = merge.viewer_data(self.archive, {"users": {}, "bots": {}}, [])["messages"]
        found = [m for m in items if m.get("s") == "thread_broadcast"]
        self.assertEqual(len(found), 3)
        for m in found:
            self.assertNotIn("p", m, "it stays a message of the channel")
            self.assertTrue(any(o["c"] == m["c"] and o["t"] == m.get("b") != m["t"] for o in items), m)
        self.assertEqual(sum(1 for m in items if "b" in m), 3)

    def test_transcripts_list_a_broadcast_in_both_places(self):
        sent = 0
        for cid, conv in self.convs.items():
            n = sum(1 for r in conv["messages"].values() if r["msg"].get("subtype") == "thread_broadcast")
            sent += n
            lines = (merge.conv_folder(self.archive, cid) / "conversation.md").read_text(encoding="utf-8").splitlines()
            marked = [ln for ln in lines if "also sent to the channel" in ln]
            self.assertEqual((sum(ln.startswith("> ") for ln in marked), len(marked)), (n, 2 * n), cid)
        self.assertEqual(sent, 3)

    def test_since_last_save_records_the_edit(self):
        self.assertIn("edited 1", self.line_for("round2", "product-launch"))
        edited = [r for r in self.recs("C0MOCK1").values() if r.get("versions")]
        self.assertEqual(len(edited), 1)
        self.assertIn("recount", edited[0]["msg"]["text"])

    def test_late_reply_found_by_thread_recheck(self):
        late = [r for r in self.recs("C0MOCK1").values() if "Late reply on an older thread" in (r["msg"].get("text") or "")]
        self.assertEqual(len(late), 1)
        self.assertEqual(late[0]["kind"], "reply")

    def test_full_save_flags_the_deleted_message(self):
        self.assertIn("flagged not seen 1", self.line_for("round3", "product-launch"))
        self.assertEqual(sum(1 for r in self.recs("C0MOCK1").values() if r.get("not_seen_in")), 1)

    def test_files(self):
        att = lambda cid: sorted(p.name for p in (merge.conv_folder(self.archive, cid) / "attachments").glob("*"))
        self.assertTrue(any(n.endswith(".png") for n in att("C0MOCK2")))
        self.assertTrue(any(n.endswith(".pdf") for n in att("C0MOCK1")))
        self.assertFalse(any("kickoff-recording" in n for n in att("C0MOCK1")), "the 310 MB recording is over the size limit")
        for cid in ("C0MOCK1", "C0MOCK2"):
            for p in (merge.conv_folder(self.archive, cid) / "attachments").glob("*.png"):
                self.assertTrue(p.read_bytes().startswith(b"\x89PNG"), p.name)

    def test_deleted_parent_keeps_its_replies(self):
        stub = [r for r in self.recs("C0RANDOM").values() if r["msg"].get("subtype") == "tombstone"]
        self.assertEqual(len(stub), 1)
        kids = [r for r in self.recs("C0RANDOM").values() if r.get("thread_ts") == stub[0]["msg"]["ts"] and r["kind"] == "reply"]
        self.assertEqual(len(kids), 2)

    def test_names(self):
        d = merge.load_json(self.archive / "directory.json", {})
        users = d.get("users", {})
        self.assertTrue(users.get("U01OOO", {}).get("current", {}).get("deleted"), "Omar is deactivated")
        self.assertEqual(users.get("U01CCC", {}).get("current", {}).get("real_name"), "Cam Nguyen")

    def test_transcripts_name_people_not_ids(self):
        md = (merge.conv_folder(self.archive, "C0MOCK1") / "conversation.md").read_text(encoding="utf-8")
        self.assertIn("@Kai", md)
        self.assertNotRegex(md, r"<@U[A-Z0-9]+>")
        self.assertIn("Times are in UTC, the time zone of the computer that merged them.", md)

    # ------------------------------------------------------------ against tests/expected/
    def compare(self, rel, actual):
        path = EXPECTED / rel
        if UPDATE:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(actual.encode("utf-8"))
            return
        self.assertTrue(path.exists(), f"{rel} is missing; run with --update")
        expected = path.read_text(encoding="utf-8")
        if expected != actual:
            a, e = actual.splitlines(), expected.splitlines()
            first = next((i for i in range(max(len(a), len(e))) if (a[i] if i < len(a) else None) != (e[i] if i < len(e) else None)), 0)
            self.fail(f"{rel} differs from tests/expected at line {first + 1}:\n  expected: {e[first] if first < len(e) else '(end)'}\n"
                      f"  actual:   {a[first] if first < len(a) else '(end)'}\nRun with --update if the change is intended, then review the diff.")

    def test_matches_expected_messages(self):
        for cid, conv in self.convs.items():
            self.compare(f"{cid}/messages.json", json.dumps(conv, indent=1, sort_keys=True, ensure_ascii=False) + "\n")

    def test_matches_expected_transcripts(self):
        for cid in self.convs:
            md = (merge.conv_folder(self.archive, cid) / "conversation.md").read_text(encoding="utf-8")
            self.compare(f"{cid}/conversation.md", re.sub(r"merge\.py \S+\.", "merge.py VERSION.", md))

    def test_matches_expected_llm_files(self):
        for name in (merge.ALL_FILE, merge.RECENT_FILE):
            text = (self.archive / name).read_text(encoding="utf-8")
            self.compare(name, re.sub(r"merge\.py [0-9.]+;", "merge.py VERSION;", text))

    # ------------------------------------------------------------ files for AI assistants
    MESSAGE = re.compile(r"^\[(\d{4}-\d\d-\d\d \d\d:\d\d)\] (.+?) \| (.+?): ", re.S)

    def llm(self, name):
        return (self.archive / name).read_text(encoding="utf-8").split("\n")

    def test_llm_file_has_every_message_once(self):
        lines = [ln for ln in self.llm(merge.ALL_FILE) if ln.startswith("[")]
        first = [ln for ln in lines if " (continued): " not in ln[:300]]
        want = sum(1 for c in self.convs.values() for r in c["messages"].values() if r["msg"].get("subtype") not in ("channel_join", "channel_leave", "group_join", "group_leave"))
        self.assertEqual(len(first), want)
        self.assertGreater(want, 500)
        for ln in lines:
            self.assertRegex(ln, self.MESSAGE)
            self.assertLess(len(ln), merge.LINE_CHARS + 300)

    def test_llm_file_index_points_at_the_right_lines(self):
        for name in (merge.ALL_FILE, merge.RECENT_FILE):
            lines = self.llm(name)
            rows = [[c.strip() for c in ln.strip("|").split(" | ")] for ln in lines if re.match(r"\| .* \| [CDG][0-9A-Z]+ \|", ln)]
            self.assertTrue(rows)
            for r in rows:
                self.assertEqual(lines[int(r[6]) - 1], "## " + r[0])

    def test_recent_file_is_the_last_days_and_keeps_thread_context(self):
        lines = [ln for ln in self.llm(merge.RECENT_FILE) if ln.startswith("[")]
        saved = max(merge.iso_to_ts(h["finished_at"]) for h in merge.load_json(self.archive / "history.json", {})["runs"])
        edge = time.strftime("%Y-%m-%d %H:%M", time.gmtime(saved - merge.RECENT_DAYS * 86400))
        self.assertTrue(lines and all(ln[1:17] >= edge for ln in lines))
        self.assertLess(len(lines), len([ln for ln in self.llm(merge.ALL_FILE) if ln.startswith("[")]))
        # a recent reply to an older message brings that message along; other older messages stay out
        now = 1790000000
        def rec(days, text, parent=None):
            ts = f"{now - days * 86400}.000100"
            return ts, {"msg": {"ts": ts, "user": "U1", "text": text}, "kind": "reply" if parent else "top", "thread_ts": parent, "local_files": {}, "not_seen_in": []}
        old, other, new = rec(40, "The question"), rec(39, "Unrelated"), rec(1, "New today")
        msgs = dict([old, other, new, rec(38, "An early answer", old[0]), rec(2, "A late answer", old[0])])
        with tempfile.TemporaryDirectory() as tmp:
            archive = Path(tmp)
            merge.write_json(archive / "conversations" / "c_C1" / "messages.json", {"id": "C1", "label": "#c", "messages": msgs})
            merge.write_llm_files(archive, {"users": {}, "bots": {}}, [{"finished_at": "2026-09-21T14:13:20Z", "target": {"kind": "conversation", "channel": "C1"}}])
            got = [ln for ln in (archive / merge.RECENT_FILE).read_text(encoding="utf-8").split("\n") if ln.startswith("[")]
        self.assertEqual([ln.split(": ", 1)[1] for ln in got], ["The question", "A late answer", "New today"])
        self.assertIn("(earlier message, shown for context)", got[0])
        self.assertIn("(reply to U1, ", got[1])

    def test_a_line_of_tildes_does_not_open_a_code_block(self):
        body = lambda text: merge.md_body(text, {"users": {}, "bots": {}})
        fence = re.compile(r"(?m)^(?: {0,3}(?:&gt;|>|[-+*] |\d+[.)] ))* {0,3}~~~")
        for text in ("~~~", "~~~~~\nafter", "a\n~~~ note\nb", "   ~~~", "&gt; ~~~", "- ~~~", "1. ~~~", "&gt; - ~~~", "a\r\n~~~\r~~~", "```one\ntwo```~~~"):
            self.assertNotRegex(body(text), fence, text)
            self.assertEqual(body(text).replace("\\~", "~").count("~"), text.count("~"), text)
        # inside a code block, in a line and after four spaces, tildes stay as they are
        for text in ("```\n~~~\n```", "a ~~~ b", "~~done~~", "    ~~~", "`~~~`"):
            self.assertEqual(body(text), text)
        # a line also ends at a lone CR, and where a code block ends
        self.assertEqual(body("a\r\n~~~\r~~~"), "a\r\n\\~\\~\\~\r\\~\\~\\~")
        self.assertEqual(body("```one\ntwo```~~~"), "```\none\ntwo\n```\n\\~\\~\\~")

    def test_long_message_is_split_without_losing_text(self):
        words = " ".join(f"word{i}" for i in range(900))
        rec = {"msg": {"ts": "1700000000.000100", "user": "U1", "text": "Start\n" + words + "\n" + "x" * 4000}, "kind": "top", "local_files": {}}
        out = merge.message_lines(rec, {"label": "#c"}, "c_C1", {"users": {}, "bots": {}})
        body = "".join(ln.split(": ", 1)[1] for ln in out).replace(" / ", "").replace(" ", "")
        self.assertEqual(body, ("Start" + words + "x" * 4000).replace(" ", ""))
        self.assertTrue(all("(continued)" in ln for ln in out[1:]) and all(len(ln) < merge.LINE_CHARS + 100 for ln in out))

    def test_transcript_dates_a_reply_from_another_day(self):
        n = 0
        for cid, conv in self.convs.items():
            md = (merge.conv_folder(self.archive, cid) / "conversation.md").read_text(encoding="utf-8")
            for ts, r in conv["messages"].items():
                parent = conv["messages"].get(r.get("thread_ts"))
                if r["kind"] != "reply" or not parent:
                    continue
                t, p = time.gmtime(float(ts)), time.gmtime(float(r["thread_ts"]))
                if t[:3] != p[:3]:
                    n += 1
                    self.assertIn(time.strftime("** %d %B %Y %H:%M", t), md)
        self.assertGreater(n, 0)

    def test_matches_expected_merge_output(self):
        self.compare("merge-output.txt", "\n".join(f"## {r}\n{stable_output(self.outputs[r][1], self.tmp)}" for r in ROUNDS) + "\n")

    def test_matches_expected_viewer_data(self):
        data = merge.viewer_data(self.archive, merge.load_json(self.archive / "directory.json", {}), (merge.load_json(self.archive / "history.json", {}) or {}).get("runs", []))
        keep = {k: data[k] for k in ("conversations", "messages", "names") if k in data}
        self.compare("viewer-data.json", json.dumps(keep, indent=0, sort_keys=True, ensure_ascii=False) + "\n")


class MergeBatchFile(unittest.TestCase):
    """One batch file (a zip of captures and attachments zips) merges like the same files loose."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="sb-batch-test-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)

    def batch(self, rounds, extra=(), leave_out=(), prefix="chatexport"):
        inbox = self.tmp / "inbox"
        inbox.mkdir(exist_ok=True)
        path = inbox / f"{prefix}-batch_20261216-090000_abcd1234.zip"
        with zipfile.ZipFile(path, "w") as z:
            for r in rounds:
                for p in sorted((CAPTURES / r).iterdir()):
                    if p.name not in leave_out:
                        z.write(p, p.name)
            z.writestr("batch.json", "{}")
            for name, text in extra:
                z.writestr(name, text)
        return inbox, path

    def merge(self, inbox, archive, *more):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(buf):
            code = merge.main(["--inbox", str(inbox), "--archive", str(archive), "--no-viewer", *more])
        self.assertEqual(code, 0, buf.getvalue())
        return buf.getvalue()

    def contents(self, archive):
        out = {}
        for p in sorted((archive / "conversations").rglob("*")) + sorted((archive / "raw").rglob("*")):
            if p.is_file():
                out[p.relative_to(archive).as_posix()] = p.read_bytes()
        return out

    def test_same_archive_as_loose_files(self):
        loose = self.tmp / "loose"
        loose.mkdir()
        for r in ROUNDS:
            for p in (CAPTURES / r).iterdir():
                shutil.copy2(p, loose)
        self.merge(loose, self.tmp / "a")
        inbox, path = self.batch(ROUNDS)
        out = self.merge(inbox, self.tmp / "b")
        self.assertIn("batch chatexport-batch_20261216-090000_abcd1234.zip: 19 captures", out)
        self.assertEqual(self.contents(self.tmp / "a"), self.contents(self.tmp / "b"))
        self.assertTrue(path.exists(), "without --move the batch file stays")
        self.assertEqual([p.name for p in inbox.iterdir()], [path.name], "nothing is unpacked into the save folder")
        self.assertIn("0 new", self.merge(inbox, self.tmp / "b"), "merging again adds nothing")

    def test_batch_named_before_1_5_0(self):
        import auto_merge
        import merge_ui
        inbox, path = self.batch(["round2"], prefix="slackbackup")
        self.assertEqual(auto_merge.work_waiting(inbox, self.tmp / "a"), ([path], []))
        self.assertEqual([c["folder"] for c in merge_ui.scan(inbox, self.tmp / "a")["captures"]], [path.name])
        self.assertIn("1 new", self.merge(inbox, self.tmp / "a", "--move"))
        self.assertFalse(path.exists(), "with --move it goes once everything is in")

    def test_move_removes_it_only_when_everything_is_in(self):
        inbox, path = self.batch(["round2"])
        self.merge(inbox, self.tmp / "a", "--move")
        self.assertFalse(path.exists())
        zip_name = next(p.name for p in (CAPTURES / "round2").glob("*.zip"))
        inbox, path = self.batch(["round2"], leave_out=[zip_name])
        self.assertIn("not here yet", self.merge(inbox, self.tmp / "b", "--move"))
        self.assertTrue(path.exists(), "a batch lacking an attachments zip is kept")

    def test_left_over_batch_is_tidied(self):
        inbox, path = self.batch(["round2"])
        self.merge(inbox, self.tmp / "a")
        self.merge(inbox, self.tmp / "a", "--move")
        self.assertFalse(path.exists())

    def test_names_with_folders_are_ignored(self):
        cap = next((CAPTURES / "round2").glob("*.json"))
        inbox, _ = self.batch([], extra=[("../chatexport_x.json", cap.read_text(encoding="utf-8")), ("chatexport_../../y.json", "{}")])
        self.assertIn("0 capture files", self.merge(inbox, self.tmp / "a"))
        self.assertEqual(sorted(p.name for p in self.tmp.iterdir() if p.is_file()), [])

    def test_damaged_batch_is_kept(self):
        inbox, path = self.batch(["round2"])
        path.write_bytes(path.read_bytes()[:5000])
        self.assertIn("could not be read", self.merge(inbox, self.tmp / "a", "--move"))
        self.assertTrue(path.exists())

    def test_automatic_merging_sees_it(self):
        import auto_merge
        inbox, path = self.batch(["round2"])
        archive = self.tmp / "a"
        archive.mkdir()
        self.assertEqual(auto_merge.work_waiting(inbox, archive), ([path], []))
        self.merge(inbox, archive)
        self.assertEqual(auto_merge.work_waiting(inbox, archive), ([], [path]))

    def test_merge_page_lists_its_captures(self):
        import merge_ui
        inbox, path = self.batch(["round2"])
        d = merge_ui.scan(inbox, self.tmp / "a")
        self.assertEqual([(c["folder"], c["imported"], [z["present"] for z in c["zips"]]) for c in d["captures"]], [(path.name, False, [True])])


class SharedCopy(unittest.TestCase):
    """The JSON that the viewer's Share saves holds a filtered part of an archive. It is not a capture, and is never merged."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="sb-share-test-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.inbox, self.archive = self.tmp / "inbox", self.tmp / "archive"
        self.inbox.mkdir()

    def test_it_is_refused_whatever_it_is_called(self):
        copy = json.dumps({"format": "chat-export-selection", "format_version": 1, "message_count": 0, "messages": []}, indent=2)
        names = ["team_2026-03-03_2026-03-04.json", "chatexport_copy.json", "deeper/renamed.json"]
        (self.inbox / "deeper").mkdir()
        for name in names:
            (self.inbox / name).write_text(copy, encoding="utf-8")
        (self.inbox / "with-a-mark.json").write_text(copy, encoding="utf-8-sig")
        # other JSON files of a save folder are none of its business, broken ones included
        (self.inbox / "notes.json").write_text("{ not json", encoding="utf-8")
        (self.inbox / "settings.json").write_text('{"format": "something else"}', encoding="utf-8")
        (self.inbox / "folder.json").mkdir()
        for more in ([], ["--move"]):
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(buf):
                code = merge.main(["--inbox", str(self.inbox), "--archive", str(self.archive), "--no-viewer", *more])
            out = buf.getvalue()
            self.assertEqual(code, 0, out)
            for name in [*names, "with-a-mark.json"]:
                self.assertIn(f"  skip {Path(name).name}: it is a copy made with Share in the viewer", out)
                self.assertTrue((self.inbox / name).is_file(), name)
            self.assertNotIn("notes.json", out)
            self.assertNotIn("settings.json", out)
            self.assertIn("0 capture files", out)
            self.assertIn("0 conversations, 0 captures imported", out)

    def test_one_that_was_attached_to_a_message_is_an_attachment(self):
        """Someone can post such a file in Slack. A save that brings it along names it, and the archive takes it."""
        name, ts = "chatexport-file_aaaaaaaa_F1_team.json", "1764500000.000100"
        copy = '{\n  "format": "chat-export-selection"\n}'
        (self.inbox / name).write_text(copy, encoding="utf-8")
        (self.inbox / "chatexport_a_aaaaaaaa.json").write_text(json.dumps({"format": "chat-export-capture", "format_version": 1,
            "capture": {"id": "aaaaaaaa-1", "status": "complete", "finished_at": "2026-12-01T00:00:00.000Z", "target": {"kind": "conversation", "channel": "C0AAAAA"}},
            "messages": [{"type": "message", "ts": ts, "user": "U1", "text": "see this", "files": [{"id": "F1", "name": "team.json"}]}],
            "files": [{"file_id": "F1", "name": "team.json", "message_ts": ts, "downloaded_as": name}]}), encoding="utf-8")
        for more in ([], ["--move"]):
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(buf):
                self.assertEqual(merge.main(["--inbox", str(self.inbox), "--archive", str(self.archive), "--no-viewer", *more]), 0, buf.getvalue())
            self.assertNotIn("skip", buf.getvalue())
        self.assertEqual([p.read_text(encoding="utf-8") for p in self.archive.glob("conversations/*/attachments/*")], [copy])
        self.assertEqual(list(self.inbox.iterdir()), [])

    def test_the_merge_page_shows_it_as_skipped(self):
        import merge_ui
        (self.inbox / "team.json").write_text('{\n  "format": "chat-export-selection"\n}', encoding="utf-8")
        result = merge_ui.run_merge(str(self.inbox), str(self.archive), False, True)
        self.assertTrue(result["ok"], result["log"])
        self.assertEqual([line.partition(",")[0] for line in result["skipped"]], ["team.json: it is a copy made with Share in the viewer"])
        self.assertTrue((self.inbox / "team.json").is_file())


class Versions(unittest.TestCase):
    def test_every_version_number_agrees(self):
        found = {}
        for name, pattern in (("extension/manifest.json", r'"version": "([\d.]+)"'),
                              ("extension/panel.js", r"capture panel \(v([\d.]+)\)"),
                              ("extension/panel.js ", r"TOOL_VERSION = '([\d.]+)'"),
                              ("merge.py", r"local archive \(v([\d.]+)\)"),
                              ("README.md", r"Version ([\d.]+)\. What"),
                              ("docs/SPEC.md", r"What the tool does \(v([\d.]+)\)")):
            m = re.search(pattern, (Path(merge.__file__).parent / name.strip()).read_text(encoding="utf-8"))
            found[name] = m and m.group(1)
        self.assertEqual(set(found.values()), {merge.TOOL_VERSION}, found)


class MergeEitherName(unittest.TestCase):
    """The frozen captures carry the file names and format from before v1.5.0. The same captures under
    today's names must give the same archive."""

    def test_new_names_merge_like_the_old_ones(self):
        tmp = Path(tempfile.mkdtemp(prefix="sb-names-test-"))
        self.addCleanup(shutil.rmtree, tmp, True)
        found = {}
        for kind in ("old", "new"):
            inbox = tmp / kind
            shutil.copytree(CAPTURES / "round2", inbox)
            if kind == "new":
                for p in list(inbox.iterdir()):
                    if p.suffix == ".json":
                        p.write_text(p.read_text(encoding="utf-8").replace("slackbackup", "chatexport").replace("slack-backup-capture", "chat-export-capture"), encoding="utf-8")
                    p.rename(p.with_name(p.name.replace("slackbackup", "chatexport")))
            code, out = run_merge(inbox, tmp / (kind + "-archive"))
            self.assertEqual(code, 0, out)
            self.assertIn("1 new", out)
            conv = merge.load_json(merge.conv_folder(tmp / (kind + "-archive"), "C0MOCK1") / "messages.json", {})
            found[kind] = conv["messages"]
        self.assertTrue(found["old"] and any(r["local_files"] for r in found["old"].values()))
        self.assertEqual(found["old"], found["new"])


class AiChoice(unittest.TestCase):
    """What a person leaves out of the files for AI assistants stays out, however the files come to be written."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="sb-ai-test-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.archive, self.empty = self.tmp / "archive", self.tmp / "empty"
        self.empty.mkdir()

    def merged(self):
        self.assertEqual(run_merge(CAPTURES / "round1", self.archive)[0], 0)

    def choose(self, direct=False, leave_out=(), days=30):
        merge.write_json(self.archive / "ai-files-choice.json", {"format": "chat-export-ai-choice", "format_version": 1,
                                                                 "leave_out_direct": direct, "leave_out": list(leave_out), "recent_days": days})

    def read(self, name):
        return (self.archive / name).read_text(encoding="utf-8")

    def rows(self, name):
        """The IDs in the table of a file, after checking that each row points at its conversation."""
        lines = self.read(name).split("\n")
        rows = [[c.strip() for c in ln.strip("|").split(" | ")] for ln in lines if re.match(r"\| .* \| [CDG][0-9A-Z]+ \|", ln)]
        for r in rows:
            self.assertEqual(lines[int(r[6]) - 1], "## " + r[0])
        return [r[1] for r in rows]

    def assert_no_trace(self, cid, label):
        for name in (merge.ALL_FILE, merge.RECENT_FILE):
            self.assertNotIn(cid, self.rows(name))
            self.assertNotIn(label, self.read(name))

    def test_a_left_out_conversation_and_the_chosen_days(self):
        self.merged()
        self.assertIn("D0MOCKIM", self.rows(merge.ALL_FILE))
        self.choose(leave_out=["D0MOCKIM"], days=7)
        history = merge.load_json(self.archive / "history.json", {})["runs"]
        merge.write_llm_files(self.archive, merge.load_json(self.archive / "directory.json", {}), history)
        self.assert_no_trace("D0MOCKIM", "DM with Bea")
        self.assertEqual(len(self.rows(merge.ALL_FILE)), 16)
        self.assertIn(" 1 conversation was left out by choice.", self.read(merge.ALL_FILE))
        self.assertTrue(self.read(merge.ALL_FILE).startswith("# Slack conversations: everything saved, except what was left out by choice\n"))
        saved = max(merge.iso_to_ts(h["finished_at"]) for h in history)
        edge = time.strftime("%Y-%m-%d %H:%M", time.gmtime(saved - 7 * 86400))
        recent = [ln for ln in self.read(merge.RECENT_FILE).split("\n") if ln.startswith("[") and "shown for context" not in ln]
        self.assertTrue(recent and all(ln[1:17] >= edge for ln in recent))
        self.assertTrue(self.read(merge.RECENT_FILE).startswith("# Slack conversations: the 7 days before the last save\n"))

    def test_the_transcripts_and_the_viewer_keep_what_was_left_out(self):
        self.choose(direct=True)  # before anything is merged
        self.merged()
        self.assertEqual(sorted(self.rows(merge.ALL_FILE)), ["C0DEPLOYS", "C0ENGBE", "C0EXTMAPS", "C0GENERAL", "C0INCSYNC", "C0MOCK1", "C0MOCK2",
                                                             "C0OLD1X", "C0RANDOM", "C0REVIEWS", "C0SUPPORT"])
        self.assertIn(" 6 conversations were left out by choice.", self.read(merge.ALL_FILE))
        page = next((self.archive / "conversations").glob("*_D0MOCKIM/conversation.md")).read_text(encoding="utf-8")
        self.assertIn("**Bea", page)
        data = merge.viewer_data(self.archive, merge.load_json(self.archive / "directory.json", {}), merge.load_json(self.archive / "history.json", {})["runs"])
        self.assertIn("D0MOCKIM", [c["id"] for c in data["conversations"]])

    def test_direct_messages_and_kinds_that_are_not_known(self):
        def conv(cid, kind):
            ts = "1790000000.000100"
            merge.write_json(self.archive / "conversations" / f"x_{cid}" / "messages.json", {"id": cid, "label": f"name-{cid}", **({"type": kind} if kind else {}),
                             "messages": {ts: {"msg": {"ts": ts, "user": "U1", "text": f"said in {cid}"}, "kind": "top", "local_files": {}, "not_seen_in": []}}})
        for cid, kind in (("C1", "channel"), ("G1", "private"), ("D1", "im"), ("G2", "mpim"), ("C2", None), ("C3", "something new")):
            conv(cid, kind)
        self.choose(direct=True)
        merge.write_llm_files(self.archive, {"users": {}, "bots": {}}, [])
        self.assertEqual(sorted(self.rows(merge.ALL_FILE)), ["C1", "G1"])
        self.assertIn(" 4 conversations were left out by choice.", self.read(merge.ALL_FILE))
        for cid in ("D1", "G2", "C2", "C3"):
            self.assert_no_trace(cid, f"name-{cid}")
        conv("D2", "im")  # saved after the choice was made
        conv("C4", "channel")
        merge.write_llm_files(self.archive, {"users": {}, "bots": {}}, [])
        self.assertEqual(sorted(self.rows(merge.ALL_FILE)), ["C1", "C4", "G1"])

    def automatic(self, inbox):
        """One run of automatic merging: (exit code, what its notice said)."""
        import auto_merge
        said, local = [], self.tmp / "auto"
        local.mkdir(exist_ok=True)
        for name, fake in (("notify", lambda t, x: said.append(x)), ("log", lambda line: None), ("LOCAL", local), ("LAST", local / "last.json"),
                           ("settings", lambda: (inbox, self.archive)), ("wait_until_settled", lambda i, a: True)):
            self.addCleanup(setattr, auto_merge, name, getattr(auto_merge, name))
            setattr(auto_merge, name, fake)
        with contextlib.redirect_stdout(io.StringIO()):
            return auto_merge.run_once(), said

    def test_an_automatic_merge_and_a_renamed_folder_keep_the_choice(self):
        self.merged()
        self.choose(leave_out=["C0MOCK1"])
        inbox = self.tmp / "inbox"
        shutil.copytree(CAPTURES / "round2", inbox)
        self.assertEqual(self.automatic(inbox)[0], 0)
        self.assert_no_trace("C0MOCK1", "## #product-launch")
        path = merge.conv_folder(self.archive, "C0MOCK1") / "messages.json"
        merge.write_json(path, dict(merge.load_json(path, {}), label="#launch-2027"))
        before = self.read(merge.ALL_FILE)
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(merge.main(["--inbox", str(self.empty), "--archive", str(self.archive)]), 0)  # no --markdown
        self.assertTrue((self.archive / "conversations" / "launch-2027_C0MOCK1").is_dir())
        self.assertNotEqual(self.read(merge.ALL_FILE), "")
        self.assert_no_trace("C0MOCK1", "## #launch-2027")
        self.assertEqual(len(before), len(self.read(merge.ALL_FILE)))

    def test_a_damaged_choice_writes_nothing_and_says_so(self):
        import merge_ui
        self.merged()
        self.choose(direct=True)
        self.assertEqual(run_merge(self.empty, self.archive)[0], 0)
        kept = self.read(merge.ALL_FILE), self.read(merge.RECENT_FILE)
        for damaged in ('{"format_version": 1', '{"format_version": 1, "leave_out_direct": false, "leave_out": [], "recent_days": true}', "[]"):
            (self.archive / "ai-files-choice.json").write_text(damaged, encoding="utf-8")
            code, out = run_merge(self.empty, self.archive)
            self.assertEqual(code, 1, out)
            self.assertIn("\nNot everything was written: the files for AI assistants", out)
            self.assertIn("ai-files-choice.json", out)
            self.assertNotIn("files for AI assistants written", out)
            self.assertEqual((self.read(merge.ALL_FILE), self.read(merge.RECENT_FILE)), kept)
        r = merge_ui.run_merge(str(self.empty), str(self.archive), True, False)
        self.assertIn("the files for AI assistants", r["problem"])
        inbox = self.tmp / "inbox"
        shutil.copytree(CAPTURES / "round2", inbox)
        code, said = self.automatic(inbox)
        self.assertEqual(code, 1)
        self.assertIn("the files for AI assistants", said[0])
        self.assertEqual((self.read(merge.ALL_FILE), self.read(merge.RECENT_FILE)), kept)
        self.assertFalse(list(inbox.glob("*.json")), "what was merged still leaves the save folder")

    def test_saving_a_choice_takes_effect_at_once(self):
        self.merged()
        self.assertTrue(merge.save_choice(self.archive, True, [], 30))
        self.assertNotIn("D0MOCKIM", self.rows(merge.ALL_FILE))
        # stopped before the files were written again: none may be left that holds more than the choice
        self.assertTrue(merge.save_choice(self.archive, False, [], 30))
        real = merge.write_llm_files
        self.addCleanup(setattr, merge, "write_llm_files", real)
        merge.write_llm_files = lambda *a: (_ for _ in ()).throw(OSError("no room"))
        self.assertFalse(merge.save_choice(self.archive, True, [], 30))
        merge.write_llm_files = real
        for name in (merge.ALL_FILE, merge.RECENT_FILE):
            self.assertNotIn("DM with", self.read(name))
        self.assertEqual(run_merge(self.empty, self.archive)[0], 0)
        self.assertNotIn("D0MOCKIM", self.rows(merge.ALL_FILE))
        # a damaged choice that is chosen again is kept beside the new one
        (self.archive / "ai-files-choice.json").write_text("{half", encoding="utf-8")
        self.assertTrue(merge.save_choice(self.archive, False, ["C0MOCK1"], 5))
        self.assertEqual((self.archive / "ai-files-choice.json.damaged-1").read_text(encoding="utf-8"), "{half")
        self.assertNotIn("C0MOCK1", self.rows(merge.ALL_FILE))

    def test_a_file_cannot_call_a_direct_message_a_channel(self):
        self.merged()
        self.assertTrue(merge.save_choice(self.archive, True, [], 30))
        first = json.loads(next((CAPTURES / "round1").glob("*_D0MOCKIM_*.json")).read_text(encoding="utf-8"))
        for i, is_im in enumerate((True, False)):
            data = json.loads(json.dumps(first))
            data["capture"].update(id=f"made-up-{i}", started_at=f"2026-12-1{i}T00:00:00.000Z", finished_at=f"2026-12-1{i}T00:00:00.000Z")
            data.update(messages=[], files=[])
            data["directory"]["conversations"]["D0MOCKIM"]["type"] = "channel"
            data["conversation"] = dict(data.get("conversation") or {}, is_im=is_im)
            inbox = self.tmp / f"made{i}"
            inbox.mkdir()
            (inbox / f"chatexport_made_{i}.json").write_text(json.dumps(data), encoding="utf-8")
            code, out = run_merge(inbox, self.archive)
            self.assertEqual(code, 0, out)
            stored = merge.load_json(merge.conv_folder(self.archive, "D0MOCKIM") / "messages.json", {})
            self.assertEqual((stored["type"], stored["conversation"]["is_im"]), ("channel", is_im))  # the file was taken in
            for name in (merge.ALL_FILE, merge.RECENT_FILE):
                self.assertNotIn("D0MOCKIM", self.read(name))

    def test_a_page_that_is_out_of_date_cannot_undo_a_choice(self):
        import merge_ui
        self.merged()
        shown = lambda: {k: merge_ui.ai_files(self.archive)[k] for k in ("leave_out_direct", "leave_out", "recent_days")}
        save = lambda was, **change: merge_ui.save_ai_choice({"archive": str(self.archive), **was, **change, "was": was})
        first = shown()  # what two tabs both show
        self.assertTrue(save(first, leave_out_direct=True)["ok"])
        r = save(first, recent_days=7)
        self.assertFalse(r["ok"], r)
        self.assertIn("another tab or window", r["error"])
        self.assertTrue(r.get("stale"))
        self.assertFalse(merge_ui.save_ai_choice({"archive": str(self.archive), **first})["ok"], "a save that does not say what it started from")
        self.assertEqual(shown(), dict(first, leave_out_direct=True))
        for name in (merge.ALL_FILE, merge.RECENT_FILE):
            self.assertNotIn("D0MOCKIM", self.rows(name))
        self.assertTrue(save(first, leave_out_direct=True)["ok"], "saving what is saved already undoes nothing")
        self.assertTrue(save(shown(), recent_days=7)["ok"])
        self.assertEqual(shown(), dict(first, leave_out_direct=True, recent_days=7))

    def test_conversations_with_one_name_can_be_told_apart(self):
        for cid, label in (("D1AAA", "DM with Bea"), ("D2BBB", "DM with Bea"), ("C1CCC", "#general")):
            merge.write_json(self.archive / "conversations" / f"x_{cid}" / "messages.json", {"id": cid, "label": label, "type": "im", "messages": {}})
        self.assertEqual({c["id"]: c["label"] for c in merge.choosable(self.archive)},
                         {"D1AAA": "DM with Bea (D1AAA)", "D2BBB": "DM with Bea (D2BBB)", "C1CCC": "#general"})

    def test_the_answer_to_a_save_says_what_is_on_disk(self):
        import merge_ui
        self.merged()
        real = merge.write_text
        self.addCleanup(setattr, merge, "write_text", real)
        for failing in range(1, 6):  # empty the two files, save the choice, write the two files again
            self.assertTrue(merge.save_choice(self.archive, False, [], 30))
            calls = []

            def write_text(path, text):
                calls.append(path)
                if len(calls) == failing:
                    raise OSError("no room")
                real(path, text)

            merge.write_text = write_text
            r = merge_ui.save_ai_choice({"archive": str(self.archive), "leave_out_direct": True, "leave_out": [], "recent_days": 30,
                                         "was": {"leave_out_direct": False, "leave_out": [], "recent_days": 30}})
            merge.write_text = real
            saved = failing > 3
            self.assertEqual((r["ok"], r.get("written")), (saved, False if saved else None), f"write {failing}: {r}")
            self.assertEqual(merge.load_choice(self.archive)[0]["leave_out_direct"], saved, f"write {failing}")
            if saved:
                for name in (merge.ALL_FILE, merge.RECENT_FILE):
                    self.assertNotIn("D0MOCKIM", self.read(name), f"write {failing}")

    def test_a_save_that_could_not_make_the_files_does_not_say_that_it_did(self):
        self.merged()
        real, calls = merge.load_choice, []
        self.addCleanup(setattr, merge, "load_choice", real)
        merge.load_choice = lambda a: (None, "could not be read") if calls.append(a) or len(calls) == 2 else real(a)
        self.assertFalse(merge.save_choice(self.archive, True, [], 30))
        self.assertEqual(len(calls), 2)

    def test_without_files_nothing_is_written_until_a_merge(self):
        with contextlib.redirect_stdout(io.StringIO()):
            merge.main(["--inbox", str(CAPTURES / "round1"), "--archive", str(self.archive)])
        self.assertFalse(merge.save_choice(self.archive, True, [], 30))
        self.assertFalse((self.archive / merge.ALL_FILE).exists())


class MergeFolderNames(unittest.TestCase):
    """Conversation folders read <name>_<id>; the ID alone decides which conversation a folder is."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="sb-folder-test-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.archive = self.tmp / "archive"
        self.empty = self.tmp / "empty"
        self.empty.mkdir()

    def folders(self):
        return sorted(p.name for p in (self.archive / "conversations").iterdir())

    def relabel(self, cid, label):
        path = merge.conv_folder(self.archive, cid) / "messages.json"
        merge.write_json(path, dict(merge.load_json(path, {}), label=label))

    def make_old(self):
        """The archive as versions before 1.4.0 left it: folders named by the ID alone."""
        self.assertEqual(run_merge(CAPTURES / "round1", self.archive)[0], 0)
        for path in merge.conv_files(self.archive):
            cid, conv = merge.folder_id(path.parent), merge.load_json(path, {})
            for rec in conv["messages"].values():
                rec["local_files"] = {k: f"conversations/{cid}/attachments/" + v.rpartition("/")[2] for k, v in rec["local_files"].items()}
            merge.write_json(path, conv)
            path.parent.rename(path.parent.with_name(cid))

    def check_links(self):
        files = 0
        for path in merge.conv_files(self.archive):
            for rec in merge.load_json(path, {})["messages"].values():
                for rel in rec["local_files"].values():
                    files += 1
                    self.assertTrue((self.archive / rel).exists(), rel)
            for link in re.findall(r"\]\(<(attachments/[^>]+)>\)", (path.parent / "conversation.md").read_text(encoding="utf-8")):
                self.assertTrue((path.parent / link).exists(), link)
        self.assertGreater(files, 10)
        for run in merge.viewer_data(self.archive, merge.load_json(self.archive / "directory.json", {}), merge.load_json(self.archive / "history.json", {})["runs"])["runs"]:
            for key in ("attachments_dir", "markdown", "messages_json"):
                if run.get(key):
                    self.assertTrue((self.archive / run[key]).exists(), run[key])

    def test_names(self):
        self.assertEqual(merge.folder_name("C1", "#product-launch"), "product-launch_C1")
        self.assertEqual(merge.folder_name("D1", "DM with Tomás Ibáñez"), "dm-with-tomás-ibáñez_D1")
        self.assertEqual(merge.folder_name("G1", "Group DM: Fay, Lena, Max, Contractor Sam and Priya"), "group-dm-fay-lena-max-contractor-sam-and_G1")
        self.assertEqual(merge.folder_name("C1", "#../../etc"), "etc_C1")
        for nothing in (None, "", "C1", "🎉"):
            self.assertEqual(merge.folder_name("C1", nothing), "C1")

    def test_new_archive_has_readable_folders(self):
        run_merge(CAPTURES / "round1", self.archive)
        self.assertIn("product-launch_C0MOCK1", self.folders())
        self.check_links()

    def test_old_archive_is_renamed_once(self):
        self.make_old()
        self.assertIn("C0MOCK1", self.folders())
        code, out = run_merge(self.empty, self.archive)
        self.assertIn("folder C0MOCK1 is now product-launch_C0MOCK1", out)
        self.assertFalse([f for f in self.folders() if "_" not in f])
        self.check_links()
        self.assertNotIn("is now", run_merge(self.empty, self.archive)[1])

    def test_merging_into_an_old_archive_keeps_one_folder(self):
        self.make_old()
        run_merge(CAPTURES / "round2", self.archive)
        self.assertEqual([f for f in self.folders() if f.endswith("C0MOCK1")], ["product-launch_C0MOCK1"])
        self.check_links()

    def test_renamed_channel_keeps_one_folder(self):
        run_merge(CAPTURES / "round1", self.archive)
        self.relabel("C0MOCK1", "#launch-2027")
        run_merge(self.empty, self.archive)
        self.assertEqual([f for f in self.folders() if f.endswith("C0MOCK1")], ["launch-2027_C0MOCK1"])
        self.check_links()

    def test_rename_stopped_half_way_is_finished(self):
        self.make_old()
        root = self.archive / "conversations"
        (root / "C0MOCK1").rename(root / "product-launch_C0MOCK1")  # renamed, but its messages still point at the old folder
        run_merge(self.empty, self.archive)
        self.check_links()

    def test_folder_that_cannot_be_renamed_still_works(self):
        self.make_old()
        real = Path.rename
        Path.rename = lambda p, t: (_ for _ in ()).throw(PermissionError("in use"))
        try:
            code, out = run_merge(self.empty, self.archive)
        finally:
            Path.rename = real
        self.assertEqual(code, 0)
        self.assertIn("keeps its name for now", out)
        self.check_links()

    def test_two_folders_for_one_conversation_are_reported(self):
        run_merge(CAPTURES / "round1", self.archive)
        root = self.archive / "conversations"
        shutil.copytree(root / "product-launch_C0MOCK1", root / "old-copy_C0MOCK1")
        out = run_merge(self.empty, self.archive)[1]
        self.assertIn("C0MOCK1 has more than one folder", out)
        self.assertEqual(sum(1 for p in merge.conv_files(self.archive) if merge.folder_id(p.parent) == "C0MOCK1"), 1)

    def test_old_transcripts_and_viewer_follow_a_rename(self):
        self.make_old()
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            merge.main(["--inbox", str(self.empty), "--archive", str(self.archive), "--no-viewer"])
        self.check_links()
        self.assertIn("conversations/product-launch_C0MOCK1/", (self.archive / "viewer.html").read_text(encoding="utf-8"))


if __name__ == "__main__":
    argv = [a for a in sys.argv if a != "--update"]
    unittest.main(argv=argv, verbosity=2)
