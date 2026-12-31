# Contributing

Bug reports, reports from real workspaces, and fixes are welcome.

## Reporting what happened on a real workspace

Say which version (the panel title), browser, and whether the workspace uses single sign-on or Enterprise Grid. Include the red line from the DevTools Console if there is one. Never include tokens, cookies, capture files or anyone's messages.

## Testing changes

Test every change against the mock before real Slack, and run the merge test before any change to `merge.py` or the viewer.

GitHub runs the tests on Linux, Windows and macOS for every pull request, and on Linux only when something reaches `main`. So bring changes in through a pull request: a direct push to `main` is never tested on Windows or macOS.

### The test workspace

The mock serves **Fernwood Labs**, a fictional company that spends about 90 days shipping a trip-planning feature. Everything in it is invented. Emails use `example.com`, and links use `example.com` or `example.org`. It has 18 people, including a guest, a deactivated account and two people from a partner company, plus Slackbot, 5 apps and bots, and 17 conversations:

- **Channels:** #general, #product-launch, #design-crit (private), #eng-backend, an incident channel, #deploys (426 messages, so it needs several pages), #random, #support (a thread of 230 replies, so its replies need two pages), #eng-reviews (app messages with buttons, and an incoming webhook), #ext-tidewater-maps (shared with another company) and #driftwood-1x (archived).
- **Direct messages:** two DMs, a DM with yourself, a DM with Slackbot, and two group DMs (one with a guest).
- **What the messages contain:** threads, replies also sent to the channel, reactions, mentions of people, user groups and channels, `@here`, code blocks, lists, quotes, emoji, other languages, link previews, bot alerts, Slack's join, topic, rename and archive notices, `/me` actions, forwarded messages, pinned messages, right-to-left text, emoji sequences and skin tones, edits, and a deleted message whose replies remain.
- **Files:** real PNG pictures, PDFs, code snippets and a CSV, plus one file over the size limit, one deleted file, one hidden by the plan's storage limit, and a Google Drive file Slack only links to.

What was said lives in plain text files in [tests/workspace/](tests/workspace/), and [tests/workspace/README.md](tests/workspace/README.md) explains the format. Add a conversation or a storyline there; the mock reads it on start.

### The mock

The mock serves a fake app.slack.com page with a fake session and loads the real panel (`extension/panel.js`) into it, in page storage:

```bash
python3 tests/mock_slack_server.py [port] [--anchor YYYY-MM-DD] [--out DIR]
```

Open `http://localhost:8765/client/T0MOCK/C0MOCK1` (#product-launch). The page links every conversation and a DMs list with no ID in the address. Downloads are posted back to the server and written to `tests/out/` (or `--out`). The story's last day is yesterday, so date presets such as "last 7 days" find messages. `--anchor` sets that day.

| Option | What it tests |
|---|---|
| `?noload=1` | Opens the page without loading the panel, so the extension can load it. The extension works on Slack only, so make a copy for the mock with `node tests/extension_for_mock.mjs`, load it in a separate browser profile, and use `http://127.0.0.1:8765/...` |
| `?steal=wincap,doccap,docbub` | Slack-like listeners that move keys and pastes into a fake message box, at window capture, document capture and document bubble (all three by default) |
| `?spa=0` | Ignores address changes made from outside, to test the panel's "Open in a new tab" fallback |
| `POST /mock/advance` | In #product-launch: adds 12 messages, edits the newest older message (a since-last-save sees it), deletes an older one (an update sees that when it is from the 14 days before the last save) and adds a late reply to an older thread (the thread re-check finds it) |
| `POST /mock/late?channel=&before=` | On messages already saved, 3 or more days before `before` (default now): a first reply on one, an edit to another, and a third deleted. A small channel gets one added message with a first reply |
| `POST /mock/ratelimit` | The next API call answers 429 once |
| `?as=bea` | The same workspace, signed in as someone else |
| `/client/T0TIDE/C0TIDEHQ`, `?teams=both` | A second workspace, Tidewater Maps, alone or beside the first. The channel the two companies share has the same ID in both, as on Slack |
| `POST /mock/fault` | Chosen API calls and file requests fail, or say there is more without saying how to get it. The body is described in `fault_for()` in the mock |
| `POST /mock/post` | Adds a message, a file or a reply at any time in the past. It can also share a file again that is there already, and answers with the ID of the file |
| `CHAT_DATA=<folder>` (set before the start) | Serves an export of the Synthetic Company Library in place of `tests/workspace/`. `tests/library_data.py` reads it |
| `POST /mock/moment` | With `CHAT_DATA`: the workspace as it was at one moment of the export: `{"id": "second"}`. `{}` is the end |
| `GET /mock/places` | With `CHAT_DATA`: where each kind of message stands |
| `POST /mock/rename` | Gives a channel another name: `{"channel": "C0MOCK2", "name": "new-name"}` |
| `GET /mock/calls`, `GET /mock/truth?channel=` | Which API calls were made and which files were asked for, and what a conversation really holds, so a test can compare |

The page also has a pane pinned to the right edge, like Slack's thread pane, for docking tests.

Then merge the mock captures into a throwaway archive:

```bash
python3 merge.py --inbox tests/out --archive tests/archive --open
```

`tests/out/` and `tests/archive/` are not committed.

### The merge test

```bash
python3 tests/test_merge.py
```

It merges frozen captures of the test workspace (`tests/fixtures/captures/`) in three rounds into a throwaway archive:

1. Every conversation, saved in full.
2. #product-launch since the last save, after the mock's advance.
3. #product-launch saved in full again.

Separate tests cover batch files, folder names (old archives, renamed channels, a rename cut short), the two files for AI assistants (every message exactly once, the line numbers in the index, the file of recent days, long messages, what a person chose to leave out), captures with the file names used before v1.5.0, and that every version number agrees. 72 tests in all.

It then checks what `merge.py` promises: threads, edits kept as versions, the flagged deletion, the thread re-check, files and names. It also compares every conversation's `messages.json` and transcript, the files for AI assistants, the merge output and the viewer's data with `tests/expected/`. It needs only Python, not a browser.

The merge safety test checks what happens when things go wrong. It stops a merge at each file operation in turn, then merges again and checks that nothing was lost. It also kills merges outright, changes single values anywhere in a capture, and covers captures that name files they did not save, impossible dates, text that tries to forge a line or a link in a transcript, a full disk, zips that cannot be trusted, damaged settings, records of the archive that are damaged and built again from `archive/raw/`, and two merges at once. It makes archives with the merge of 1.5.2 and 1.5.3, kept in `tests/older/`, and checks that this version takes them over, also when either is stopped at any point (139 tests, about two minutes, in four processes side by side). `DAMAGE=1/12` to `12/12` runs another twelfth of the damaged captures:

```bash
python3 tests/test_merge_safety.py
```

Run it after any change to `merge.py`, `merge_ui.py` or `auto_merge.py`.

When a change to the output is intended, rewrite the expected files and review the diff before committing:

```bash
python3 tests/test_merge.py --update
```

The frozen captures were made by the real panel driving the mock in a headless Chrome. Make them again only when the workspace, the mock or the capture format changes (needs Node 18 or later and Google Chrome), then run the test with `--update`:

```bash
node tests/make_captures.mjs
```

The random merge test looks for the order of events nobody thought of. Each run makes up a small workspace from a number, saves it many times while it changes, and merges those saves in a random order. Some are merged twice, and some merges are stopped half way. The archive must then hold what the saves held, and match one merge that nothing stopped. A second test also damages the records of such an archive, and expects the next merges to put everything right. Together they take about a minute: 200 and 80 fixed runs, and a few new ones each time (`SEED=31` repeats one run, `RUNS=1000` tries more, and `TOOL_DIR=<folder>` checks another copy of the merge scripts):

```bash
python3 tests/test_merge_random.py
```

When it fails, it names the run and lists its merges in order.

### The viewer test

```bash
node tests/test_viewer.mjs
```

It merges the test workspace, uses every part of the viewer, compares what **Share** hands out with the archive in every format, then puts hostile values into one field at a time and checks that none can run code, leave its place or reach a network. It also checks the merge page, days on which the clock changes at midnight, very long messages, and saved web pages (222 checks, about a minute, in three parts side by side). Run it after any change to `viewer-template.html`, `write_viewer()` or the merge page. Needs Node 18 or later, Python and Google Chrome.

### The extension test

```bash
node tests/test_extension.mjs
PROMPT=1 node tests/test_extension.mjs
```

It starts the mock, loads `extension/` into a throwaway headless Chrome profile and checks that the toolbar button opens a connected panel, page storage moves into the extension, a capture saves into `<downloads>/chat-export/` with no dialog and keeps its since-last-save point, Import JSON restores a watch list and where each conversation left off, the watch list survives the site data being cleared, a Slack tab opened before the extension still gets its storage, an empty watch list offers the restore copy only once it exists and restores in one click, the list draws at once when that check never answers, docking leaves nothing of the page under the panel, and the panel says when the extension needs reloading. It also covers one batch file per update and a failed save of it, **Open viewer** with and without file access, and updates that catch first replies, edits and deletions on messages already saved, and a second copy of the tool loaded in the same browser, that the session token goes to Slack addresses only, and that a save counts only once the extension confirms its file, and that a capture never names an attachment that is not there (86 checks). It loads a temporary copy of `extension/`, so a real restore copy is never touched. `PROMPT=1` runs it as a browser that asks where to save and cancels the dialog, and checks that nothing is recorded (44 checks). Needs Node 18 or later and Google Chrome (`CHROME` sets another path, and `PYTHON` another Python). Run it after any change to `extension/`. It runs in four parts side by side, on port 8765 and the next three, and takes about 80 seconds. `PART=save`, `update`, `reread` or `panel` runs one part. Run one suite at a time: more than four browsers at once can leave some that never answer.

### The launcher test

```bash
python3 tests/test_launcher.py
```

It opens the merge page with the file people double-click, from a folder with an awkward name, and on Windows also without Python and without the rest of the tool. Needs only Python (3 tests on Windows, 1 elsewhere).

### The completeness test

```bash
node tests/test_completeness.mjs
```

It saves in awkward ways: two ranges with a gap between them, a save cut off by the message limit, threads Slack refuses, two workspaces that share a channel. It interrupts saves at bad moments, lets someone else sign in during an import, and imports files that are wrong. It opens a second Slack tab beside a save, and lets attachments fail. It stops saves inside a long thread, and gives downloads a name that is taken. It then compares what was saved with everything the test workspace holds (178 checks, about seven minutes, in 11 parts). `PART=limits` runs one part. The parts are `accounts`, `periods`, `limits`, `edges`, `threads`, `resume`, `archive`, `names`, `addresses`, `people` and `faults`. `EXT_DIR=<folder>` checks another copy of the extension. Run it after any change to how the panel decides what to fetch, or to what it stores.

At most four browsers run at once in every browser suite. `BROWSERS=2` sets another number, for a busy computer.

The merge side has its own test, which needs only Python (57 tests):

```bash
python3 tests/test_merge_periods.py
```

### The moments test

```bash
CHAT_DATA=<folder> node tests/test_moments.mjs
```

It saves a whole workspace, lets the chat change, updates and merges, several times over. After each step the archive must hold every message as Slack shows it then, mark exactly the deleted ones, and keep what a changed message said before (20 checks, a little over a minute). `CHAT_DATA` is an export of the Synthetic Company Library that holds several moments. That data is not in this repository, so GitHub does not run this test, and without the data it says that nothing was tested. Run it after any change to what an update reads again, or to how a merge marks a deletion.

### The isolation test

```bash
node tests/test_isolation.mjs
```

It plays Slack's own code and tries to read and change what is stored. It also tries to have files saved, to make a failed save count, and to reach the panel's buttons. Then it reloads the extension in the middle of a save, and updates from version 1.5.4 with a tab open. Nothing that was collected may be lost. These are 29 checks and take about two minutes. The parts are `reload`, `api`, `page` and `older`. Run it after any change to how the panel starts, stores or saves. `EXT_DIR=<folder>` checks another copy of the extension: `EXT_DIR=tests/fixtures/extension-1.5.4 PART=page` shows the checks failing on the last version without this wall.

In the browser tests, code that looks inside the panel must run where the panel is: `inPanel()` in `tests/browser_tools.mjs` finds that place. Code run in the page sees only the panel's outer element. A change made to `fetch` or `confirm` in the page does not reach the panel either. A check that relies on one would pass without testing anything.

### The attachment test

```bash
node tests/test_attachments.mjs
```

It saves one message with six files while a second small server plays another site, and checks that the other site gets no request at all (10 checks, about 20 seconds). `EXT_DIR=<folder>` checks another copy of the extension.

If a browser test says the fake Slack does not answer, another program may be using its port. Set `PORT` to a free one.

### The folder checks

```bash
node tests/test_folder_checks.mjs
```

One plan is to let the extension save straight into a folder the person picks ([docs/plans/simpler-install.md](docs/plans/simpler-install.md)). Seven things about how browsers treat such a folder must be known first, and most of them need a person. `tests/folder-checks/` is a small extension, apart from the real one, that takes a person through them, and [its checklist](tests/folder-checks/CHECKLIST.md) is one page. This test presses the same cards in a browser with no window (35 checks, about 20 seconds). It shows that the cards work, not that the plan does.

## Finding your way around the code

There is no build step: the files in `extension/` are what runs. The one exception is `extension/bridge.js`, which this version does not load. Version 1.5.4 does, and after an update the browser goes on running the old version until the extension is reloaded. So leave the file there.

| To change | Look in |
|---|---|
| What happens when the toolbar button is pressed, saving files, opening the viewer, a panel left over from version 1.5.4 | `extension/background.js` |
| Everything else in the panel | `extension/panel.js`, in the sections below |
| Merge rules, folder names, transcripts, files for AI assistants | `merge.py`. Copying is `put_file()`, unpacking is `copy_entry()`, checking a capture is `capture_problem()`, and deleting merged captures is `clear_inbox()` and nowhere else: `tidy()` for single files, `why_batch_stays()` first for a batch file. Every name and text that goes into a transcript passes `one_line()`, `md_safe()` or `web_links_only()`, and every line printed with text from a capture goes through `say()`, so that no capture can imitate a result. `damaged_records()` finds the damaged records of the archive, and the merge builds them again from `raw/`. What app messages and link previews say comes from `shown_parts()` |
| The viewer | `viewer-template.html`, filled in by `merge.py`. **Share** works out one selection, and every format is written from it. The code that writes Markdown exists twice, in `md_body()` in `merge.py` and in `mdBody()` in the viewer: change both. The viewer test compares them |

`extension/panel.js` is one file, split by comment headings. Search for the heading. In order:

| Heading | What it holds |
|---|---|
| Small helpers | Dates, names and escaping |
| Storage | `Ext`, every call to the extension: its storage and its service worker. Page storage on the mock |
| Slack session (memory only) | Finding the session, and `isSlackAddress`, which decides where the token and file requests may go |
| Requests to Slack today, API caller | Daily limits, pacing and retries. Calls to Slack's API go through `api()`, apart from the sign-in check when the panel connects |
| Names cache | People and conversation names |
| Capture engine | Helpers for one save: which people appear in it and which files it lists |
| Which periods of a conversation were saved | The lists of saved, asked and left out periods. The rest of the engine follows under the same heading: `runCapture()` collects, and `buildCapture()` writes the file format in [SPEC.md](docs/SPEC.md) |
| Zip of attachments, Cross-tab lock | One zip for each save; one running save across tabs |
| UI | Styles, the frame, docking and `connect()` |
| Data from before v1.5.4 | **Whose are these?**, for data that does not say which workspace it belongs to |
| Save tab, Watch list tab, Conversations tab, History, Settings | One `render...()` function for each tab. `execute()`, under Save tab, runs one save |
| Watch list | Adding a conversation to the list |
| Does the archive agree? | Compares what the panel saved with what the last merge received |
| Watch-list updates | `runWatch()` runs an update and puts it into one file |
| Open a conversation in Slack | Changing the conversation in the same tab, or opening a new one |
| Forget all local data | What is cleared, and what stays |
| Losing the extension | What an open panel does when the extension is reloaded or updated |
| Render loop | Redrawing a tab without losing the place of the keyboard |
| The first question | What is asked before the panel reads or stores anything |
| Start | What happens when the panel opens |

A change to the screens should stay below the UI heading. The sections above it do the collecting and hold the safety rules.

## Releasing a version

1. Bump the version in `extension/panel.js` (second line and `TOOL_VERSION`), `extension/manifest.json`, `merge.py` (second line and `TOOL_VERSION`), the Status line in [README.md](README.md) and the first sentence of [docs/SPEC.md](docs/SPEC.md) together. The merge test fails if they differ.
2. Add a [CHANGELOG.md](CHANGELOG.md) entry saying what changed and what was tested on the mock only.
3. Update [docs/RISKS.md](docs/RISKS.md) if anything it says has changed, then [docs/USAGE.md](docs/USAGE.md), [docs/user-guide.html](docs/user-guide.html) and the Status table in [README.md](README.md).
4. Update [docs/SPEC.md](docs/SPEC.md) if behaviour or a file format changed. `format_version` changes only when a field changes meaning or is removed.
5. Run `python3 tests/test_merge.py`, `python3 tests/test_merge_safety.py`, `python3 tests/test_merge_periods.py`, `python3 tests/test_merge_random.py`, `python3 tests/test_launcher.py`, `node tests/test_viewer.mjs`, `node tests/test_attachments.mjs`, `node tests/test_isolation.mjs`, `node tests/test_completeness.mjs`, `node tests/test_folder_checks.mjs`, `node tests/test_extension.mjs` and `PROMPT=1 node tests/test_extension.mjs`.
6. Look through every new commit for anything private: names, an employer, real workspace IDs, folder paths of your own computer, tokens. Read the commit messages and the files in `tests/fixtures/` and `tests/expected/` too. The repository is public, and a push cannot be taken back.
7. Open a pull request into `main`, and merge it once the tests pass on Linux, Windows and macOS. GitHub does not refuse a merge while they fail, so look.
8. Tag the merge commit on `main` and push only that tag, with the new version in place of `v1.9.0`:

   ```bash
   git tag -a v1.9.0 -m "v1.9.0"
   git push origin v1.9.0
   ```

9. Make the GitHub release from that tag. Its notes start with what has and has not been tried on a real workspace. Then they say what is new, how to update, and link to the risks. Attach nothing: people download **Source code (zip)**. Leave out `--prerelease` only when the version has been used on a real workspace:

   ```bash
   gh release create v1.9.0 --verify-tag --prerelease --title "v1.9.0 - what it is about" --notes-file notes.md
   ```

Keep `notes.md` out of the repository.

## Where the name lives

The name people see and the names in the code are kept apart, so the first can change without touching the second.

- **Shown to people:** two forms. The full name, "Message Export & Archive for Slack", is in the manifest (so on the extension's card and in the pin menu), the page titles of the README and user guide, and any step that tells someone to find the extension in the browser. The short name, "Message Archive", is everywhere else: the panel, the merge page, notifications, the viewer and running text. `grep -rnE "Message (Export (&|&amp;) )?Archive" .` finds both. In HTML write the full name with `&amp;`.
- **In the code and on disk:** `chat-export` (downloads subfolder, file formats, page element IDs, the background job's label), `chatexport` (file name prefixes) and `chatExport` (the name of the panel's own global). They name the job, not the product, so leave them alone when the name changes.
- **Older names:** before v1.5.0 files were called `slackbackup_*` with formats starting `slack-backup-`. `PREFIXES` and `CAPTURE_FORMATS` in `merge.py` keep them readable. The frozen test captures still carry the old names on purpose. If the names on disk ever change again, add to those two lists rather than replacing them.

## Principles

- The session token is never stored or written anywhere.
- Nothing is sent anywhere except Slack. `tests/test_attachments.mjs` checks this for files.
- The method and its risks are stated plainly, before setup, wherever someone might install the tool. [docs/RISKS.md](docs/RISKS.md) holds the detail. Update it when what the tool sends, stores or asks for changes.
- Pacing and limits stay on by default, and nothing is designed to disguise automated access.
- No dependencies and no build step.
