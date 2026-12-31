"""Load the workspace that the mock serves from the Synthetic Company Library, in place of tests/workspace/.

    CHAT_DATA=<folder> python3 tests/mock_slack_server.py

The folder is the library's export "slack-workspace": finished JSON as Slack's web interface answers it, so nothing is built here.
The library says what each file holds, in its docs/slack-formats.md. A folder with moments also has one such folder for each of them,
moments/<id>. CHAT_DATA can name that one instead, and POST /mock/moment with {"id": "<id>"} changes to it while the server runs.

Every time is moved by whole days, so that the newest message of the whole export falls on the anchor day, as in tests/workspace.py.
All moments move by the same number of days, so a message has one time in all of them.
Python 3 standard library only.
"""
import json
import re
import sys
from datetime import date, timedelta
from pathlib import Path

import workspace

# A time stands in a message as "1790000000.000100", in an address as "p1790000000000100", and in these fields as whole seconds
TIMES = re.compile(r'(?<=")(\d{10})(?=\.\d{6}")|(?<=/p)(\d{10})(?=\d{6}\b)|(?<=thread_ts=)(\d{10})(?=\.\d{6})|(?<=\^)(\d{10})(?=\^)'
                   r'|(?<="created": )(\d{10})\b|(?<="timestamp": )(\d{10})\b|(?<="last_set": )(\d{10})\b|(?<="fallback": "\[)(\d{10})(?=\.\d{6}\])')


def moved(folder, seconds):
    """A function that reads one JSON file of the export, with every time moved."""
    def read(name):
        text = (folder / name).read_text(encoding="utf-8")
        return json.loads(TIMES.sub(lambda m: str(int(m[0]) + seconds), text))
    return read


def whole(folder):
    """The folder of the whole export: the folder itself, or the one that this moment belongs to."""
    folder = Path(folder)
    return folder.parent.parent if folder.parent.name == "moments" else folder


def load(folder, anchor=None):
    folder = Path(folder)
    anchor = anchor or (date.today() - timedelta(days=1))
    about = json.loads((folder / "workspace.json").read_text(encoding="utf-8"))
    end = json.loads((whole(folder) / "workspace.json").read_text(encoding="utf-8"))["dates"]["last_message"]
    read = moved(folder, (anchor - date.fromisoformat(end)).days * 86400)
    ws = workspace.Workspace()
    ws.team, ws.me, ws.order, ws.anchor = about["team"], about["viewer"], about["order"], anchor
    ws.users, ws.conversations = read("users.json"), read("conversations.json")
    for cid, members in read("members.json").items():
        ws.conversations[cid]["_members"] = members
    ws.history = {cid: read(f"history/{cid}.json") for cid in ws.order}
    ws.replies = {cid: read(f"replies/{cid}.json") for cid in ws.order}
    ws.files = {fid: (f["mimetype"], (folder / f["path"]).read_bytes()) for fid, f in read("files.json").items() if f["path"]}
    ws.usergroups = {g["id"]: g for g in about["usergroups"]}
    ws.external_teams = {p["id"]: {k: p[k] for k in ("id", "name", "domain")} for p in about["partners"]}
    # A reply that is also sent to the channel is one message in two places, so a change in one shows in the other
    for cid, threads in ws.replies.items():
        for replies in threads.values():
            replies[:] = [ws.history[cid].get(r["ts"], r) for r in replies]
    # The places of the shapes, for a test that needs "the message with a hidden file" and not a fixed timestamp
    ws.places = read("places.json")
    return ws


def moments(folder, anchor=None):
    """What stands in every conversation at each moment, and the changes since the moment before it, with the times that the
    fake Slack uses. test_moments.mjs compares an archive with it."""
    folder = whole(folder)
    anchor = anchor or (date.today() - timedelta(days=1))
    end = json.loads((folder / "workspace.json").read_text(encoding="utf-8"))["dates"]["last_message"]
    listed = moved(folder, (anchor - date.fromisoformat(end)).days * 86400)("moments.json")["moments"]
    out = []
    for m in listed:
        ws = load(folder / m["folder"], anchor)
        out.append({"id": m["id"], "changes": m["changes"], "conversations": {
            cid: {"name": ws.conversations[cid].get("name"), "messages": list(ws.history[cid].values()), "replies": ws.replies[cid]} for cid in ws.order}})
    return out


if __name__ == "__main__":
    print(json.dumps(moments(sys.argv[1])))  # plain ASCII, so that every console can print it
