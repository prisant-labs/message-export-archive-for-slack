#!/usr/bin/env python3
"""Message Archive - merge new captures automatically (macOS).

    python3 auto_merge.py --install     turn automatic merging on
    python3 auto_merge.py --uninstall   turn it off
    python3 auto_merge.py --status      say whether it is on, and show the last result
    python3 auto_merge.py               merge once now, the same way the background job does

When it is on, a background job (a LaunchAgent named local.chat-export.auto-merge)
watches the save folder. Whenever a file appears there, and every 30 minutes in case
one was missed, it:

  1. waits until Chrome has finished downloading (no temporary download files and
     nothing changed for 30 seconds), so a capture and its zip are merged together;
  2. does nothing at all if no capture is waiting and none is left to tidy up;
  3. runs merge.py with --move and --markdown (and the folders the merge page uses),
     so each capture and zip leaves the save folder once the archive holds everything
     in it. A capture whose zip has not arrived stays until it does;
  4. shows a Mac notification with the result and adds it to _local/auto-merge.log.

Folders come from _local/merge-ui.json, the same settings the merge page remembers;
change them on the merge page. merge.py lets one merge at a time write to the archive,
so the merge page and this job can never overlap.

Python 3 standard library only.
"""
import argparse
import contextlib
import io
import json
import os
import plistlib
import re
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import merge  # noqa: E402

LABEL = "local.chat-export.auto-merge"
PLIST = Path.home() / "Library" / "LaunchAgents" / f"{LABEL}.plist"
LOCAL = HERE / "_local"
SETTINGS = LOCAL / "merge-ui.json"
LOG = LOCAL / "auto-merge.log"
LAST = LOCAL / "auto-merge-last.json"
EVERY_S = 1800       # also run every 30 minutes
QUIET_S = 30         # nothing in the save folder may change for this long before merging
STALE_S = 600        # a temporary file unchanged for this long is not a download in progress
MAX_WAIT_S = 600     # give up waiting for downloads after 10 minutes; the next run tries again
TEMP_SUFFIXES = (".crdownload", ".download", ".part", ".partial", ".tmp")


def settings():
    """The folders to use. Raises ValueError when the settings file is there but cannot be used: guessing would
    merge from, and tidy up, a folder nobody chose."""
    s = {"inbox": str(Path.home() / "Downloads"), "archive": str(HERE / "archive")}
    try:
        text = SETTINGS.read_text(encoding="utf-8")
    except FileNotFoundError:
        text = json.dumps(s)  # nothing chosen yet
    except (OSError, UnicodeDecodeError) as e:
        raise ValueError(f"the settings file {SETTINGS} could not be read ({e})")
    try:
        saved = json.loads(text)
    except ValueError as e:
        raise ValueError(f"the settings file {SETTINGS} is damaged ({e})")
    if not isinstance(saved, dict) or not all(isinstance(saved.get(k), str) and saved[k].strip() for k in s):
        raise ValueError(f"the settings file {SETTINGS} does not name the folders")
    s.update(saved)
    return Path(s["inbox"]).expanduser().resolve(), Path(s["archive"]).expanduser().resolve()


def log(line):
    LOCAL.mkdir(exist_ok=True)
    with open(LOG, "a", encoding="utf-8") as f:
        f.write(f"{datetime.now().strftime('%Y-%m-%d %H:%M:%S')}  {line}\n")


def notify(title, text):
    if sys.platform != "darwin":
        return
    q = lambda v: '"' + str(v).replace("\\", "\\\\").replace('"', '\\"') + '"'
    subprocess.run(["osascript", "-e", f"display notification {q(text)} with title {q(title)}"],
                   capture_output=True, timeout=15)


# ---------------------------------------------------------------- waiting for downloads
def files_in(inbox):
    out = []
    for p in inbox.rglob("*"):
        rel = p.relative_to(inbox)
        if len(rel.parts) > merge.MAX_DEPTH or any(part.startswith(".") for part in rel.parts[:-1]):
            continue
        if p.is_file():
            out.append(p)
    return out


def settled(inbox, archive):
    """True once no download is in progress and nothing has changed for QUIET_S seconds."""
    now = time.time()
    for p in files_in(inbox):
        if archive == p or archive in p.parents:
            continue
        name = p.name.lower()
        if name.endswith(TEMP_SUFFIXES) or name.startswith(".com.google.chrome"):
            if now - p.stat().st_mtime < STALE_S:
                return False
            continue
        if name.startswith(("chatexport", "slackbackup")) and now - p.stat().st_mtime < QUIET_S:
            return False
    return True


def wait_until_settled(inbox, archive):
    deadline = time.time() + MAX_WAIT_S
    while not settled(inbox, archive):
        if time.time() > deadline:
            return False
        time.sleep(5)
    return True


# ---------------------------------------------------------------- one run
def work_waiting(inbox, archive):
    """Captures not merged yet; and what else there is to do: merged captures still in the save folder, and damaged records
    of the archive. When a record cannot be read, the merge says why."""
    try:
        records = archive, *merge.load_records(archive)
        new, left = [], merge.to_rebuild(archive, records[1])
    except OSError:
        return [], [archive]
    for p, d in merge.find_captures(inbox, skip=archive):
        (new if merge.is_new(p, d, *records) else left).append(p)
    for p, inside, _ in merge.find_batches(inbox, skip=archive):
        if inside:
            (new if merge.not_in_archive(p, inside, *records) else left).append(p)
    return new, left


def run_once(quiet_when_idle=True):
    try:
        inbox, archive = settings()
    except ValueError as e:
        summary = f"Nothing was merged: {e}. Open the merge page and choose the folders again."
        log(summary)
        notify("Message Archive", summary)
        print(summary)
        return 1
    if not inbox.is_dir():
        log(f"save folder not found: {inbox}")
        return 1

    def look():
        # the job says nothing here about a file that is skipped: the log says it when there is something to merge
        with contextlib.redirect_stdout(io.StringIO() if quiet_when_idle else sys.stdout):
            return work_waiting(inbox, archive)
    new, left = look()
    if not new and not left:
        if not quiet_when_idle:
            print("Nothing waiting: every capture in the save folder is already merged and tidied.")
        return 0  # nothing to do; the background job says nothing
    if not wait_until_settled(inbox, archive):
        log("downloads still in progress after 10 minutes; will try again on the next run")
        return 0
    new, left = look()
    if not new and not left:
        return 0

    buf = io.StringIO()
    with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(buf):
        try:
            code = merge.main(["--inbox", str(inbox), "--archive", str(archive), "--move", "--markdown"])
        except SystemExit as e:
            code = e.code
        except Exception as e:  # report, never crash silently
            print(f"Error: {e!r}")
            code = 1
    out = buf.getvalue().encode("utf-8", "replace").decode("utf-8")  # neither the log nor the notice can hold half an emoji
    ok = code in (0, None)

    lines = out.split("\n")  # not splitlines: a file name can hold other characters that it takes for a line break
    merged = [ln for ln in lines if ln.startswith("  + ")]
    new_msgs = sum(int(m.group(1)) for ln in merged for m in [re.search(r"new (\d+)", ln)] if m)
    kept = [ln.split("kept ", 1)[1].split(":", 1)[0] for ln in lines if ln.strip().startswith("kept ")]
    late = [ln for ln in lines if ln.startswith("  ~ ")]
    rebuilt = [ln[4:] for ln in lines if ln.startswith("  * ")]  # damaged records and copies in the archive
    skipped = [ln for ln in lines if ln.startswith("  skip ") and not ln.endswith(merge.SHARED_COPY)]  # a shared copy is there to stay
    convs = sorted({re.sub(r"^(?:chatexport|slackbackup)_(.+?)_[A-Z0-9]+_\d{8}-\d{6}_[0-9a-f]+(?: \(\d+\))?\.json$", r"\1", ln[4:].partition("  [")[0]) for ln in merged})

    if not ok:
        problem = " ".join(ln for ln in lines if ln.startswith("Not everything was ")) or "The merge stopped with an error."
        summary = f"{problem} See _local/auto-merge.log."
    elif merged:
        summary = (f"{len(merged)} capture{'s' if len(merged) != 1 else ''} merged, {new_msgs:,} new message{'s' if new_msgs != 1 else ''}"
                   + (f" ({', '.join(convs[:3])}{'...' if len(convs) > 3 else ''})" if convs else "") + ".")
    elif late:
        summary = f"Attachments that arrived late were added for {len(late)} capture{'s' if len(late) != 1 else ''}."
    elif kept or skipped:
        summary = "Nothing new was merged."
    elif rebuilt:
        summary = ""
    else:
        summary = "Tidied the save folder: merged files removed."
    if kept:
        summary += f" {len(kept)} file{'s' if len(kept) != 1 else ''} stayed in the save folder; the log says why."
    if rebuilt:
        more = f"{len(rebuilt) - 1} more damaged file{'s' if len(rebuilt) != 2 else ''} in the archive: the log says more." if rebuilt[1:] else ""
        summary = " ".join(filter(None, (rebuilt[0], more, summary)))
    newer = [ln.strip() for ln in lines if ln.startswith("  " + merge.NEWER_EXTENSION)]
    summary = " ".join(filter(None, (summary, *newer)))

    log(summary)
    for ln in out.strip().split("\n"):
        log("    " + ln)
    LOCAL.mkdir(exist_ok=True)
    merge.write_json(LAST, {"at": datetime.now().isoformat(timespec="seconds"), "ok": ok, "summary": summary,
                            "merged": len(merged), "new_messages": new_msgs, "kept": kept})
    if not ok or merged or kept or late or rebuilt or newer:
        notify("Message Archive", summary)
    if not quiet_when_idle:
        print(summary)
    return 0 if ok else 1


# ---------------------------------------------------------------- on / off
def launchctl(*args):
    return subprocess.run(["launchctl", *args], capture_output=True, text=True)


def install():
    if sys.platform != "darwin":
        print("Automatic merging uses a macOS LaunchAgent. On other systems, schedule `python3 auto_merge.py` (on Windows, `py auto_merge.py`) yourself.")
        return 1
    inbox, archive = settings()
    if not inbox.is_dir():
        print(f"The save folder {inbox} does not exist. Set it on the merge page first.")
        return 1
    LOCAL.mkdir(exist_ok=True)
    plist = {
        "Label": LABEL,
        "ProgramArguments": [sys.executable, str(HERE / "auto_merge.py"), "--from-job"],
        "WatchPaths": [str(inbox)],
        "StartInterval": EVERY_S,
        "RunAtLoad": True,
        "ThrottleInterval": 30,
        "ProcessType": "Background",
        "StandardOutPath": str(LOCAL / "auto-merge-job.log"),
        "StandardErrorPath": str(LOCAL / "auto-merge-job.log"),
    }
    uid = str(os.getuid())
    launchctl("bootout", f"gui/{uid}/{LABEL}")
    PLIST.parent.mkdir(parents=True, exist_ok=True)
    with open(PLIST, "wb") as f:
        plistlib.dump(plist, f)
    r = launchctl("bootstrap", f"gui/{uid}", str(PLIST))
    if r.returncode != 0:
        print(f"Could not start the background job: {r.stderr.strip() or r.stdout.strip()}")
        return 1
    log(f"automatic merging turned on (save folder {inbox})")
    print(f"Automatic merging is on.\n  Save folder watched: {inbox}\n  Archive: {archive}\n"
          f"  Runs when a file lands there, and every {EVERY_S // 60} minutes.\n  Log: {LOG}")
    return 0


def uninstall():
    launchctl("bootout", f"gui/{os.getuid()}/{LABEL}")
    existed = PLIST.exists()
    if existed:
        PLIST.unlink()
    log("automatic merging turned off")
    print("Automatic merging is off." if existed else "Automatic merging was not on.")
    return 0


def status():
    on = PLIST.exists() and launchctl("print", f"gui/{os.getuid()}/{LABEL}").returncode == 0
    inbox, archive = settings()
    print(f"Automatic merging is {'on' if on else 'off'}.")
    print(f"  Save folder: {inbox}\n  Archive: {archive}")
    last = merge.load_json(LAST, None)
    if last:
        print(f"  Last merge: {last.get('at')}: {last.get('summary')}")
    return 0


def main(argv=None):
    ap = argparse.ArgumentParser(description="Merge new Message Archive captures automatically (macOS LaunchAgent).")
    g = ap.add_mutually_exclusive_group()
    g.add_argument("--install", action="store_true", help="turn automatic merging on")
    g.add_argument("--uninstall", action="store_true", help="turn automatic merging off")
    g.add_argument("--status", action="store_true", help="say whether it is on and show the last result")
    g.add_argument("--toggle", action="store_true", help="turn it on if off, off if on")
    g.add_argument("--from-job", action="store_true", help=argparse.SUPPRESS)
    a = ap.parse_args(argv)
    merge.print_any_name()
    if a.install or a.status or (a.toggle and not PLIST.exists()):
        try:
            settings()
        except ValueError as e:
            print(f"Stopped: {e}. Open the merge page and choose the folders again.")
            return 1
    if a.install:
        return install()
    if a.uninstall:
        return uninstall()
    if a.status:
        return status()
    if a.toggle:
        return uninstall() if PLIST.exists() else install()
    return run_once(quiet_when_idle=a.from_job)


if __name__ == "__main__":
    sys.exit(main())
