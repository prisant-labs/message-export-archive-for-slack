#!/usr/bin/env python3
"""Builds the zip that the Chrome Web Store and Microsoft Edge Add-ons take.

    python3 tools/package_extension.py [--out FOLDER]

Only the files named in FILES go in. That matters: merge.py keeps a copy of a person's own watch list in extension/, and
zipping that folder by hand would publish it. The same sources always give the same bytes. Python 3 standard library only.
"""
import argparse
import json
import re
import subprocess
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
# bridge.js stays out: only a copy that was loaded from a folder as 1.5.4 can still ask for it (see CONTRIBUTING.md)
FILES = {
    "manifest.json": "extension/manifest.json", "background.js": "extension/background.js", "panel.js": "extension/panel.js",
    **{f"icons/icon-{n}.png": f"extension/icons/icon-{n}.png" for n in (16, 32, 48, 128)}, "LICENSE": "LICENSE",
}


def text_of(path):
    """The file with the line ends that Git stores, so that Windows gives the same bytes as Linux."""
    data = path.read_bytes()
    return data if path.suffix == ".png" else data.replace(b"\r\n", b"\n")


def problems(files):
    """What a store would refuse, or what would not work once it is installed."""
    out = []
    manifest = json.loads(files["manifest.json"])
    panel = files["panel.js"].decode("utf-8")
    code = panel + files["background.js"].decode("utf-8")
    version = re.search(r"TOOL_VERSION = '([^']+)'", panel)
    if not version or version[1] != manifest["version"]:
        out.append("manifest.json and panel.js name different versions")
    if len(manifest["description"]) > 132:
        out.append(f"the description has {len(manifest['description'])} characters, and Chrome allows 132")
    if "update_url" in manifest:
        out.append("the manifest has an update_url, which only a store may add")
    if re.search(r"\b(chrome|google|edge|microsoft)\b", f"{manifest['name']} {manifest['description']}", re.I):
        out.append("the name or the description names a browser, which Edge refuses")
    if "const SLACK = 'https://app.slack.com';" not in code:
        out.append("background.js does not work on Slack's own address")
    asked = [*manifest["icons"].values(), *manifest["action"]["default_icon"].values(), manifest["background"]["service_worker"],
             *re.findall(r"files: \['([^']+)'\]", code)]
    out += [f"{name} is needed and is not in the package" for name in asked if name not in files]
    return out


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", type=Path, default=ROOT / "dist", help="folder for the zip (default: dist/)")
    args = ap.parse_args()
    files = {name: text_of(ROOT / src) for name, src in FILES.items()}
    wrong = problems(files)
    if wrong:
        sys.exit("No package was made:\n" + "\n".join(f"  - {w}" for w in wrong))
    args.out.mkdir(parents=True, exist_ok=True)
    out = args.out / f"message-archive-{json.loads(files['manifest.json'])['version']}.zip"
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        for name in sorted(files):
            entry = zipfile.ZipInfo(name, (2026, 1, 1, 0, 0, 0))
            entry.compress_type, entry.external_attr, entry.create_system = zipfile.ZIP_DEFLATED, 0o644 << 16, 3
            z.writestr(entry, files[name])
    print(f"{out}: {len(files)} files, {out.stat().st_size:,} bytes")
    try:
        changed = subprocess.run(["git", "status", "--porcelain", "--", *FILES.values()], cwd=ROOT, capture_output=True, text=True, check=True).stdout
        if changed:
            print("Note: some of these files have changes that are not committed. Build what you submit from the tag.")
    except (OSError, subprocess.CalledProcessError):
        pass  # a downloaded copy has no Git
    return out


if __name__ == "__main__":
    main()
