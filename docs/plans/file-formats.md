---
description: Spec for exporting many conversations at once, with their attachments, as a zip made by the merge page or merge.py.
tags: [spec, export, zip, attachments]
verified: { "date": "2026-12-26" }
---

# Spec: a zip with attachments

Backlog P2.11. The other formats shipped with 1.8.0: the viewer shares one conversation or thread as a copy, Markdown, print, CSV, a web page or JSON. [SPEC.md](../SPEC.md) describes them. This is what is left, for when someone needs it.

**Left out on purpose:** Word files. Word opens the web page version, and writing real `.docx` files adds a lot of code for little gain.

## What it does

This runs in Python because only a program outside the browser can read the attachment files.

- `merge.py --export FOLDER --conversations ID,ID --format md|html|csv [--from DATE] [--to DATE] [--attachments]`
- The merge page gets an **Export** section: tick conversations, choose a format and dates, tick **Include attachments**.
- Links inside the exported files point to the attachments inside the zip.
- Exporting shall never change the archive.

## Rules

- Each format shall hold the same messages as the viewer's share of that conversation with the same dates, and say what was left out in the same words.
- File names shall follow `conversation-name_from_to.ext`, using the name cleaning `merge.py` already applies.
- No file shall contain a path on your computer, the session token, or people's email addresses.

## Done when

- After the zip is moved to another folder and opened there, its attachment links still open.
- The archive's files are byte-for-byte the same before and after an export.
