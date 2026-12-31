# Message Export & Archive for Slack

**Your own offline copy of the Slack conversations that matter to you: captured from your browser, merged into one archive, readable without Slack.**

*Works with Slack in the browser. It does not read Microsoft Teams or other chat apps. The panel, merge page and viewer use the short name, Message Archive.*

> Not affiliated with or endorsed by Slack. Use it only on workspaces and conversations you are allowed to copy, and follow your workspace's policies (see [Responsible use](#responsible-use)).

## Read this first: how it works, and the risk

**This is not an official Slack app. It uses the sign-in your open Slack tab already has**, and asks Slack for messages the way Slack's own page does. There is no separate permission screen from Slack.

- **It can act as you.** From when you open the panel until you unload it or reload the Slack tab, its code could do anything your Slack account can do. It is written only to read, but Slack does not enforce that. Install it only from a source you trust.
- **It may not be allowed.** Slack's rules restrict unpublished ways of reading its data, and copying it in bulk. They don't say whether a tool like this counts. Your workspace may have its own rules. If it is a work Slack, ask first.
- **Your copies are not protected.** They are ordinary, unencrypted files. Anyone who can open the folder can read them, including other people's messages.

**[How it reads Slack, and every risk in detail](docs/RISKS.md)**: what is sent where, what is kept, what could go wrong and how to lower the risk.

## Why

Conversations hold decisions, context and history you may need later, but they live on someone else's server, under someone else's retention settings. Slack's own export is for workspace admins and depends on the plan. Command-line tools exist, but they ask you to work in a terminal.

This tool is for one person who wants to keep **chosen** conversations, not the whole workspace, with as little setup as possible:

- **Nothing to install in Slack.** No Slack app and no token to create: it runs in the Slack tab you are already signed in to. That also means nobody is asked to approve it, so checking that it is allowed is up to you.
- **No online service and no tracking.** Nothing you save is sent to the makers of this tool or to anyone else. The panel talks only to Slack. It reads the session that Slack's page keeps in the browser, holds its own copy in the tab's memory, and writes it nowhere.
- **No dependencies, no build step.** Plain JavaScript and the Python 3 standard library, so what you read is what runs.
- **Polite by default.** It scans the messages, estimates the rest and asks first when that would take long. It paces its calls, waits when Slack asks it to slow down, and stops reading at a limit per run and a limit per day.

## How it works

```text
Slack tab in Chrome           Your computer
┌────────────────────┐        ┌──────────────────────────────────────────┐
│ capture panel      │  JSON  │ merge.py                                 │
│ (browser           │ ─────► │  - one archive, no duplicates            │
│  extension)        │  + zip │  - edits kept as versions                │
│                    │        │  - deletions flagged, never removed      │
└────────────────────┘        │  - transcripts, AI files (optional)      │
   downloads only             │ archive/viewer.html (offline)            │
                              └──────────────────────────────────────────┘
```

1. **Capture.** A panel on app.slack.com saves a channel, DM, group DM or single thread: a date range, since the last save, or everything, with thread replies and, if you want, attachments as one zip. A watch list brings a set of conversations up to date in one click.
2. **Merge.** `merge.py` folds every capture into one archive. A local merge page (`merge_ui.py`) does it without a terminal, and on macOS a background job (`auto_merge.py`) can do it by itself whenever a capture lands.
3. **Read.** `archive/viewer.html` is one offline page: a chat-style reader with threads, emoji, file cards and picture previews, plus charts of activity over time, when people post, the most active people, the biggest threads, and which date ranges you have captured. **Open viewer** in the panel opens it. **Share** hands one conversation or thread to someone else: as a copy to paste, Markdown, PDF, a web page, CSV or JSON. Each conversation also has its own folder, named after it, with a markdown transcript when you merge with `--markdown`.
4. **Ask.** With `--markdown`, every merge also writes two files made for AI assistants: `archive/all-conversations.md` (every message, one per line) and `archive/recent-conversations.md` (the last 30 days, or the number you choose). You can leave out direct messages or single conversations. See [Pointing an AI assistant at the archive](docs/USAGE.md#pointing-an-ai-assistant-at-the-archive).

## Try it in two minutes, on fake data

You need Google Chrome (or another Chromium browser) and Python 3. No Slack account is involved. Get the tool with **Code**, then **Download ZIP**, on its GitHub page, extract it, and open a terminal in that folder. On Windows 11, right-click inside the folder and choose **Open in Terminal**. On a Mac, open Terminal, type `cd` and a space, drag the folder onto the window and press Return. On Windows, write `py` where the commands say `python3`. No Python yet? Get it from [python.org](https://www.python.org/downloads/).

```bash
python3 tests/mock_slack_server.py
```

The terminal says **Mock Slack (Fernwood Labs, ...)** with the address, and keeps running. Open `http://localhost:8765/client/T0MOCK/C0MOCK1`. It is **Fernwood Labs**, a fictional company with 18 people (two of them from a partner company) and 17 conversations (about 1,000 messages, with threads, files, apps, bots and edits). Agree to the panel's question and save a conversation. Then, in a second terminal, merge and open the viewer:

```bash
python3 merge.py --inbox tests/out --archive tests/archive --open
```

It lists each capture it takes, ends with **Archive ...: 1 conversations, 1 captures imported.**, and opens the viewer in your browser. Stop the fake Slack with Ctrl+C.

## Use it on your own Slack

1. **Get the tool.** On its GitHub page, press **Code**, then **Download ZIP**, and extract the whole zip. Put the folder somewhere it can stay, because the browser loads the extension from it.
2. **Get Python 3.8 or later**, which does the merging. If you don't have it, download it from [python.org](https://www.python.org/downloads/). [How to check](docs/USAGE.md#get-the-tool-and-python).
3. **Load the extension, once.** Open `chrome://extensions` (`edge://extensions` in Edge) and turn on **Developer mode**. Press **Load unpacked** and pick the `extension` folder inside the tool folder. To keep its button in sight, open the puzzle-piece menu in the toolbar and press the pin next to **Message Export & Archive for Slack**.
4. **Open the panel.** Go to `https://app.slack.com` in the browser, not the Slack desktop app, and sign in. Click the **Message Archive** toolbar button. The panel says what it does and asks whether to go on.
5. **Save something small first.** Open a small DM. On the **Save** tab choose **7 days**, leave attachments on **Details only**, press **Scan and estimate**, then **Continue**. The file arrives in `chat-export` in your Downloads folder.
6. **Merge it.** Double-click `Merge chat exports.cmd` (Windows) or `Merge chat exports.command` (macOS) in the tool folder. A page opens in your browser: press **Merge**. On Linux, run `python3 merge_ui.py` in the tool folder. Windows may ask first, because the file came from the internet: press **More info**, then **Run anyway**, if you trust where you got it.
7. **Read it.** Press **Open the viewer** on the same page. The conversation is under **Messages**.

If something does not work, see [Troubleshooting](docs/USAGE.md#troubleshooting). To merge in a terminal instead, run `python3 merge.py --move --markdown --open` (`py` on Windows).

**Coming from an earlier version?** [Updating to a newer version](docs/USAGE.md#updating-to-a-newer-version) says where the new files go.

The full guide is [docs/USAGE.md](docs/USAGE.md), also as an interactive page with copy buttons and ticks: [docs/user-guide.html](docs/user-guide.html). GitHub shows that page as code, so open it from the folder you downloaded.

## Status

**This is a pre-release. It has only been tested on a fake Slack, not yet on a real workspace.** The ticks below are for earlier versions.

Version 1.8.0. What has been used where:

| | Real workspace | Mock only |
|---|---|---|
| Capture with threads, images and the zip; finding group DMs | ✅ | |
| The extension: updating a watch list, then merging, some of it automatically | ✅ 1.2.4, in Edge | |
| One zip per watch-list update, with progress for each conversation | ✅ 1.4.0, in Edge | |
| The two files for AI assistants, written from a real archive | ✅ 1.5.0 | |
| Docking with Slack made narrower | ✅ 1.2.3, in Edge; the thread pane and minimising not checked | |
| Updates that catch first replies, edits and deletions on messages already saved | | 🧪 1.4.1 |
| The session token going to Slack addresses only | | 🧪 1.5.1 |
| Attachments fetched from Slack addresses only | | 🧪 1.5.2 |
| A save counting only once its file is confirmed; the safer merge and viewer | | 🧪 1.5.3 |
| Naming the periods and threads that were not saved; data kept apart for each workspace and person | | 🧪 1.5.4 |
| The question before the first use, no standing access to Slack, and the panel out of reach of the page's code | | 🧪 1.7.0 |
| Sharing from the viewer, app messages and link previews shown, a damaged archive that repairs itself | | 🧪 1.8.0 |
| **Open viewer** from the panel | | 🧪 1.4.0 |
| Opening a conversation in the same tab, pacing on a very large channel | | 🧪 |

Enterprise Grid workspaces have not been tried. [docs/USAGE.md](docs/USAGE.md#what-has-been-confirmed-and-what-has-not-) has the detail.

**Reports from other workspaces are the most useful contribution right now**, including "it worked".

## Privacy and safety

- The panel reads the Slack session from where Slack's page keeps it in the browser, and holds its own copy in memory only. It never writes it to browser storage, a file, a zip or an error message.
- The panel sends the session token, and all its requests, to Slack addresses only. A file Slack only links to, such as a Google Drive document, is listed with its link and never requested. `merge.py`, the merge page and the viewer make no network calls; the merge page listens on 127.0.0.1 only.
- The archive is plain JSON, markdown and attachments in a folder you choose. It is not encrypted; protect it as you would the conversations themselves.
- The files for AI assistants hold everything you saved, direct messages included, unless you leave something out on the merge page. Giving one to an assistant shares it with whoever runs that assistant.

[docs/RISKS.md](docs/RISKS.md) explains all of this in detail. [SECURITY.md](SECURITY.md) says how to report a problem privately.

## Responsible use

- Copy only conversations you are a member of and are allowed to keep. Work workspaces usually have policies on this; check them, and tell your workspace admins or security team if they expect to hear about tools like this.
- Mind your workspace's retention settings: a local copy keeps what retention would delete.
- The tool does not hide that it is automated. Its pacing and limits are there to keep the number of requests low. They cannot promise that Slack never objects. Do not raise them to scrape a workspace.
- If Slack answers that your organisation restricts this kind of access, stop. Do not work around it.
- The archive holds other people's messages. Store it somewhere private and do not publish it.

## What it does not do

- Capture a whole workspace, every channel, or the member directory.
- Run captures on a schedule. Every capture starts with a click (merging can run by itself).
- Canvases, lists or huddle notes.

## Roadmap

[BACKLOG.md](BACKLOG.md) is the prioritized list: what is still open around publishing (such as clearing the name), what makes it trustworthy on more workspaces, and bigger ideas such as saving straight into a folder you pick and other chat apps.

## Contributing

[CONTRIBUTING.md](CONTRIBUTING.md) explains how to test a change against the mock and the fictional workspace, how to run the merge test (`python3 tests/test_merge.py`, Python only), and the release checklist.

## Documents

| Document | What it covers |
|---|---|
| [docs/RISKS.md](docs/RISKS.md) | **How it reads Slack, and every risk in detail.** Read it before using the tool at work |
| [docs/USAGE.md](docs/USAGE.md) | Setup, every task, settings, troubleshooting |
| [docs/user-guide.html](docs/user-guide.html) | The same guide as a page with copy buttons, ticks and a Copy status export |
| [docs/file-saving-guide.html](docs/file-saving-guide.html) | How an extension can save files: limits, approaches, parts, store and Slack rules |
| [docs/plans/](docs/plans/README.md) | Specs and approaches for the next features, in order |
| [docs/plans/how-it-reads-slack.md](docs/plans/how-it-reads-slack.md) | For maintainers: store approval, Slack's rules, and what another method would cost |
| [docs/store-listing.md](docs/store-listing.md) | Draft words for a store page. Not submitted |
| [docs/SPEC.md](docs/SPEC.md) | Behaviour, limits, the capture and zip file formats, merge rules, safety commitments |
| [docs/UI.md](docs/UI.md) | Every screen of the panel and the viewer |
| [BACKLOG.md](BACKLOG.md) | What is planned, in priority order |
| [SECURITY.md](SECURITY.md) | What the tool does with your session and data, and how to report a problem |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Testing changes, the merge test, the release checklist |
| [AGENTS.md](AGENTS.md) | Short rules for coding agents that work on this repository |
| [CHANGELOG.md](CHANGELOG.md) | What changed in each version |

## Files

| File | What it is |
|---|---|
| `extension/` | The browser extension: the capture panel (`panel.js`) and its service worker. Load it unpacked. |
| `merge.py` | Merges captures into `archive/`, writes the restore file, the viewer and, with `--markdown`, the transcripts and the files for AI assistants |
| `merge_ui.py`, `Merge chat exports.cmd`, `Merge chat exports.command` | A local page for merging without a terminal (double-click the `.cmd` file on Windows, the `.command` file on macOS) |
| `auto_merge.py`, `Automatic merging on or off.command` | macOS: merges new captures by themselves when they land in the save folder, with a notification |
| `viewer-template.html` | The viewer page `merge.py` fills in |
| `tests/mock_slack_server.py` | A mock Slack page and API serving the fictional test workspace (`tests/workspace/`) |
| `tests/test_merge.py` | Merge test against frozen captures (`tests/fixtures/`) and expected results (`tests/expected/`) |
| `tests/test_merge_safety.py`, `tests/test_merge_periods.py`, `tests/test_merge_random.py` | More merge tests: interrupted merges and damaged files, saved periods, and random orders of events (Python only) |
| `tests/test_launcher.py` | Opens the merge page with the file people double-click (Python only) |
| `tests/test_viewer.mjs` | Checks the viewer, sharing and the merge page in a headless Chrome, also with hostile data (Node, Python and Chrome) |
| `tests/make_captures.mjs` | Makes the frozen captures again by driving the real panel against the mock (Node and Chrome) |
| `tests/test_isolation.mjs` | Checks that the page's code cannot reach the panel or its storage, and that reloading the extension loses nothing (Node, Python and Chrome) |
| `tests/test_extension.mjs` | Loads the extension into a headless Chrome against the mock and checks storage, saving, restore and early tabs (Node and Chrome) |
| `tests/test_completeness.mjs` | Saves in awkward ways and compares the result with everything the test workspace holds (Node, Python and Chrome) |
| `tools/package_extension.py`, `store/` | Builds the zip for the browser stores, and the pictures for a store page. Nothing has been submitted |
| `tests/test_store.mjs` | Checks that zip, and the extension as a store installs it (Node, Python and Chrome) |
| `tests/test_attachments.mjs` | Checks that attachments are requested from Slack addresses only (Node, Python and Chrome) |
| `tests/test_folder_checks.mjs`, `tests/folder-checks/` | Checks for a planned way to save straight into a folder (Node and Chrome) |

## Alternatives

- **Slack's own export**: workspace owners and admins can export workspace data from the workspace settings; what it includes depends on the plan.
- **[slackdump](https://github.com/rusq/slackdump)**: a command-line tool that saves conversations and files; more complete, and it runs outside the browser.

## License

[MIT](LICENSE). Copyright (c) 2026 prisant-labs.

Slack is a trademark and service mark of Slack Technologies, Inc., registered in the U.S. and in other countries. This tool is not created by, affiliated with, or supported by Slack Technologies, LLC.
