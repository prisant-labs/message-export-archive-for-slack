---
description: Spec for exporting conversations as CSV, a standalone web page, JSON, and a zip with attachments.
tags: [spec, export, csv, html, json, markdown, pdf, attachments]
verified: { "date": "2026-12-22" }
---

# Spec: export as other file formats

Backlog P2.11. Builds on the Share window and selection in [share from the viewer](share-from-viewer.md), which already covers Copy, Markdown and PDF through Print.

## Which format is for what

| Format | For | Where | Order |
|---|---|---|---|
| Markdown | Notes, wikis, AI assistants | Share window | Ships with P2.10 |
| PDF | A fixed record to send | Share window, through the browser's Print | Ships with P2.10 |
| **CSV** | Sorting and counting in Excel or Google Sheets | Share window | 1 |
| **Web page (HTML)** | Sending something readable that opens anywhere | Share window | 2 |
| **JSON** | Feeding another program | Share window | 3 |
| Zip with attachments | A full handover, many conversations at once | Merge page and `merge.py` | Later, when someone needs it |

**First set:** CSV, web page and JSON, beside the Markdown and PDF that come with sharing. The zip waits.

**Left out:** Word files. Word opens the web page version, and writing real `.docx` files adds a lot of code for little gain.

## Rules for every format

- Each format shall read the same selection, so the count, scope and left-out note are identical across formats.
- File names shall follow `conversation-name_from_to.ext`, using the name cleaning `merge.py` already applies.
- No file shall contain a path on your computer, the session token, or people's email addresses.

## CSV

One row per message or reply.

| Column | Example | Note |
|---|---|---|
| `sent_at` | `2026-12-09 14:05` | Local time |
| `utc_offset` | `-08:00` | So times can be compared across computers |
| `conversation` | `#product-launch` | |
| `author` | `Bea` | |
| `text` | `Ship it` | Plain text, line breaks kept |
| `is_reply` | `yes` | |
| `thread_started` | `2026-12-09 13:50` | Empty for messages outside a thread |
| `files` | `plan.pdf; logo.png` | Names only |
| `reactions` | `thumbsup 3` | |
| `edited`, `possibly_deleted` | `yes` | The second appears unless you hid those messages |
| `message_id` | `C0MOCK1-1734567890.123456` | Starts with letters so a spreadsheet keeps every digit |

- The file shall start with a byte order mark, so Excel reads accents and emoji correctly.
- Fields with commas, quotes or line breaks shall be quoted.
- **A cell starting with `=`, `+`, `-`, `@`, a tab or a carriage return shall get a leading apostrophe.** Otherwise a message could run as a formula in the reader's spreadsheet. The cost is a visible apostrophe on lines such as `- first point`, which the Share window mentions.

## Web page

- One file with its styles inside, no scripts, and nothing loaded from the internet.
- It uses the print layout from P2.10, so there is one design to maintain.
- Attachments appear as names. The viewer can't read the files to put them inside the page. The zip covers that need.

## JSON

- `format: "chat-export-selection"`, `format_version: 1`, then the details of the selection and its messages with names filled in.
- It is for other programs. `merge.py` shall refuse to import it, so a filtered copy can never enter the archive as if it were a capture.

## Later: zip with attachments

This runs in Python because only a program outside the browser can read the attachment files.

- `merge.py --export FOLDER --conversations ID,ID --format md|html|csv [--from DATE] [--to DATE] [--attachments]`
- The merge page gets an **Export** section: tick conversations, choose a format and dates, tick **Include attachments**.
- Links inside the exported files point to the attachments inside the zip.
- Exporting shall never change the archive.

## Done when

- A CSV of the test workspace opens in Excel, Numbers and Google Sheets with one row per message, correct accents, and every `message_id` intact.
- A test message starting with `=1+1` shows as text in all three.
- The web page opens with the network off and passes a check that it contains no script and no outside address.
- All formats of one selection report the same message count.
- `merge.py` refuses the JSON export and says why.

For the zip, when it is built:

- After it is moved to another folder, its attachment links still open.
- The archive's files are byte-for-byte the same before and after an export.

## Depends on

- **P2.10** for the selection and the Share window.
- **P1.2** for app messages. Until it lands, exports say when content isn't shown.
