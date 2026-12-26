"""Build the Fernwood Labs test workspace (tests/workspace/) into Slack-shaped data.

    ws = workspace.build(anchor_date)   # anchor_date: the calendar day of story day 90
    ws.conversations   {id: conversations.info object}
    ws.users           {id: users.info object}
    ws.history         {channel id: {ts: message}}   top-level messages and broadcasts
    ws.replies         {channel id: {parent ts: [replies, oldest first]}}
    ws.files           {file id: (mimetype, bytes)}  what /files/<id>/<name> serves

Python 3 standard library only. Story clock times are in this computer's time zone, so the same
anchor on the same computer gives the same messages, timestamps and files.
See tests/workspace/README.md for the conversation file format.
"""
import json
import random
import re
import struct
import zlib
from datetime import date, datetime, timedelta
from pathlib import Path

HERE = Path(__file__).resolve().parent / "workspace"
SEED = 20260101
PALETTE = [(37, 99, 235), (219, 39, 119), (5, 150, 105), (217, 119, 6), (124, 58, 237), (14, 116, 144), (220, 38, 38), (71, 85, 105)]


# ---------------------------------------------------------------- generated files
def png_bytes(w, h, seed):
    """A simple app-screen picture: header bar, sidebar and cards, in one accent colour."""
    rng = random.Random(seed)
    accent = PALETTE[seed % len(PALETTE)]
    bg, side, card, line = (248, 250, 252), (226, 232, 240), (255, 255, 255), (203, 213, 225)
    header = int(h * 0.12)
    sidebar = int(w * 0.22)
    cards = []
    for i in range(rng.randint(3, 6)):
        cx = sidebar + 16 + (i % 2) * ((w - sidebar - 48) // 2 + 16)
        cy = header + 16 + (i // 2) * int(h * 0.26)
        cards.append((cx, cy, (w - sidebar - 48) // 2, int(h * 0.22), rng.random() < 0.4))

    def px(c):
        return bytes(c)
    raw = bytearray()
    for y in range(h):
        raw.append(0)
        if y < header:
            raw += px(accent) * w
            continue
        row = [bg] * w
        for x in range(sidebar):
            row[x] = side
        for cx, cy, cw, ch, filled in cards:
            if cy <= y < cy + ch:
                c = accent if filled and y < cy + 6 else card
                for x in range(cx, min(w, cx + cw)):
                    row[x] = c
                if y in (cy, cy + ch - 1):
                    for x in range(cx, min(w, cx + cw)):
                        row[x] = line
        raw += b"".join(px(c) for c in row)
    chunk = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(bytes(raw), 9)) + chunk(b"IEND", b""))


def pdf_bytes(title, lines):
    """A one-page PDF with a title and a few lines of text."""
    esc = lambda s: s.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
    body = ["BT /F1 20 Tf 72 740 Td (" + esc(title) + ") Tj ET"]
    y = 700
    for ln in lines:
        body.append(f"BT /F1 12 Tf 72 {y} Td (" + esc(ln) + ") Tj ET")
        y -= 20
    stream = "\n".join(body).encode("latin-1", "replace")
    objs = [b"<< /Type /Catalog /Pages 2 0 R >>", b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
            b"<< /Length " + str(len(stream)).encode() + b" >>\nstream\n" + stream + b"\nendstream",
            b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"]
    out = bytearray(b"%PDF-1.4\n")
    offsets = []
    for i, o in enumerate(objs, 1):
        offsets.append(len(out))
        out += f"{i} 0 obj\n".encode() + o + b"\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode()
    for off in offsets:
        out += f"{off:010d} 00000 n \n".encode()
    out += f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
    return bytes(out)


SNIPPETS = {
    "python": "import time\n\n\ndef with_retry(call, attempts=5, base=0.5):\n    \"\"\"Retry a sync call with exponential backoff and jitter.\"\"\"\n    for n in range(attempts):\n        try:\n            return call()\n        except TimeoutError:\n            if n == attempts - 1:\n                raise\n            time.sleep(base * (2 ** n))\n",
    "sql": "-- Trips shared in the first week after launch, by plan\nselect plan, count(*) as shared_trips\nfrom trips\nwhere shared_at >= date '2026-01-01'\ngroup by plan\norder by shared_trips desc;\n",
    "text": "Launch day run sheet\n\n08:00  Feature flag to 10%\n09:30  Check sync error rate\n10:00  Flag to 50% if healthy\n12:00  Flag to 100%\n12:15  Blog post and email go out\n",
    "yaml": "service: sync\nreplicas: 6\nretry:\n  attempts: 5\n  backoff_ms: 500\nqueue:\n  max_batch: 200\n",
    "csv": "day,tickets,about_invites,about_splits,about_sync\n80,41,12,9,3\n81,57,15,14,2\n82,48,9,16,1\n83,39,6,15,0\n84,22,4,8,1\n",
}

# Generated thread replies (`!generate replies N handles`): a ticket log, one reply per ticket.
TICKET_TOPICS = ["how do I invite someone", "invite link expired", "custom splits request", "split shows wrong currency",
                 "can a guest edit the itinerary", "trip won't sync on old phone", "remove someone from a trip",
                 "who can see my costs", "export a shared trip", "duplicate stop after offline edit"]
TICKET_OUTCOMES = ["answered with the help article", "answered", "logged as a feature request", "bug filed", "fixed by updating the app",
                   "closed, no reply", "answered, customer happy :slightly_smiling_face:"]


# ---------------------------------------------------------------- text and blocks
TOKEN_RE = re.compile(r"\[([^\]]+)\]\((https?://[^)\s]+)\)|(https?://[^\s<>]+[^\s<>.,;:!?)])|@([a-z][a-z0-9-]*)|#([a-z][a-z0-9-]*)")
STYLE_RE = re.compile(r"(?<![\w*_~`])(\*[^*\n]+\*|_[^_\n]+_|~[^~\n]+~|`[^`\n]+`)(?![\w*_~`])")
EMOJI_RE = re.compile(r":([a-z0-9_+-]+):")


class Ctx:
    def __init__(self, users, groups, convs):
        self.users, self.groups, self.convs = users, groups, convs


def esc(s):
    return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def to_mrkdwn(s, ctx):
    """Turn the file's plain notation into Slack's stored `text`."""
    out, pos = [], 0
    for m in TOKEN_RE.finditer(s):
        tok = None
        if m.group(1):
            tok = f"<{m.group(2)}|{esc(m.group(1))}>"
        elif m.group(3):
            tok = f"<{m.group(3)}>"
        elif m.group(4):
            h = m.group(4)
            if h in ("here", "channel", "everyone"):
                tok = f"<!{h}>"
            elif h in ctx.users:
                tok = f"<@{ctx.users[h]}>"
            elif h in ctx.groups:
                tok = f"<!subteam^{ctx.groups[h]}|@{h}>"
        elif m.group(5) and m.group(5) in ctx.convs:
            tok = f"<#{ctx.convs[m.group(5)]}|{m.group(5)}>"
        if tok is None:
            continue
        out.append(esc(s[pos:m.start()]))
        out.append(tok)
        pos = m.end()
    out.append(esc(s[pos:]))
    return "".join(out)


def inline_elements(s, ctx):
    """Rich text inline elements for one line of plain notation."""
    els = []

    def add_text(t, style=None):
        for i, part in enumerate(EMOJI_RE.split(t)):
            if i % 2:
                els.append({"type": "emoji", "name": part})
            elif part:
                e = {"type": "text", "text": part}
                if style:
                    e["style"] = style
                els.append(e)

    def add_styled(t):
        pos = 0
        for m in STYLE_RE.finditer(t):
            add_text(t[pos:m.start()])
            mark, inner = m.group(1)[0], m.group(1)[1:-1]
            add_text(inner, {"*": {"bold": True}, "_": {"italic": True}, "~": {"strike": True}, "`": {"code": True}}[mark])
            pos = m.end()
        add_text(t[pos:])

    pos = 0
    for m in TOKEN_RE.finditer(s):
        el = None
        if m.group(1):
            el = {"type": "link", "url": m.group(2), "text": m.group(1)}
        elif m.group(3):
            el = {"type": "link", "url": m.group(3)}
        elif m.group(4):
            h = m.group(4)
            if h in ("here", "channel", "everyone"):
                el = {"type": "broadcast", "range": h}
            elif h in ctx.users:
                el = {"type": "user", "user_id": ctx.users[h]}
            elif h in ctx.groups:
                el = {"type": "usergroup", "usergroup_id": ctx.groups[h]}
        elif m.group(5) and m.group(5) in ctx.convs:
            el = {"type": "channel", "channel_id": ctx.convs[m.group(5)]}
        if el is None:
            continue
        add_styled(s[pos:m.start()])
        els.append(el)
        pos = m.end()
    add_styled(s[pos:])
    return els


def rich_text(lines, ctx, block_id):
    """One rich_text block for a message's lines: sections, lists, quotes and code blocks."""
    elements, para, code, items, list_style = [], [], None, [], None

    def flush_para():
        if para:
            els = []
            for i, ln in enumerate(para):
                if i:
                    els.append({"type": "text", "text": "\n"})
                els += inline_elements(ln, ctx)
            elements.append({"type": "rich_text_section", "elements": els})
            para.clear()

    def flush_list():
        nonlocal list_style
        if items:
            elements.append({"type": "rich_text_list", "style": list_style, "indent": 0, "border": 0,
                             "elements": [{"type": "rich_text_section", "elements": inline_elements(t, ctx)} for t in items]})
            items.clear()
        list_style = None

    for ln in lines:
        if ln.strip() == "```":
            if code is None:
                flush_para(); flush_list()
                code = []
            else:
                elements.append({"type": "rich_text_preformatted", "elements": [{"type": "text", "text": "\n".join(code)}], "border": 0})
                code = None
            continue
        if code is not None:
            code.append(ln)
            continue
        m = re.match(r"^(- |\d+\. )(.*)$", ln)
        if m:
            flush_para()
            style = "bullet" if m.group(1) == "- " else "ordered"
            if list_style and style != list_style:
                flush_list()
            list_style = style
            items.append(m.group(2))
            continue
        flush_list()
        if ln.startswith("> "):
            flush_para()
            elements.append({"type": "rich_text_quote", "elements": inline_elements(ln[2:], ctx)})
            continue
        para.append(ln)
    if code is not None:
        elements.append({"type": "rich_text_preformatted", "elements": [{"type": "text", "text": "\n".join(code)}], "border": 0})
    flush_para(); flush_list()
    return {"type": "rich_text", "block_id": block_id, "elements": elements}


def app_blocks(msg, kit, ctx):
    """Block Kit layout blocks, the way apps post: a header, the text as a section, then a divider, context and buttons."""
    bid = zlib.crc32(msg["ts"].encode()) % 99999
    blocks = []
    for key, val in kit:
        if key == "header":
            blocks.append({"type": "header", "block_id": f"h{bid:05d}", "text": {"type": "plain_text", "text": val, "emoji": True}})
    if msg.get("text"):
        blocks.append({"type": "section", "block_id": f"s{bid:05d}", "text": {"type": "mrkdwn", "text": msg["text"], "verbatim": False}})
    for i, (key, val) in enumerate(kit):
        if key == "divider":
            blocks.append({"type": "divider", "block_id": f"d{bid:05d}{i}"})
        elif key == "context":
            blocks.append({"type": "context", "block_id": f"c{bid:05d}{i}", "elements": [{"type": "mrkdwn", "text": to_mrkdwn(val, ctx), "verbatim": False}]})
        elif key == "buttons":
            labels = [x.strip() for x in val.split("|")]
            blocks.append({"type": "actions", "block_id": f"a{bid:05d}{i}", "elements": [
                {"type": "button", "action_id": f"btn_{j}", "text": {"type": "plain_text", "text": lab, "emoji": True}, "value": lab.lower().replace(" ", "_"),
                 **({"style": "primary"} if j == 0 else {})} for j, lab in enumerate(labels)]})
    return blocks


def text_of(lines, ctx):
    """Slack's stored text for the message: lists keep their bullet, code blocks keep their fences."""
    out = []
    for ln in lines:
        m = re.match(r"^- (.*)$", ln)
        out.append(to_mrkdwn("• " + m.group(1) if m else ln, ctx))
    return "\n".join(out)


# ---------------------------------------------------------------- parsing the conversation files
LINE_RE = re.compile(r"^(?:\+(\d+) )?(>!?|) ?([a-z][a-z0-9]*): ?(.*)$")
EXTRA_RE = re.compile(r"\{\{(.+?)\}\}")


class Workspace:
    pass


def build(anchor=None):
    co = json.loads((HERE / "company.json").read_text(encoding="utf-8"))
    anchor = anchor or (date.today() - timedelta(days=1))
    rng = random.Random(SEED)
    team = co["team"]
    days = co["days"]
    by_handle = {u["handle"]: u for u in co["users"]}
    bots = {b["handle"]: b for b in co["bots"]}
    ctx = Ctx({**{h: u["id"] for h, u in by_handle.items()}, "slackbot": "USLACKBOT"}, {g["handle"]: g["id"] for g in co["usergroups"]},
              {c["name"]: c["id"] for c in co["conversations"] if c.get("name") and c["type"] in ("channel", "private")})
    uid_of = lambda h: "USLACKBOT" if h == "slackbot" else by_handle[h]["id"]
    team_of = lambda h: by_handle[h].get("team", team["id"]) if h in by_handle else None
    ws = Workspace()
    ws.team, ws.me, ws.anchor = team, by_handle[co["me"]]["id"], anchor
    ws.users, ws.conversations, ws.history, ws.replies, ws.files, ws.order = {}, {}, {}, {}, {}, []
    ws.usergroups = {g["id"]: g for g in co["usergroups"]}
    ws.external_teams = {t["id"]: t for t in co.get("external_teams", [])}

    for u in co["users"]:
        ws.users[u["id"]] = {
            "id": u["id"], "team_id": u.get("team", team["id"]), "name": u["handle"], "deleted": bool(u.get("deleted")),
            "real_name": u["real_name"], "tz": u["tz"], "is_bot": False, "is_admin": u["handle"] == "jo",
            "is_restricted": bool(u.get("is_restricted")), "is_app_user": False,
            "profile": {"real_name": u["real_name"], "display_name": u["display_name"], "title": u["title"],
                        "email": f"{u['handle']}@example.com", "first_name": u["real_name"].split()[0]},
        }
        if u.get("team"):
            ws.users[u["id"]]["profile"]["team"] = u["team"]

    def day_ts(day, hh, mm, sec):
        d = datetime.combine(anchor - timedelta(days=days - day), datetime.min.time()).replace(hour=hh, minute=mm)
        return d.timestamp() + sec

    used = set()

    def unique_ts(t):
        while round(t, 6) in used:
            t += 0.000137
        used.add(round(t, 6))
        return f"{t:.6f}"

    file_n = [0]

    def make_file(kind, args, user, conv_id, ts):
        file_n[0] += 1
        fid = f"F0{file_n[0]:04d}{conv_id[-3:]}"
        base = {"id": fid, "created": int(float(ts)), "timestamp": int(float(ts)), "user": user, "user_team": ws.users.get(user, {}).get("team_id", team["id"]),
                "mode": "hosted", "is_external": False, "is_public": not conv_id.startswith(("D", "G")),
                "permalink": f"https://{team['domain']}.example.com/files/{user}/{fid}/" , "editable": False}
        if kind == "deletedfile":
            return {"id": fid, "mode": "tombstone"}
        if kind == "hiddenfile":
            return {"id": fid, "mode": "hidden_by_limit"}
        if kind == "gdoc":
            # A Google Drive file linked into Slack: Slack holds only its details; the link opens Google, not a file.
            title, _, link = [x.strip() for x in " ".join(args).partition("|")]
            base.update({"name": title, "title": title, "mode": "external", "is_external": True, "external_type": "gdrive",
                         "mimetype": "application/vnd.google-apps.document", "filetype": "gdoc", "pretty_type": "Google Docs",
                         "external_url": link, "url_private": f"/external/{fid}", "size": 0})
            return base
        name = args[0]
        base.update({"name": name, "title": name.rsplit(".", 1)[0].replace("-", " ").replace("_", " ").capitalize()})
        url = f"/files/{fid}/{name}"
        if kind == "image":
            w, h = (int(x) for x in (args[1] if len(args) > 1 else "640x400").split("x"))
            data = png_bytes(w, h, file_n[0])
            base.update({"mimetype": "image/png", "filetype": "png", "pretty_type": "PNG", "original_w": w, "original_h": h,
                         "thumb_360": url, "thumb_360_w": 360, "thumb_360_h": int(360 * h / w)})
            ws.files[fid] = ("image/png", data)
        elif kind == "file":
            data = pdf_bytes(base["title"], [f"Fernwood Labs - {base['title']}", "Fictional document for testing.", f"File {fid}."])
            base.update({"mimetype": "application/pdf", "filetype": "pdf", "pretty_type": "PDF"})
            ws.files[fid] = ("application/pdf", data)
        elif kind == "snippet":
            lang = args[1] if len(args) > 1 else "text"
            data = SNIPPETS.get(lang, SNIPPETS["text"]).encode()
            base.update({"mimetype": "text/plain", "filetype": lang, "pretty_type": lang.capitalize(), "mode": "snippet",
                         "lines": data.count(b"\n"), "preview": data.decode()[:200]})
            ws.files[fid] = ("text/plain", data)
        elif kind == "bigfile":
            mb = float(args[1].rstrip("MB")) if len(args) > 1 else 80
            base.update({"mimetype": "video/quicktime", "filetype": "mov", "pretty_type": "QuickTime Movie", "size": int(mb * 1048576)})
            data = None
        base.setdefault("size", len(data) if data is not None else 0)
        base["url_private"] = url
        base["url_private_download"] = url + "?download=1"
        return base

    def apply_extras(msg, extras, conv_id):
        for ex in extras:
            key, _, val = ex.partition(":")
            key, val = key.strip(), val.strip()
            if key == "react":
                msg["reactions"] = []
                for part in val.split():
                    name, _, who = part.partition("=")
                    ids = [ctx.users[h] for h in who.split(",") if h in ctx.users]
                    msg["reactions"].append({"name": name, "users": ids, "count": len(ids)})
            elif key in ("image", "file", "snippet", "bigfile", "deletedfile", "hiddenfile", "gdoc"):
                msg.setdefault("files", []).append(make_file(key, val.split(), msg.get("user"), conv_id, msg["ts"]))
                msg["upload"] = key not in ("deletedfile", "hiddenfile", "gdoc")
                msg["display_as_bot"] = False
            elif key == "unfurl":
                url, title, desc = [p.strip() for p in (val.split("|") + ["", ""])[:3]]
                host = re.sub(r"^https?://([^/]+).*$", r"\1", url)
                msg.setdefault("attachments", []).append({"id": len(msg.get("attachments", [])) + 1, "from_url": url, "original_url": url,
                                                          "fallback": f"{host}: {title}", "title": title, "title_link": url, "text": desc,
                                                          "service_name": host})
            elif key == "alert":
                parts = [p.strip() for p in val.split("|")]
                color = {"good": "2eb886", "warning": "daa038", "danger": "a30200"}.get(parts[0], parts[0].lstrip("#"))
                att = {"id": 1, "color": color, "fallback": parts[1], "title": parts[1], "text": parts[2] if len(parts) > 2 else ""}
                if len(parts) > 3 and parts[3]:
                    att["fields"] = [{"title": k.strip(), "value": v.strip(), "short": True} for k, v in (f.split("=", 1) for f in parts[3].split(";"))]
                msg.setdefault("attachments", []).append(att)
            elif key == "edited":
                msg["edited"] = {"user": msg.get("user"), "ts": f"{float(msg['ts']) + 600 + rng.randint(0, 3000):.6f}"}
            elif key == "deleted":
                msg["_deleted"] = True
            elif key == "pinned":
                msg["pinned_to"] = [conv_id]
            elif key == "share":
                # A forwarded message: Slack attaches a copy of the original. Found by the start of its text.
                src, _, start = [x.strip() for x in val.partition("|")]
                scid = ctx.convs[src]
                orig = next((m for m in sorted(ws.history[scid].values(), key=lambda m: float(m["ts"]))
                             if (m.get("text") or "").startswith(to_mrkdwn(start, ctx))), None)
                if orig is None:
                    raise ValueError(f"share: no message in #{src} starts with {start!r}")
                author = ws.users[orig["user"]]
                link = f"https://{team['domain']}.example.com/archives/{scid}/p{orig['ts'].replace('.', '')}"
                msg.setdefault("attachments", []).append({
                    "id": len(msg.get("attachments", [])) + 1, "is_share": True, "is_msg_unfurl": True, "ts": orig["ts"],
                    "author_id": orig["user"], "author_name": author["real_name"], "author_subname": author["profile"]["display_name"] or author["real_name"],
                    "channel_id": scid, "channel_name": src, "channel_team": team["id"], "from_url": link, "original_url": link,
                    "text": orig["text"], "fallback": f"[{orig['ts']}] {author['real_name']}: {orig['text']}", "footer": f"Posted in #{src}",
                    "mrkdwn_in": ["text"], "color": "D0D0D0"})
                if "blocks" in orig:
                    msg["attachments"][-1]["message_blocks"] = [{"team": team["id"], "channel": scid, "ts": orig["ts"], "message": {"blocks": orig["blocks"]}}]
            elif key in ("header", "context", "buttons", "divider"):
                msg.setdefault("_kit", []).append((key, val))

    for c in co["conversations"]:
        cid = c["id"]
        members = [uid_of(h) for h in c["members"]]
        created = int(day_ts(c.get("created_day", 1), 8, 0, 0))
        creator = members[0]
        info = {"id": cid, "created": created, "is_archived": bool(c.get("archived_day")), "is_org_shared": False, "context_team_id": team["id"]}
        if c.get("shared_with"):
            info.update({"is_shared": True, "is_ext_shared": True, "shared_team_ids": [team["id"]] + c["shared_with"],
                         "connected_team_ids": [team["id"]] + c["shared_with"]})
        if c["type"] == "im":
            info.update({"is_im": True, "user": uid_of(c["user"]), "is_user_deleted": bool(by_handle.get(c["user"], {}).get("deleted"))})
        else:
            info.update({"name": c["name"], "name_normalized": c["name"], "is_channel": c["type"] == "channel",
                         "is_group": c["type"] == "private", "is_mpim": c["type"] == "mpim", "is_private": c["type"] != "channel",
                         "is_general": bool(c.get("is_general")), "creator": creator, "num_members": len(members),
                         "topic": {"value": c.get("topic", ""), "creator": creator, "last_set": created},
                         "purpose": {"value": c.get("purpose", ""), "creator": creator, "last_set": created}})
        ws.conversations[cid] = info
        ws.order.append(cid)
        info["_members"] = members
        hist, reps = {}, {}
        ws.history[cid], ws.replies[cid] = hist, reps
        path = HERE / "conversations" / c["file"]
        if not path.exists():
            continue
        clock = None
        last_top = None
        cur = None  # the message being written (for continuation lines)
        pending = []

        def finish():
            if not pending:
                return
            msg, lines, extras = pending.pop()
            if lines is not None:
                extras = extras + [e for ln in lines[1:] for e in EXTRA_RE.findall(ln)]
                lines = [EXTRA_RE.sub("", ln).rstrip() for ln in lines]
                while lines and not lines[-1].strip():
                    lines.pop()
                while lines and not lines[0].strip():
                    lines.pop(0)
                msg["text"] = text_of(lines, ctx)
                if any(ln.strip() for ln in lines) and msg.get("subtype") not in ("bot_message",):
                    msg["blocks"] = [rich_text(lines, ctx, f"b{zlib.crc32(msg['ts'].encode()) % 99999:05d}")]
            apply_extras(msg, extras, cid)
            kit = msg.pop("_kit", None)
            if kit:
                msg["blocks"] = app_blocks(msg, kit, ctx)

        for raw in path.read_text(encoding="utf-8").splitlines():
            if not raw.strip() or raw.lstrip().startswith("#") and not raw.startswith("  "):
                continue
            if raw.startswith("= day "):
                finish()
                m = re.match(r"^= day (\d+) (\d\d):(\d\d)$", raw.strip())
                clock = day_ts(int(m.group(1)), int(m.group(2)), int(m.group(3)), 0)
                continue
            if raw.startswith("!generate replies"):
                finish()
                _, _, n, who_list = raw.split()
                t = clock
                for i in range(int(n)):
                    t += rng.randint(8, 40) * 60
                    who = who_list.split(",")[i % len(who_list.split(","))]
                    text = f"#{4100 + i} {rng.choice(TICKET_TOPICS)}: {rng.choice(TICKET_OUTCOMES)}"
                    rts = unique_ts(t + rng.randint(0, 59) + rng.random())
                    reps.setdefault(last_top["ts"], []).append({"type": "message", "ts": rts, "user": ctx.users[who], "team": team["id"],
                                                                "text": to_mrkdwn(text, ctx), "thread_ts": last_top["ts"],
                                                                "parent_user_id": last_top.get("user"),
                                                                "blocks": [rich_text([text], ctx, f"g{i:05d}")]})
                continue
            if raw.startswith("!generate deploys"):
                finish()
                generate_deploys(ws, cid, int(raw.split()[-1]), day_ts, unique_ts, rng, days, bots["deploybot"])
                continue
            if raw.startswith("  ") and pending:
                pending[-1][1].append(raw[2:])
                continue
            m = LINE_RE.match(raw)
            if not m:
                raise ValueError(f"{path.name}: cannot read line: {raw!r}")
            finish()
            plus, marker, who, rest = m.group(1), m.group(2), m.group(3), m.group(4)
            clock += (int(plus) * 60) if plus else (rng.randint(2, 25) * 60 if marker else rng.randint(1, 6) * 60)
            ts = unique_ts(clock + rng.randint(0, 59) + rng.random())
            extras = EXTRA_RE.findall(rest)
            body = EXTRA_RE.sub("", rest).rstrip()
            msg = {"type": "message", "ts": ts}
            lines = [body]
            if who in bots:
                b = bots[who]
                msg.update({"subtype": "bot_message", "bot_id": b["id"], "username": b.get("username", b["name"])})
                if b.get("webhook"):
                    msg["icons"] = {"emoji": b.get("icon", ":robot_face:")}
                else:
                    msg["bot_profile"] = {"id": b["id"], "name": b["name"], "app_id": b["app_id"], "team_id": team["id"], "deleted": False}
            elif who == "slackbot":
                msg.update({"user": "USLACKBOT"})
            else:
                uid = ctx.users[who]
                msg.update({"user": uid, "team": team_of(who)})
                if team_of(who) != team["id"]:
                    msg.update({"user_team": team_of(who), "source_team": team_of(who)})
                if body.startswith("!"):
                    cmd, _, arg = body[1:].partition(" ")
                    label = f"<@{uid}>"
                    kind = "group" if c["type"] == "private" else "channel"
                    if cmd == "join":
                        msg.update({"subtype": f"{kind}_join", "text": f"{label} has joined the {kind}"})
                    elif cmd == "topic":
                        msg.update({"subtype": f"{kind}_topic", "topic": arg, "text": f"{label} set the {kind} topic: {esc(arg)}"})
                    elif cmd == "purpose":
                        msg.update({"subtype": f"{kind}_purpose", "purpose": arg, "text": f"{label} set the {kind} description: {esc(arg)}"})
                    elif cmd == "me":
                        msg.update({"subtype": "me_message", "text": to_mrkdwn(arg, ctx)})
                    elif cmd == "archive":
                        msg.update({"subtype": f"{kind}_archive", "text": f"{label} archived the {kind}"})
                    elif cmd == "rename":
                        msg.update({"subtype": f"{kind}_name", "old_name": arg, "name": c["name"],
                                    "text": f"{label} has renamed the {kind} from \"{arg}\" to \"{c['name']}\""})
                    lines = None
            if marker:
                parent = last_top
                msg["thread_ts"] = parent["ts"]
                msg["parent_user_id"] = parent.get("user") or parent.get("bot_id")
                if marker == ">!":
                    msg["subtype"] = "thread_broadcast"
                reps.setdefault(parent["ts"], []).append(msg)
            else:
                hist[ts] = msg
                last_top = msg
            pending.append((msg, lines, extras))
        finish()

        # thread fields on parents, broadcast copies in the channel, deleted parents as stubs
        for pts, lst in reps.items():
            parent = hist[pts]
            lst.sort(key=lambda r: float(r["ts"]))
            parent.update({"thread_ts": pts, "reply_count": len(lst), "reply_users_count": len({r.get("user") or r.get("bot_id") for r in lst}),
                           "reply_users": sorted({r.get("user") or r.get("bot_id") for r in lst}), "latest_reply": lst[-1]["ts"], "is_locked": False, "subscribed": False})
            for r in lst:
                if r.get("subtype") == "thread_broadcast":
                    r["root"] = {k: parent[k] for k in ("type", "ts", "text", "user", "thread_ts", "reply_count", "latest_reply") if k in parent}
                    hist[r["ts"]] = r
            if parent.pop("_deleted", False):
                keep = {k: parent[k] for k in ("ts", "thread_ts", "reply_count", "reply_users_count", "reply_users", "latest_reply")}
                parent.clear()
                parent.update({"type": "message", "subtype": "tombstone", "text": "This message was deleted.", "user": "USLACKBOT", "hidden": True, **keep})
        for m in hist.values():
            m.pop("_deleted", None)
    return ws


def build_partner(ws):
    """The partner company's own workspace, Tidewater Maps, as Tomas sees it. It has one conversation of its own and
    the channel shared with Fernwood Labs. Slack gives a shared channel the same ID on both sides, so this is
    the case where two workspaces are easiest to mix up."""
    other = Workspace()
    other.team = next(iter(ws.external_teams.values()))
    other.me = next(uid for uid, u in ws.users.items() if u["name"] == "tomas")
    rosa = next(uid for uid, u in ws.users.items() if u["name"] == "rosa")
    other.anchor, other.users, other.files, other.usergroups = ws.anchor, ws.users, ws.files, {}
    shared = next(cid for cid, c in ws.conversations.items() if other.team["id"] in c.get("shared_team_ids", []))
    own = "C0TIDEHQ"
    end = datetime.combine(ws.anchor, datetime.min.time()).timestamp()
    hist, reps = {}, {}
    for i in range(24):
        ts = f"{end - (70 - 3 * i) * 86400 + 36000 + i * 97:.6f}"
        hist[ts] = {"type": "message", "ts": ts, "user": rosa if i % 2 else other.me, "team": other.team["id"], "text": f"Harbour chart {i + 1} of 24 is checked and filed."}
        if i % 8 == 3:
            r = {"type": "message", "ts": f"{float(ts) + 600:.6f}", "thread_ts": ts, "parent_user_id": hist[ts]["user"], "user": other.me, "text": f"Thanks, chart {i + 1} looks right."}
            reps[ts] = [r]
            hist[ts].update(thread_ts=ts, reply_count=1, reply_users=[other.me], reply_users_count=1, latest_reply=r["ts"])
    info = {"id": own, "name": "harbour-office", "is_channel": True, "is_group": False, "is_im": False, "is_mpim": False, "is_private": False,
            "is_archived": False, "is_member": True, "context_team_id": other.team["id"], "_members": [other.me, rosa]}
    other.conversations = {own: info, shared: ws.conversations[shared]}
    other.history = {own: hist, shared: ws.history[shared]}
    other.replies = {own: reps, shared: ws.replies[shared]}
    other.order = [own, shared]
    return other


def generate_deploys(ws, cid, n, day_ts, unique_ts, rng, days, bot):
    """Routine deploy notices on working days, enough to need several pages."""
    services = ["api", "sync", "web", "ios", "android", "worker"]
    people = ["ari", "cam", "dee", "kai", "ivan"]
    version = {s: [2, 0, 0] for s in services}
    hist = ws.history[cid]
    made = 0
    day = 1
    while made < n:
        when = datetime.fromtimestamp(day_ts(day, 0, 0, 0))
        if when.weekday() < 5:
            for _ in range(rng.randint(3, 8)):
                if made >= n:
                    break
                s = rng.choice(services)
                v = version[s]
                v[2] += 1
                if rng.random() < 0.08:
                    v[1] += 1
                    v[2] = 0
                who = rng.choice(people)
                ok = rng.random() > 0.05
                t = day_ts(day, rng.randint(9, 17), rng.randint(0, 59), rng.randint(0, 59) + rng.random())
                ts = unique_ts(t)
                env = "production" if rng.random() < 0.7 else "staging"
                text = (f"Deployed *{s}* {'.'.join(map(str, v))} to {env}" if ok else f"Deploy of *{s}* {'.'.join(map(str, v))} to {env} failed and was rolled back")
                hist[ts] = {"type": "message", "subtype": "bot_message", "ts": ts, "bot_id": bot["id"], "username": bot["name"], "text": text,
                            "bot_profile": {"id": bot["id"], "name": bot["name"], "app_id": bot["app_id"], "team_id": ws.team["id"], "deleted": False},
                            "attachments": [{"id": 1, "color": "2eb886" if ok else "a30200", "fallback": text,
                                             "fields": [{"title": "Started by", "value": f"<@{ws_user(ws, who)}>", "short": True},
                                                        {"title": "Duration", "value": f"{rng.randint(1, 9)}m {rng.randint(0, 59)}s", "short": True}]}]}
                made += 1
        day = day + 1 if day < days else 1


def ws_user(ws, handle):
    for uid, u in ws.users.items():
        if u["name"] == handle:
            return uid
    return handle


if __name__ == "__main__":
    import sys
    ws = build()
    total = sum(len(h) for h in ws.history.values()) + sum(len(r) for reps in ws.replies.values() for r in reps.values())
    print(f"{ws.team['name']}: {len(ws.conversations)} conversations, {len(ws.users)} people, {total} messages, {len(ws.files)} files")
    for cid in ws.order:
        c = ws.conversations[cid]
        n = len(ws.history[cid])
        r = sum(len(x) for x in ws.replies[cid].values())
        print(f"  {cid:10} {c.get('name') or 'DM':24} {n:4} messages, {r:3} replies")
    if "--dump" in sys.argv:
        cid = sys.argv[sys.argv.index("--dump") + 1]
        for ts in sorted(ws.history[cid], key=float)[:int(sys.argv[-1]) if sys.argv[-1].isdigit() else 5]:
            print(json.dumps(ws.history[cid][ts], indent=1))
