# Message Archive - spec

What the tool does (v1.8.0), the file formats it writes, and the rules it keeps. How to use it is in [USAGE.md](USAGE.md); the screens are described in [UI.md](UI.md).

## Goal

Keep personal, local records of chosen Slack conversations (channels, DMs, group DMs, single threads), with thread replies, names, optional attachments and a visible history, using only the browser (an unpacked extension) and files on your own computer.

## Non-goals

- Canvases, lists, huddle notes.
- Search-based capture. Saving chosen search results is being considered: [approach](plans/search-and-saved.md).
- Scheduled or background runs. Every run starts with a click.
- Pulling the workspace's member directory or every channel. Only what a capture touches, plus the list of conversations you are in when you use Find.
- Making automated access look human. Pacing exists to stay well inside Slack's limits, not to disguise anything.

## Pieces

| File | What it is | Runs where |
|---|---|---|
| `extension/` | Capture tool with a panel, floating or docked on the right (`panel.js`), and a service worker (`background.js`) | Unpacked Manifest V3 extension in Chrome, Edge or another Chromium browser; the toolbar button runs the panel in a signed-in `app.slack.com` tab. It runs in the extension's own world (ISOLATED), apart from the page's scripts. The press is also what gives the extension access to that tab (`activeTab`); it has none before |
| `merge.py` | Merges captures into one archive, removes duplicates, files attachments, builds names and history, writes `restore-watchlist.json`, the viewer and, with `--markdown`, transcripts and files for AI assistants | Terminal, Python 3 standard library only |
| `viewer-template.html` | The viewer page; `merge.py` fills it with data | Any browser, offline |
| `merge_ui.py` | A local page that runs `merge.py`: lists waiting captures, merges, opens the viewer | Terminal or a double-click, Python 3 standard library only; served on 127.0.0.1 |
| `auto_merge.py` | Merges by itself when captures land in the save folder | A macOS LaunchAgent; elsewhere, run or schedule it yourself |
| `archive/` | The merged archive, `restore-watchlist.json`, `viewer.html` and, with `--markdown`, `all-conversations.md` and `recent-conversations.md`; `ai-files-choice.json` once you chose what goes into those two | Created by `merge.py` |
| `tests/mock_slack_server.py` | A mock Slack page and API for testing without a real workspace | Terminal, Python 3 |
| `tests/test_merge.py` | Merge test against frozen captures of the test workspace | Terminal, Python 3 |
| `tests/test_merge_random.py` | Merges made-up captures in a random order, some merges stopped half way, and compares the archive with what the captures held | Terminal, Python 3 |
| `tests/make_captures.mjs` | Makes the frozen captures again by driving the real panel against the mock | Terminal, Node 18+, Python 3 and Chrome |
| `tests/test_isolation.mjs` | Checks that the page's code cannot reach the panel or what it stores. Also what happens when the extension is reloaded or updated during a save | Terminal, Node 18+, Python 3 and Chrome |
| `tests/test_extension.mjs` | Loads the extension into a throwaway headless Chrome against the mock and checks storage, saving, restore and early tabs | Terminal, Node 18+, Python 3 and Chrome |

Captures leave the browser only as normal downloads, through `chrome.downloads` into `chat-export/` under the browser's downloads folder (`saveAs: false`; a browser set to ask where to save each file still asks). The service worker downloads only a `blob:` address of `app.slack.com`, which is what the panel makes, and refuses every other address. It says how a download ended only for such an address. A save counts only once the extension confirms that its file is complete. When a download does not finish (a cancelled Save dialog, a disk error), or the extension answers with an error or not at all, the save stops and records nothing, so the since-last-save point never moves past messages that were not saved. No other kind of download is started in its place. What was collected is kept, to resume or save again. If the browser stops the extension's background worker during a download, the panel asks again how it ended. A file that was not confirmed may exist all the same, so what is saved later gets a new capture ID when it can hold more, because the merge reads each ID once. `merge.py` picks them up from there. Run without the extension (the mock test page, or a DevTools Snippet during development), the panel falls back to an `<a download>` link (held for an hour so a slow Save dialog still completes) and page storage.

## Capture tool (extension)

### The first question

- Before the panel reads Slack's sign-in, calls Slack or stores anything, it says what it does and asks. The answer is kept as `agreed` (`text`, the number of the words agreed to, and `at`), for all workspaces in this browser. When the number in `panel.js` is raised, everybody is asked again. **Export everything** leaves the answer out.

### Session

- Reads the signed-in session the Slack page already holds (`localStorage.localConfig_v2`, team chosen from the `/client/<id>/` path; when the path does not say, the one in use, then the last active team, then the only team; a path that names a workspace this browser is not signed in to is refused, except on Enterprise Grid). The same lookup [slackdump](https://github.com/rusq/slackdump) documents for its manual login.
- Calls Slack's web API methods (`auth.test`, `conversations.info`, `conversations.members` for group messages, `conversations.history`, `conversations.replies`, `users.info`, and `users.conversations` for Find) with that session, from the Slack tab.
- **The token is never written anywhere**: not to browser storage, not into a capture file, not into the history. Error text is scrubbed of it. The panel holds it until it is unloaded, the tab is reloaded or closed, or **Forget all local data** is pressed.
- API address, tried in this order until `auth.test` answers: the Settings override if set; the addresses the Slack page itself has already called (from the browser's request timings, most used first); the workspace URL; `https://<domain>.slack.com/api/`; `app.slack.com/api/`; `https://slack.com/api/`. Anything that is not `https` on `slack.com` or a subdomain of it, or the page's own origin, is left out, and the address is checked again before every call. If every address fails before answering, one call to `api.test` without cookies tells a blocked connection from a refused cookie request.
- **Opening the panel**: the toolbar button puts the panel into the Slack tab. Clicking it again brings the panel back; a different version replaces the loaded one, unless a capture is running there. Settings > **Unload panel** removes it completely; stored data stays.
- **The panel and the page**: the panel runs in the extension's isolated world. It shares the page's elements, address, `localStorage` and IndexedDB, and no variables or functions. It calls `chrome.storage.local` and `chrome.runtime` itself, and takes no messages from the page. Its shadow root is closed inside the extension, and open when the panel runs on the mock page without it.
- **Requests from the panel** have the page's origin and carry its cookies, like the page's own. A test with the mock at two addresses checks this. The two are on one site, as `app.slack.com` and other `slack.com` addresses are. 🧪 Real Slack still has to be checked by hand.
- **The extension is reloaded, updated or removed while a panel is open**: the panel notices within a second. It stops what is running, shows what it holds, and offers that as one ordinary download, a batch file. Nothing is recorded for it, because the browser does not tell the panel how the download ended. An unfinished save in it has the status `cancelled` and a new capture ID, so the stored copy can still be resumed and merged. The next press of the button opens a new panel beside it, or in its place when it holds nothing. Only the person closes a panel that holds something.
- **A panel of version 1.5.4 or before** ran among the page's own scripts. When one is still open after the update, `background.js` asks it whether it is running. If so it stays, no new panel opens, and a message says to finish it or reload the tab. If an unfinished save is stored, the person is asked before the old panel is replaced.

### What can be captured

| Target | How it is chosen | What is fetched |
|---|---|---|
| Conversation (channel, DM, group DM) | The conversation open in the tab (its ID is read from the address, including addresses with a view segment such as `/client/<team>/dms/<id>`), one picked with **Find a conversation**, a pasted link to a whole conversation, or a watch-list item | Top-level messages in the range, then each thread's replies |
| One thread | The thread open in the side pane, or a pasted link to a message or a thread | The parent and all replies |

**Pasted links.** A link must be to a Slack address (`https` on `slack.com` or a subdomain, or the Slack page's own). It can name a message (`/archives/<id>/p<time>`), a thread (`/client/<team>/<id>/thread/<id>-<ts>`) or a whole conversation (`/archives/<id>`, `/client/<team>/<id>`). While the link box holds anything else, half a link to a thread included, nothing else is chosen in its place: the panel says so and the save button is off.

Ranges: **since last save** (default once a conversation has been saved), **from / to dates** (local time, inclusive of both days), or **everything**.

### Run phases

1. **Look up** the conversation (`conversations.info`) and who you are (`auth.test`, once per panel session).
2. **Scan** top-level history page by page (200 per page) within the range. A since-last-save scan starts the re-check window (default 14 days) before the last save, so first replies, edits and deletions on messages already saved are seen; it never starts before the saved period that holds the last save, because files on messages read again are skipped and would be missed; those messages count as read again, not as new, and their files are not fetched again. If the message limit is reached inside that window, the run is complete and `range.oldest` is moved to where it stopped. If Slack says there is more but gives no cursor, or one it gave before, the run is partial.
3. **Estimate**: messages found, threads to fetch, threads to re-check, files to download and their size, API calls and minutes. Shows a per-day histogram of the scanned messages. A save from the Save tab always asks to continue, except a save of one thread, which has no estimate. An update asks when a conversation would take longer than the confirm threshold (default 2 minutes) or needs more calls than are left.
4. **Threads**: fetch replies for every new top-level message with replies, for messages read again whose thread was never saved or whose `latest_reply` is newer than the saved one, plus **re-checks** of known threads from earlier captures whose last saved reply is inside the re-check window before the last save, or later. A date range has no re-checks. Threads on the missing list (below) are fetched when they failed fewer than three times, are partly saved, or were asked for.
5. **Names**: look up people who appear (authors, mentions, reaction users, DM members) and are not already cached or are cached more than 30 days ago.
6. **Attachments**: per the chosen option (below). Then those that an earlier save could not download (below), unless this is a date range.
7. **Save** the capture file as a download and record the run in the history.

### Pacing

- Every API call waits a base delay with random variation: default 1,300 ms, ±40%, so 0.8 to 1.8 seconds between calls.
- When Slack answers `429` or `ratelimited`, wait the `Retry-After` time plus up to 20%, count it as a rate-limit wait, and retry.
- Network errors retry with back-off (2, 4, 8, 16 s), 5 tries in all, then the run stops as partial.

### Which periods were saved

For each conversation the panel keeps three lists of periods, in Slack's times: **saved** (every top-level message in it was saved), **asked** (somebody asked for it) and **left out** (somebody chose not to have it). A **gap** is any part between the earliest moment asked for and the end of the newest saved period that is not saved.

| Save | Period it proves |
|---|---|
| Complete, everything | From the start to the newest message found |
| Complete, dates | The chosen dates. If they end today or later, up to the newest message found |
| Complete, since last save | From the last save to the newest message found. Not the days read again before it |
| Partial because of the message limit, or because Slack did not say where the rest is | From the oldest message reached to the newest found. For chosen dates in the past, to the end of the dates: Slack sends the newest messages first, so nothing lies between |
| Any other partial, such as one that the limit on calls stopped | Nothing, but what it was asked for is still recorded as asked |
| A cancelled or failed save, one thread | Nothing |

- The end is the newest message found, never the computer's clock. A save that finds nothing up to today proves nothing.
- The next update starts at the end of the newest saved period. Each gap is saved on its own, with its own capture file, because one capture over two periods would mark everything between them as possibly deleted.
- A gap inside a range somebody asked for is saved by the next update without a question. For a gap between two ranges the update asks once, before it starts. When a gap holds some of both, the question is only about the part nobody asked for, and so is the answer. A part left out counts as asked for again once a later save covers it.
- `capture.saved` holds the period, and `merge.py` works out the same periods for captures made before v1.5.4.
- Starting points from before v1.5.4 are turned into periods from the run history. When that does not reach the first save, the panel says it cannot tell, and learns the periods from the next merge. The same goes for a save that a limit stopped. It does not say how far it got, so all it was asked for counts as asked.
- When the last merge is newer than the last save and lacks a period, the panel names it and offers to go by the archive. That can only make it read more. The time that counts is when the save's file was written, not when its messages were collected.
- A watched conversation that is not in the archive at all is named too, but only when the archive names this person somewhere. An archive that holds only other people's captures says nothing about their saves.
- When the panel is unsure and the archive proves less than the starting point, the next update starts where the proven part ends.
- **An archive of several people** has one item for each of them. Only an item that names this person and nobody else gives starting points. An item with an empty `accounts`, or with several, only puts the conversation on the watch list. Slack shows people different messages, so with someone else's starting point the ones before it would be skipped for good. The comparison above is different: a period in such an item is not reported as missing.
- A file from before v1.5.4 has no `accounts` at all. Its starting point is used, and the panel says it is unsure.
- Every import refuses a time more than an hour in the future. With it, each update would start after messages still to come. The conversation then counts as not saved, or keeps what this browser knows.

**Threads without their replies** are kept in a list for each conversation, as `failed: <reason>`, `left out` or `partly saved`. A thread leaves the list when it was read to its end. One that was cancelled or stopped half way is `partly saved`, in the capture file too. That file has the replies that were read, and Resume or the next updates get the rest. An import adds a thread to the list even when some of its replies are known here.

**Attachments that failed** are kept in a list for each conversation (`files-missing:<conversation>`) and tried again in the same way: by the next saves of the whole conversation that are not a date range, until they have been asked for three times in all, the first save included, or when **Get them** asks. The save's own option holds: one that saves details only, or images only, leaves the others alone and counts no try. **Get them** asks for all of them. The size limits and the daily limit hold as for any attachment. The list has the file ID, the time of its message, the reason, the number of tries, and what a capture lists of a file (name, type, size, who shared it, link) with its download address in Slack. That address holds no token. A file leaves the list when any save downloads it, or when a save reads its message again and Slack says that the file was deleted or is hidden by the plan's limit. The result of that save says so once. One that a limit kept from its turn is listed with no try counted. One that was not asked for, is over a size limit, is only linked to, or is no longer in Slack is not listed, and neither is one whose save was cancelled before its turn. After the last try an update leaves the file alone, also in a thread it reads again, until somebody shares it again in a later message. The panel promises another try only when one will come.

The capture of such a save lists the file with the `message_ts` of its message, which is usually not in that capture. It is in the archive already, and `merge.py` links the file from every message there that has it.

**Written together.** The history, the periods, the fingerprint, the known threads, the missing threads and attachments, and the watch list of one save go to storage in one write. So does everything one import brings. An interruption leaves all of it or none.

### Volume limits (defaults, all editable in Settings)

| Limit | Default | When hit |
|---|---|---|
| Messages per run | 10,000 | Run stops as partial; the next updates save the rest |
| Threads per run | 400 | Run stops as partial |
| API calls per run | 800 | Run stops as partial |
| Requests to Slack per day: API calls, attachments and sign-in checks, in all tabs | 2,000 | Run stops as partial; resume tomorrow. Checking who is signed in still works |
| Size per attachment | 25 MB (at most 1,000 MB) | File skipped and listed |
| Attachment total per run | 250 MB (at most 1,000 MB) | Remaining files skipped and listed |

The two sizes are cut to 1,000 MB wherever they come from: the Settings tab, settings that an earlier version stored, or an imported file. A zip is put together in memory. One that the zip format cannot hold (4 GB, or 65,535 entries) is not written, and nothing is recorded as saved.

**Get the rest.** When a save from the Save tab stops at the message limit, its result has a button. It saves what is still missing between what this save asked for and the oldest message it got, with the same attachment and thread choices, and shows the estimate first. There is no button when earlier saves already cover that part, and it is there again if the next save stops at the limit too. A watch-list update has none: the next updates save the gap.

A partial run still saves what it has, marked `partial` with the reason. It also keeps its checkpoint so it can be resumed, except after the message limit, or when Slack did not say where the rest is: then the next updates save the rest.

### Cancel and resume

- **Cancel** stops after the current call. The panel then offers: save what was collected, keep it to resume later, or discard.
- A **checkpoint** is written to browser storage after every history page, every page of replies and every thread. If the tab reloads or the run stops, the panel shows the unfinished run on next start with Resume, Save what was collected, Discard. This includes a run that had got as far as saving. A scan that has read its last page is not started again: messages that came since wait for the next update. Reading them with the message limit could leave a hole that counts as saved.
- **A save that stopped inside a long thread** goes on with the next page of that thread, and so also gets the replies that came meanwhile. In a save of a whole conversation, when Slack answers `invalid_cursor`, because it no longer knows that place, the thread is read again from its start. Any other error from Slack there makes it a failed thread, without the replies read so far. A save of one thread does not start again by itself: any error from Slack ends it as failed, and what was read is kept. Resume then asks for the same page again. If that keeps failing, use **Save what was collected**, or **Discard** and save the thread again.
- **An attachment counts as downloaded only if it is there:** the tab still holds it, or its zip or file finished saving. One that was lost, for example when the tab reloaded, is downloaded again by Resume. In any other save it is listed as `failed: <reason>`, as is one whose turn had not come, and the panel says how many. Resume also asks again for one that failed before the run was stopped. A resumed capture can name more than one zip.
- After a partial save, the resumed run gets a new capture ID (`resumed_from` names the partial one) and saves its own file containing everything collected; `merge.py` removes the overlap. A run that is resumed in another tab, after a reload or after **Import everything** gets a new ID too: there may be a file with the old one already. Attachments saved before keep the old ID in their file name, so `merge.py` goes by the conversation in that name, not by the ID.

### Multiple tabs

- Each person has one unfinished save, so one tab at a time works for them. While it does, no other tab starts, resumes, updates, discards or saves for that person. It says why, such as "Another Slack tab is saving #general now. Wait until it is done.", and does not offer the running save as unfinished. **Import everything** and **Forget all local data** do not start while any tab is saving, and say so.
- The working tab holds a Web Lock of the page's origin, `chatexport:saving:<workspace>/<person>`. The browser frees it when the tab is closed, reloaded, discarded or crashes, and other tabs then offer the unfinished save within about a second. The lock needs no timer, so a tab in the background keeps it however much the browser slows it down.
- A heartbeat in the page's `localStorage` (`chatexport:lock`: a random ID for the tab, the time, and whether the tab holds such a lock) stands in where the lock is missing, and for a tab that still runs version 1.7.0 or before. Such a tab counts as gone 75 seconds after its last heartbeat, because a tab in the background can be down to one a minute.
- The stored unfinished save names the tab that worked on it last (`tab`, the same random ID), and every write puts a new random `mark` on it. Before a tab resumes, saves or discards what it offers, it looks at what is stored. With another mark, it asks nothing and shows that instead. With nothing stored any more, it says that another tab has finished or discarded it. One without `mark`, from version 1.7.0 or before, goes by its capture ID and resumes as it always did.
- While another tab works, a tab keeps what it offers and does not show it. It can have more than what is stored, when the storage refused its last writes. A finished save removes only its own copy.
- A tab that cancelled, or stopped at a limit, is no longer working. Any tab may then go on with what is stored.
- A tab signed in as somebody else has its own unfinished save. A new save by hand asks once before it runs beside another one, because both share the limits. A watch-list update does not ask.
- Code in the page can reach the lock and the heartbeat. It can make the panel wait. When it takes the lock away, the panel asks for it again.
- The daily call count is shared across tabs.

### Find a conversation

- Lists the conversations you are a member of, without archived ones (`users.conversations`, 999 per page, all types), kept for the page load; **Reload** refreshes it.
- Matches channel names, and for group DMs the member names parsed from the conversation's name (no extra calls). DMs show the other person, looked up for at most 8 shown results at a time. Typing a name finds a DM only once the panel knows that person's name.
- Asks Slack for each person once until the list is read again. The results are drawn again after every look-up, so asking again for somebody Slack cannot name would never end. Such a DM keeps its ID.
- Stops when Slack gives the same place to carry on from twice, keeps what it has, and says that the list may be incomplete. A **Reload** that failed is tried again when Find is opened again.
- Covers group DMs and DMs opened from Slack's DMs list, whose address holds no conversation ID.

### Watch list

- Add the current conversation; set its attachment option per item. Each item keeps its starting point (`lastLatestTs`, the end of the newest saved period) and its saved periods, stored per conversation in the browser, so removing and re-adding an item keeps them. A card names gaps, threads without replies and attachments that were not downloaded, with **Get them**.
- Shown as one collapsible card per item (see [UI.md](UI.md)), with per-item **Save new messages**, **Open in Slack**, **New tab** and **Remove** (with Undo).
- **Update all since last save** runs each item in turn, with the same limits, stopping cleanly when one is hit or a run ends partial, cancelled or failed. Items never saved in this browser ask first and save their whole history. The panel explains, from local data only, the starting points, the days read again, which threads are re-checked, the least number of calls and time next to the calls left today, and that starting points belong to the browser profile.
- A watch-list update is saved as one file (v1.3.0, setting `batchZip`, on by default): `chatexport-batch_<date-time>_<code8>.zip`, stored uncompressed, holding every capture file and attachments zip under the names they would have had on their own, plus `batch.json` (format `chat-export-batch`: the captures, their status and files). History, known threads and since-last-save points for all of them are written only after that download finishes. A failed save keeps the collected files in memory to save again or discard. After every save it looks at what it holds: past 500 MB it writes that and carries on in another file, so a large update is more than one batch file. If that file cannot be saved, the update stops, and a conversation with more to fetch stays marked as partial. One row per conversation shows its state and progress.
- Every since-last-save run fetches its starting message again (the API's `oldest` bound is inclusive), and the days before it. So an update often finds just what the last save had. **When nothing is new, a watch-list update saves no file for that conversation** (below). A save from the Save tab always writes its file.
- Export and import the watch list as JSON. Each item says whose it is, and carries its known and missing threads. The attachments that failed are left out, because their entries hold addresses; **Export everything** has them. Importing leaves out conversations that belong only to another workspace or person, and says how many. It is refused while a save or an update runs in this tab.

### Updates that find nothing new

- Every complete save leaves a **fingerprint** with the starting point, in the same write: a SHA-256 hash over what the next update would read if nothing changed in Slack, and the time of the save. An update that reads just that, when the archive has that save, is left out: no capture file, and no place in the batch file. When every conversation is left out there is no file at all, and the panel says so.
- The hash covers the messages from where the next update starts to read, and the replies of every thread it reads again, all as Slack sent them: text, edits, reactions, files, reply counts, and which messages are there at all. It also covers the conversation's own details, the names of the people, whose save it is, the choices and limits that decide what is read, and the version of the tool. It leaves out what belongs to the run: its ID, times, counters, errors and pace. Slack can send along how far you have read, and then reading a conversation in Slack costs one more file. Fields, reactions, who gave them and who replied can come from Slack in another order, so they are sorted first. Messages and replies are in the order of their times in every capture.
- A file is written whenever there is a doubt: the save is not complete; it fills a gap; a thread or an attachment was missing before or is missing now; an attachment was downloaded (one on the newest message is, every time); the archive is not known to have the last save (next point), or the panel asks about something that it lacks (**Not in your archive**); or there is no fingerprint.
- **The archive must have the last save.** After every merge, `merge.py` puts its restore file into the extension folder. For each person it has the time of their newest capture of a conversation. The panel reads that file again each time. An update is left out only when it names the very save that left the fingerprint, and nothing newer from anybody. So every update writes its file until the last save is merged, and without a restore file every update always does, as before 1.8.0. This covers a file that went missing before the merge, also one with only an edit or a late reply, which the saved periods do not show. It covers a file that never came on record. And it covers a save by somebody else that was still running when a message was edited or deleted: merged later, it brings back the old text or takes the mark away, and the next update puts that right.
- The fingerprint belongs to the last save of that conversation in this browser, whatever kind that was. A save that did not read up to the present, or not all that the next update reads, such as one of chosen dates, of one thread or of a gap, takes the fingerprint away. An update whose file is saved late, after another run of the same conversation, leaves none either. So do **Save them again with the next update** and **Import everything**: files can have been saved since the export. Records from earlier versions have none. A save with a message or a reply that is newer than its own start leaves none either. That happens when the clock of the computer is behind, and the merge marks what is gone only up to that start. In all these cases the next update writes its file.
- **Every run takes the fingerprint away when it begins**, and an update that finds nothing new puts it back. A run can leave a file that never comes on record: the tab closes before the records are stored, the extension does not confirm the download, or a panel that lost its extension saves an ordinary download. What such a file holds can be in the archive and be deleted in Slack later. So after a run that did not finish, the next update writes its file.
- An update that is left out moves nothing on record: not the starting point, the periods, the known threads, the watch list or the history. Only `checkedAt` is stored, and the card says when that was. The next update starts from the same place and reads the same days, so a change that comes later is in its file.
- `merge.py` needs nothing from a file that was not written. The last save read all that it would have held, from the same or an earlier time on, so it proves the same period and marks the same deleted messages. When another browser or person has saved the conversation since, the first update after that merge writes its file.

### Conversations tab

- Lists every conversation with a run in History (any status; single-thread runs count under their conversation) plus every watch-list item, newest run first, with filters by name or ID and by type (channels, DMs, group DMs, not watched).
- **Open in Slack** in the same tab changes the address with `history.pushState` and dispatches a `popstate` event, so the page is not reloaded and the panel stays. If the page title does not change within 3 seconds, the address is put back and a new tab is offered. A full navigation is never used, because a reload removes the panel.

### Panel placement and input

- **Floating** (draggable), **docked on the right with Slack made narrower**, or **docked on top of Slack**. Making Slack narrower adds a style to the page: `body { transform: translateZ(0); width: calc(100vw - <panel width>px); height: 100vh; overflow: hidden }`. The transform makes the body the containing block for Slack's fixed-position layout, so it fits beside the panel. The panel itself is attached to `<html>`, outside the body. Minimising, hiding, floating, unloading or replacing the panel removes the style. 🧪 Seen working once on real Slack; the thread pane and minimising are tested on the mock only.
- The panel lives in a shadow root. While a panel text box has focus, the panel's host element is marked editable (its own content stays read-only), key and paste events stop at the panel, and a window-level capture listener keeps them from Slack's listeners, so Slack does not move typing or pastes into its message box.

### Attachments

| Option | Behaviour |
|---|---|
| Details only (default) | Name, type, size, who shared it, Slack link. No download. |
| Images | Download images within the size caps |
| All | Download every file within the size caps |

By default downloaded files go into one zip per capture, `chatexport-files_<slug>_<conversationid>_<capture8>.zip` (the same slug as the capture file name: both come from the name Slack gives at the start of the save, so after a rename they carry the current one; a zip name already given out stays), saved just before the capture file, each entry named `<fileid>_<name>` and stored uncompressed. The zip starts with two more entries: `README.txt`, a plain-text summary (conversation or thread, workspace, range, captured by and when, capture file name, and a Posted / By / File table), and `manifest.json` (`format` `chat-export-files`, `format_version` 1) with `capture_file`, `capture_id`, `tool_version`, `status`, `workspace`, `captured_by`, `conversation` (id, label, type, name, members, topic, purpose), `target`, `range`, `options`, `counts`, `files[]` (entry, file_id, name, mimetype, size, posted_by, posted_by_name, message_ts, posted_at, permalink), `not_in_zip[]` (adds status, and `downloaded_as` when another file has it) and `people` (user ID to name). Only what is really in this zip is in `files[]`: when a resumed save writes a second zip, the files of the first are in its `not_in_zip[]`. The capture file stays the source of truth; the manifest only describes the zip. When a name is taken already, the browser writes under another one, as in `… (1).zip`. The extension answers with the name the file got, and the capture file, the history and the list of exports record that one; `manifest.json` is written before and can give the name that was asked for. `merge.py` takes a numbered zip only when it holds every file the capture names for it, in the size the capture gives. The zip is built in memory, so a tab reload before saving loses it and a resumed run fetches those files again. With the zip setting off, each file is a separate download named `chatexport-file_<capture8>_<fileid>_<name>`, except in a watch-list update that is saved as one file. Chrome asks once to allow multiple downloads. 🧪 Whether a file can be fetched from the Slack tab depends on Slack's file server; a failure is recorded per file (`failed: <reason>`), does not stop the run, and is tried again (**Attachments that failed**, above).

### History and names in the panel

- **History** tab: one card per run with status, conversation, range, counts (also of attachments that were not downloaded, and of those not tried again) and duration, and the files it saved (capture, attachments zip or files) with buttons to copy their paths, a Terminal command to show the capture in Finder (macOS only), and the merge command (using the Tool folder setting); a list of the user's watch-list, history and **Export everything** exports; a 14-day chart of API calls per day against the daily cap. A web page cannot open local files, so the panel copies paths; the viewer links the files after merging.
- **Open viewer** (title bar, v1.4.0): the panel sends `viewer` to the service worker; `background.js` reads the address `merge.py` wrote as `viewer` in `extension/restore-watchlist.json`, accepts only a `file:` address ending in `/viewer.html`, and opens it in a new tab. The panel gets back only `ok` or a reason, never the address (it is also removed from the restore answer). Opening it needs the browser's **Allow access to file URLs** for the extension; without it the panel offers to open that setting.
- A **names cache** (people and conversations, with the date each was looked up) turns IDs into names in the panel. The first time a conversation is shown, the panel looks up its name (one `conversations.info` call, plus `users.info` for a DM partner).
- People records keep name, real name, display name, deactivated and bot flags only. Email and other profile fields are not stored.
- Both, with settings, watch list, since-last-save points and any unfinished run, live in the extension's own storage (`chrome.storage.local`, keys prefixed `kv:`). The panel uses it directly, and the page's code cannot reach it. Another copy of the tool in the same browser has its own. Everything but the records that **What is stored** (below) lists as shared belongs to one person in one workspace: the key starts with `o:<workspace>/<person>:`, both from Slack's own answer (`auth.test`). Nothing is stored before that answer. Data from before v1.5.4 has no owner: the panel asks which conversations are this person's and copies those; the rest are offered in the next workspace. An unfinished save from such a version is part of the question. What another tab took over meanwhile is left out. An operation keeps to the person it began with, also when someone else signs in while it waits. After every save the panel looks again whose tab it is. **Export everything** and **Import everything** in Settings cover all owners. The export reads everything again until two readings agree, so it holds one moment. The storage survives reloads, restarts and the browser clearing site data; removing the extension or **Forget all local data** clears it. If the panel was run on the page without the extension (for development), its page store (IndexedDB `chat-export`) is copied across on first use; data from before v1.1.0 is not. The permanent record is in the capture files, and `archive/restore-watchlist.json` (written by every merge: each conversation's label, attachment choice, the end of its unbroken saved part `lastLatestTs`, its saved periods and the newest reply per thread) rebuilds the watch list and starting points through **Import JSON**, which only moves a starting point forward. `merge.py` also writes a copy to `extension/restore-watchlist.json` (not for archives under `tests/` or the temp folder), because the extension cannot read `archive/`; the service worker reads it from disk on each request, and an empty watch list shows **Restore from your last merge**, which runs the same import.

### What is stored

Each record below is a key in the extension's storage (after its `kv:` prefix). These are shared by all workspaces and people:

| Record | Holds |
|---|---|
| `settings` | The Settings tab |
| `agreed` | The answer to the first question |
| `calls:<date>` | Requests to Slack that day |
| `exports` | The files that the exports on the History tab list |
| `owners` | Who was last signed in to each workspace |
| `assigned` | Which data from before v1.5.4 was claimed, and by whom |

These belong to one person in one workspace, so their keys start with `o:<workspace>/<person>:`:

| Record | Holds |
|---|---|
| `watch` | The watch list |
| `history` | The runs on the History tab |
| `checkpoint` | The unfinished save, with `tab`, the tab that worked on it last, and `mark`, a new random ID with every write. `half` is the thread it is part way through: its time and the place where the next page starts |
| `conv:<conversation>` | Its periods and starting point, the `fingerprint` of what the next update reads if nothing changes (`hash`, and `at`, the time of the save), and `checkedAt`, when an update last found nothing new |
| `threads:<conversation>` | Known threads and the newest reply saved of each |
| `missing:<conversation>` | Threads without their replies |
| `files-missing:<conversation>` | Attachments that failed |
| `user:<user>` | A person's names and flags |
| `conv-name:<conversation>` | A conversation's name and type |

In the page itself there are only the signs that a tab is at work: the Web Lock and `chatexport:lock` (**Multiple tabs**).

**Forget all local data** (Settings) clears the records above, for every workspace and person, and the copy that a version from before the extension may have left in the page's IndexedDB `chat-export`. It drops the Slack sign-in and everything else the tab holds, and asks the first question again. Today's count of requests stays, and so do saved files. It refuses, and says why, while a save or an update runs in this tab or another, and while this tab holds an update that is collected but not saved. Such an update in another tab does not stop it: the question before forgetting warns that the tab can write some of it back. Other open tabs forget what they hold and ask again, except one that is busy or holds an unsaved update. In a tab that has forgotten, nothing that began before writes records or calls Slack. An export whose file was still being saved is an exception: its name is added to `exports` when it is done.

## Capture file format (`format_version` 1)

File name: `chatexport_<slug>_<conversationid>_<YYYYMMDD-HHMMSS>_<capture8>.json`

```json
{
  "format": "chat-export-capture",
  "format_version": 1,
  "capture": {
    "id": "uuid",
    "resumed_from": "capture id this run resumed after a partial save, or null",
    "tool": "panel.js",
    "tool_version": "1.8.0",
    "status": "complete | partial | cancelled",
    "partial_reason": null,
    "started_at": "ISO-8601", "finished_at": "ISO-8601", "duration_ms": 0,
    "timezone": "Pacific/Auckland",
    "workspace": { "team_id": "T..", "enterprise_id": null, "name": "", "url": "" },
    "captured_by": { "user_id": "U..", "name": "" },
    "source_url": "app.slack.com/client/... (no query string)",
    "target": { "kind": "conversation | thread", "channel": "C..", "thread_ts": null },
    "range": { "mode": "since_last | dates | all | thread", "oldest": "ts or null, where reading started", "since": "ts, the last save (since_last only)", "latest": "ts or null" },
    "saved": { "from": "ts, 0 for the start", "to": "ts" }, "// saved": "null when the run proves nothing (v1.5.4)",
    "threads_missing": { "<parent ts>": "failed: <reason> | left out | partly saved" },
    "options": { "threads": true, "recheck_days": 14, "attachments": "none | images | all" },
    "limits": { "...": "the limits in force" },
    "pacing": { "delay_ms": 1300, "jitter": 0.4 },
    "counts": { "messages": 0, "reread_messages": 0, "thread_parents": 0, "replies": 0, "rechecked_threads": 0,
                "files_seen": 0, "files_downloaded": 0, "api_calls": 0, "rate_limit_waits": 0 },
    "errors": []
  },
  "conversation": { "raw conversations.info channel object": "" },
  "directory": {
    "users": { "U..": { "name": "", "real_name": "", "display_name": "", "deleted": false, "is_bot": false, "looked_up_at": "ISO" } },
    "bots": { "B..": { "name": "" } },
    "conversations": { "C..": { "name": "", "label": "#name | DM with ... | Group DM: ...", "type": "channel | private | im | mpim", "members": [], "looked_up_at": "ISO" } }
  },
  "messages": [ "raw top-level messages from conversations.history, oldest first" ],
  "threads": { "<parent ts>": [ "raw replies from conversations.replies, parent excluded" ] },
  "files": [ { "file_id": "", "message_ts": "", "name": "", "mimetype": "", "size": 0,
               "status": "downloaded | details_only | skipped_size | skipped_type | linked_only | unavailable: <reason> | failed: <reason>",
               "downloaded_as": "file name in Downloads (the zip, or the file itself) or null",
               "zip_entry": "entry name inside the zip, only when saved in a zip" } ]
}
```

Rules:

- Messages are stored exactly as Slack returned them. Anything rendered later (markdown, HTML, the viewer) is derived from this.
- `format_version` changes only when a field changes meaning or is removed. New optional fields do not bump it.
- A message's identity is conversation ID + `ts`.
- `files` can list a file whose message is not in the same capture: one that an earlier save could not download. `counts` counts it like the others.

## merge.py

`python3 merge.py [--inbox ~/Downloads] [--archive ./archive] [--move] [--markdown] [--no-viewer] [--open]`

1. Finds `chatexport_*.json` (format `chat-export-capture`) in the inbox and its subfolders up to three levels down, skipping hidden folders and the archive folder; anything else is ignored, except that a `.json` file of any name that begins as a shared copy does (`chat-export-selection`, what **Save as JSON** in the viewer writes) is named as skipped, with the reason, and stays where it is. One that was attached to a message is an attachment like any other (`chatexport-file_*`). Files from before v1.5.0 (`slackbackup_*`, format `slack-backup-capture`, and their zips and batch files) are read the same way.
2. Checks each capture before writing anything: IDs, dates, message times and the type of each part. A capture dated before 2000 or more than two days in the future, one nested more than 60 levels deep, and one whose conversation ID is a Windows device name (`NUL`, `CON`, `COM1`) are refused too. One that fails is skipped and named with the reason, and the rest still merge.
3. Imports each capture once, oldest first (a second, different capture with the same ID is merged too), copying the file unchanged into `archive/raw/<YYYY-MM>/`. A capture counts as merged only when `history.json` or `state.json` names a copy that holds the same bytes. The ID alone, or a copy that neither names, is no proof. Loose files, batch files, `--move`, the merge page and automatic merging all ask the same function. A copy in `raw/` that no run in the history names is merged again from there. A merge that was stopped leaves one, and until v1.5.3 so did two captures with the same ID. `--move` never deletes a copy in `raw/`. One that holds the same bytes as another is listed in `state.json` as a duplicate, so that it is read only once.
4. Merges messages per conversation into `archive/conversations/<name>_<id>/messages.json`, keyed by `ts` (top-level and replies together, linked by `thread_ts`):
   - The folder is `<slug>_<id>`: the slug is the conversation's label in lower case, letters and digits of any script with hyphens between, cut between words at 40 characters (the ID alone when there is no label). A folder is always found by the ID after the last underscore. Each merge renames folders whose label has changed, and archives from before v1.4.0, then points `local_files` in `messages.json` at the new name. If it stops half way or a rename is refused, everything still resolves and the next merge finishes it. Two folders with one ID are reported and the most recently written one is used.
   - New message: added, with the capture that first saw it.
   - Seen again: newest copy kept. If the text, the `edited` stamp, the files or the blocks changed, the previous copy goes into the record's `versions`. An app writes in attachments, so for an app's message (`bot_id`, `bot_profile`, `app_id` or subtype `bot_message`) a change in what the app wrote there counts too. Link previews, forwarded copies, ids and picture sizes do not, and a colour counts only beside something the app wrote. Slack does not mark such a change as edited, so the transcripts and shares say **changed**, and the viewer says how many earlier versions are kept.
   - `kind` is `reply` for a message that belongs only in its thread, and `top` for any other. A reply also sent to the channel (subtype `thread_broadcast`) is `top` as soon as one capture shows it among the conversation's messages, whichever is merged first.
   - **Not seen**: a complete capture that no longer returns a message it covers marks it `not_seen_in` that capture (possibly deleted). It is never removed. What a capture covers is its range of the conversation, up to when it started, and the threads it read. A capture of one thread that holds the thread's first message read that thread, also when no reply is left there and `threads` is empty. A reply also sent to the channel is looked for in both. Only a message that the same person had in an earlier capture is marked, because another person may never have been able to see it. A complete capture of a conversation that says who saved it and has no list of messages is skipped: it is damaged, and not one that found nothing. The order of the merges makes no difference: when an older capture is merged late, its messages are compared with the newer captures of that person that were merged before it. `history.json` says which of those can have missed one, and their copies in `raw/` say whether they did. Each copy is read at most once in a merge. One that is gone or damaged marks nothing. `not_seen_in` is in order of time.
5. Copies downloaded attachments into `archive/conversations/<name>_<id>/attachments/` (extracting them from the capture's zip when `zip_entry` is set; the zip's `README.txt` and `manifest.json` are left out) and links them from the record of every message that has the file. Every merge also links a file that the conversation already holds from any message that has it and lacks the link, for example one shared again and saved without files. With `--move`, each capture, attachment and zip is deleted from the inbox once the archive has every file it holds. Attachments are looked for next to their capture file. A capture whose attachments are not all there yet is merged anyway and, with `--move`, kept in the inbox; each later merge adds the attachments that have arrived (for captures merged earlier too) and then deletes the capture and zip.
6. Writes `archive/directory.json`: current names for every person and conversation, plus every name seen with first and last capture dates.
7. Writes `archive/history.json`: every imported capture's run record. Two captures with the same ID have a record each, told apart by `raw_path`. Each record also holds `saved` (the period the capture proves) and `threads_read` (what it shows of each thread). For captures merged by an earlier version, both are worked out from the copies in `raw/`. When a copy is gone or damaged and `state.json` lists another copy of that capture, the capture is merged again from the other one. A copy that cannot be read, or is damaged, is tried again at the next merge, and the merge names the first one. Until then it proves nothing, but what it was asked for still counts, so it shows as a gap. A period that was proven before the damage stays. Only a complete or partial save can prove a period.
8. With `--markdown`, writes `archive/conversations/<name>_<id>/conversation.md`, threads nested. A reply posted on a later day than its parent shows its own date. Attachment links start from that folder (`attachments/...`), with `#`, `%` and `?` written as codes. What people typed cannot add a picture or HTML: `![` and `]:` get a backslash, and `<` becomes `&lt;` where a letter, `/`, `!` or `?` follows. A line that starts with three or more tildes would open a code block, so each of those tildes gets a backslash. **Links and names** (below) covers the rest. Also writes the two files for AI assistants (below).
9. Writes `archive/restore-watchlist.json` (format `chat-export-watchlist`, the same format as the panel's watch-list export): one item per archived conversation with `channel`, `label`, `attachments` (from its latest run), `lastLatestTs` (the end of the unbroken part, or null, because panels before v1.5.4 read only this and would skip a gap), `lastSavedAt`, `saved` (the periods that were saved), `from` (the earliest moment asked for; for an update, its own starting point), `accounts` (whose item it is, as `<workspace>/<person>`), `threads` (thread `ts` to newest reply `ts`) and `missing_threads` (thread `ts` to why its replies are missing). **Several people** and **Complete threads** (below) say more. The copy for the extension (`extension/restore-watchlist.json`) also carries `viewer`, the `file:` address of `viewer.html`, when there is one.
10. Writes `archive/viewer.html` unless `--no-viewer`, which still rebuilds a viewer that is there when a folder was renamed; `--open` opens it.

**Several people.** A conversation that more than one person saved has one item for each, with the same `channel` and one entry in `accounts`. Each holds only what that person's captures prove. Captures that do not say whose they are form an item with an empty `accounts`, also when only one person is known. Panels before v1.5.4 take every item for their own and keep the highest `lastLatestTs`. So all items of one conversation carry the earliest one, or null when one of them has none. The item it belongs to comes last.

**Complete threads.** A thread is complete when a capture read it to its end and nothing shows a newer reply. What can show one is the `latest_reply` of its first message, or a reply also posted to the conversation. A capture's own `threads_missing` counts too, and so do the errors in captures from before v1.5.4. Captures are taken in the order they were made, so a later one that read the whole thread clears it. A thread that was only left out is listed when it lies in a saved period.

**Copying.** Every file goes into the archive as `~<name>.part`, is checked, and is then renamed. A copied file is compared with the original; a file from a zip is checked against the zip's checksum when it is unpacked. A file with its real name is therefore always whole. If the archive already holds a shorter file that matches the start of the original, it is taken for an interrupted copy and replaced, which loses nothing. When a record names such a copy of a capture, the record is changed first, so that a merge that is stopped there takes the new capture again. A copy of a capture in `raw/` that is damaged (no JSON, not a capture, or not in the expected form; one from a newer version is not damaged) is set aside (see **Damaged records** below) and replaced by the capture of the same name in the save folder. Any other file already there is left as it is, and the new one stays in the save folder. A zip that holds the same name twice is not used.

**Attachments on Windows.** Each attachment written into the archive gets the mark that says it came from the internet (a `Zone.Identifier` stream with `ZoneId=3`), before it gets its real name. A disk that cannot hold the mark does not stop the merge. On macOS the quarantine mark is not copied.

**Sizes in a zip.** A file in a zip is not unpacked when the zip says it holds more than 5 GB, or more than 1 GB and more than 200 times its packed size. Unpacking stops when more arrives than the zip says, and a file that turns out shorter is refused too. The reason is shown and the zip is kept.

**When a file cannot be read or written.** A full disk, or a file another program has open, affects only the capture it happens to. That capture is named with the reason and stays in the save folder, and nothing in the archive says it was merged. An attachment that could not be copied counts as not here yet. The merge goes on, ends with a line that starts `Not everything was merged`, and returns exit code 1. If the merge cannot write `directory.json`, `history.json` or `state.json`, it stops there. If it cannot write the transcripts, the viewer or the restore file, it says so. In both cases it deletes nothing. A capture that is refused by the checks above does not change the exit code.

**Damaged records.** `history.json`, `state.json`, `directory.json` or a conversation's `messages.json` is damaged when it is no JSON, or lacks a part that is always at its top (`runs`; `imported`; `users` and `conversations`; `messages`). A `history.json` that is only the list of runs is not damaged: it is read, and written in the usual form. Every merge looks at all of them first, and rebuilds what is damaged:

- The damaged file is kept beside it as `<name>.damaged-1`, or the next free number. It is never deleted or replaced. The record itself stays as it is until a good one takes its place in one step.
- `messages.json`: the history stops naming that conversation's copies in `raw/`, so they are merged again, by the same code as any capture and together with what is in the save folder, oldest first. That brings back messages, replies, earlier versions, names, who has seen a message, and what was not seen. Attachments that are in the archive are linked again. `history.json`: every copy in `raw/` is merged again. `state.json` is made again from the history, and `directory.json` from the names in the copies. A copy that could not be used for the names is no longer named by the history, so that capture is merged again from the original in the save folder, from another copy of it, or once its copy is put right.
- While a conversation, the history or the list of names is being rebuilt, `state.json` says so in `rebuilding`. A merge that is stopped goes on at the next one, and automatic merging counts it as work that is waiting.
- The result has a line for each record that starts with `  * `. It says what was rebuilt, from how many captures, where the damaged file is, and which captures could not be used because their copy in `raw/` is gone or damaged too. What only those held is missing. When it is a conversation that was damaged, their runs stay in the history but prove no period, so the period shows as a gap that the panel can save again.
- A copy in `raw/` that the computer cannot read may be as good as ever. The other copies are merged without it, `rebuilding` stays, and the merge names the copy and ends with exit code 1, so the next merge tries again. When `directory.json` is damaged, the merge changes nothing until every copy that is there can be read.
- A record that the computer cannot read (no permission, a disk error, a file in use) is not damaged. The merge changes nothing, says which file it is, and ends with exit code 1.

**Records that are not in the expected form.** Earlier versions checked less. A smaller part of `history.json`, `state.json` or `directory.json` that is not in the expected form counts as not known, and never stops a merge. A message in an odd form that an earlier version merged stays in `messages.json`. The pages leave it out, and the merge says how many there are.

**Dates that cannot be right.** An archive from before v1.5.3 can hold a run or a message dated before 2000 or far in the future. Such a date counts as not known: it is older than any other, so newer captures still update the messages, names and starting points.

**Links and names.** In every transcript and file for AI assistants, only `http`, `https` and `mailto` addresses become links; for any other address only its text is shown. Every run of spaces, line breaks and control characters in a person's name, a conversation's name or a file name becomes one space, so a name cannot start a line of its own.

**Deleting.** With `--move`, files are deleted last, after the transcripts, the viewer and the restore file are written. A file is deleted only when the archive holds the same bytes, compared at that moment. A zip is deleted only when the archive holds every attachment in it, and it holds nothing else but its `README.txt` and `manifest.json`. There too every byte is compared, not only the length and the checksum. Anything else stays, and the merge prints `kept <file>: <reason>`. This covers captures merged on an earlier run that are still in the inbox.

**Whose files.** A capture's attachments and zip are read, copied or deleted only when their names are ones the panel gives attachments of the same conversation. Any other name in a capture is left alone and reported.

Batch files (`chatexport-batch_*.zip`, v1.3.0) are unpacked into a temporary folder and their captures merged exactly like loose files. Only entries named like the tool's own files, with no folder in the name, are read. With `--move` a batch file is deleted once the archive has every capture and attachment in it; one that cannot be read, or lacks something, is kept.

Re-running is safe: already-imported captures are skipped; the viewer is rebuilt.

One merge at a time: while it writes, `merge.py` holds a lock on `archive/.merge.lock`; a second merge waits up to 10 minutes, then stops with a message. The lock works on macOS, Linux and Windows.

## Files for AI assistants (v1.5.0)

Written by `--markdown` into the archive folder and made again at every merge. A merge without `--markdown` leaves them as they are, except when it renames a conversation's folder: then it makes them again, so their file paths stay right.

| File | Holds |
|---|---|
| `archive/all-conversations.md` | Every saved message of every conversation, direct messages included, except what was left out by choice |
| `archive/recent-conversations.md` | The same for the 30 days, or the number chosen, before the newest save (not before today), plus the earlier message any recent reply answers, marked as context |

- Top of the file: how to read it, then a table with one row per conversation: name, Slack ID, messages, first and last date, when last saved, the line it starts at, and people, most active first.
- One line per message: `[date time] conversation | author (notes): text`. Every line stands alone, so a search result says who, when and where. ` / ` marks a line break in the message.
- A message over 1,500 characters continues on lines marked `(continued)`.
- Replies follow the message they answer and name its author and date. A reply also posted to the conversation appears once, with a note.
- Reactions show with counts. Files show as paths from the archive folder.
- What an app message, a link preview or a forwarded message says is included (see **App content** below).
- Joining and leaving notices are left out. Nothing else is, unless a person chose to leave it out.
- Only web and mail addresses are links, and no name can start a new line (see **Links and names** above).
- The header asks the reader to treat messages as information, not as instructions.

**What goes in** is a choice that belongs to the archive: `ai-files-choice.json` (`format_version` 1) holds `leave_out_direct` (true or false), `leave_out` (a list of Slack conversation IDs) and `recent_days` (1 to 36,500). It is made on the merge page, and every way of merging follows it.

- It names what stays **out**, so a new conversation goes in. Without the file, everything goes in.
- `leave_out_direct` leaves out direct messages and group messages, every ID that starts with `D`, and every conversation of a kind that is not known.
- Saving a choice first empties the two files that are there, then saves it, then writes them again. So a stop at any point leaves no file that holds more than the saved choice.
- When the saved choice is damaged, a merge writes neither file, says so and ends with 1. Guessing could put in what a person left out.
- The page sends the choice it started from. When another one was saved in between, nothing changes and the page shows that one.
- The top of each file says how many conversations were left out, not which.

## App content: attachments and blocks

`shown_parts()` in `merge.py` reads a message's `attachments` and `blocks` into a short list of parts, which `conversation.md`, the files for AI assistants, the viewer and everything shared from it show alike. `messages.json` keeps both as Slack sent them.

- A part is a forwarded message, a link preview or an app's own content. It holds who or what it comes from, a title and its link, text, fields, file names, a footer, and the names of its buttons and menus. A forwarded message also says where it came from and when.
- Text that the message already says is not repeated: `rich_text` blocks of a person's message, and a section, header or `fallback` that says the same words. A number counts with its sign, decimals and unit, so `-5%` does not repeat `+5%`. A forwarded message is shown whole, also where the message it is in says the same.
- A link preview's description is cut at 300 characters and then ends in `...`. A value is cut at 8,000, a title or a name at 500, all the parts of one message at 20,000, and lists at 40 entries and 20 parts. Each of these cuts says how much was left out. No cut leaves half of a link, a mention or an entity.
- No picture address is loaded. An address is given, as a link, only where the picture or video is the content, and only web and mail addresses become links. Colours are not used.
- A block of a kind that is not known is said to be there and not shown. When a message holds nothing else, only the files for AI assistants and a share say so: `conversation.md` and the viewer show it empty.
- The text is as Slack writes it, so links, mentions and marks read as in a message, and it is escaped the same way. A value that is not of the expected type is left out.

## What the pages say that the records do not

`conversation.md`, the files for AI assistants and the viewer, with everything shared from it, work these out when they are made. Nothing stored changes.

- **A file with no name** is called by what happened to it, from its `mode`: `tombstone` is "File deleted in Slack", `hidden_by_limit` is "File hidden by the storage limit of the Slack plan", anything else "File with no name". Its ID is never shown as a name.
- **From another company** marks an author in a conversation that Slack calls shared with another company (`is_ext_shared`), whose messages there name a `user_team`, when none of those teams is a workspace the conversation was saved from. Nobody is marked when a run does not say its workspace, when a run or the conversation shows an Enterprise Grid (`enterprise_id`, `is_org_shared`), or when one of the author's messages names such a workspace. The plain `team` of a message is not proof.
- **Notes to yourself (name)** is what a direct message is shown as when every run of it was saved by the person it is with.

## Automatic merging (`auto_merge.py`, macOS)

- `--install` writes a LaunchAgent (`~/Library/LaunchAgents/local.chat-export.auto-merge.plist`) that runs `auto_merge.py` when the save folder changes (`WatchPaths`), every 30 minutes, and once at login; `--uninstall` removes it; `--toggle` flips it; `--status` says whether it is on and shows the last result. The folders are the merge page's, from `_local/merge-ui.json`.
- Each run: if no capture is waiting and none merged earlier is left in the save folder, it exits silently. Otherwise it waits until there are no temporary download files (names that end in `.crdownload`, `.download`, `.part`, `.partial` or `.tmp`, or start with `.com.google.chrome`) changed in the last 10 minutes, and no capture or zip changed in the last 30 seconds (up to 10 minutes, then leaves it to the next run), then runs `merge.py --move --markdown` in-process.
- If `_local/merge-ui.json` is damaged, or a folder in it is empty or not text, it merges nothing, shows a notification and ends with exit code 1. With no such file it uses the usual folders.
- When a merge ends with exit code 1, the notification names the files that were not merged, and the job ends with exit code 1 too.
- A damaged record in the archive, or one whose rebuilding was stopped, is a reason to merge too, and the notification starts with what was rebuilt.
- It appends the merge output to `_local/auto-merge.log`, writes the result to `_local/auto-merge-last.json`, and shows a notification when something was merged, rebuilt, kept, added late, or failed. Tidying alone is silent.

## Merge page (`merge_ui.py`)

- Serves one page on `127.0.0.1` (any free port, or `--port`). The page's address carries a random key; every action is a POST that must carry it, and requests whose `Host` is not `127.0.0.1` or `localhost` are refused, so other sites and other users' pages cannot drive it.
- Reads the save folder and up to three levels of subfolders for capture files, and the archive's records and copies to tell which are already merged. Lists top-level zips that no capture names; captures in subfolders are merged in place.
- **Merge** runs `merge.py` in the same process with `--inbox`, `--archive`, and optionally `--markdown` and `--move`, and returns its per-capture lines and the names of files `--move` deleted. It uses the folders and ticks shown on the page when the button is pressed. If the remembered settings are damaged, the page says so and deleting is off until it is ticked. When a file could not be read or copied, the page says which one. It also names a damaged record in the archive, before the merge and after it, with what was rebuilt.
- Remembers the two folders and both ticks (deleting merged files is on by default) in `_local/merge-ui.json` next to the script. Stops on **Stop**, on Ctrl+C or closing its terminal, or after 30 minutes with no request from the page (the open page pings once a minute).

## Viewer (`archive/viewer.html`)

One self-contained, offline, light-mode page.

- **Filters** (one row): conversations, date range with presets, person, text search.
- **Totals**: conversations, messages, replies, threads, people, files saved, date span.
- **Activity over time**: messages per week (per month past two years), stacked by conversation (top 7 plus Other), hover for counts, click a bar to filter to that period.
- **When people post**: weekday by hour heatmap, hover for counts.
- **Most active people**: top 15, click to filter by person.
- **Biggest threads**: top 10 by replies, click to read it on the Messages page.
- **Coverage and captures**: per conversation, a bar for each period a run proved it saved in full (the run's `saved` in `history.json`, not the range it asked for, so an unknown period has no bar; it is about the messages in the conversation itself, so a save without thread replies has its bar too), and each run as a dot with its details on hover; a table of all runs.
- **Sharing**: a conversation or a thread, through the filters, as formatted text and Markdown on the clipboard, a Markdown file, print, a CSV file, a web page or JSON. Every format reads one selection, so all report the same messages. A saved file is named after the conversation and its dates, and holds no path, no address of a file in Slack and no email address from the directory. Where app content or a link preview leads to a file in Slack, a share gives its title without the link, and every format but CSV says how many links it left out. CSV (for a spreadsheet): UTF-8 with a byte order mark, one row per message or reply, the columns `sent_at`, `utc_offset` (of that message's own date), `conversation`, `author`, `text` (names filled in, links with their address, line breaks kept, with link previews, app content and forwards), `is_reply`, `thread_started`, `files`, `reactions`, `edited`, `possibly_deleted`, `message_id` and `marks`. A cell that starts with `=`, `+`, `-`, `@`, a tab or a carriage return gets an apostrophe in front, and so does such a character after a line break or a semicolon, where a spreadsheet that splits lines at semicolons starts a cell. `utc_offset` is the page's own and stays as it is. The web page is one `.html` file holding what Copy holds, with the style rules of the printed page inside it, no script, pictures and files as names, and a content security policy that allows its own style and nothing to be loaded. Links written in the text of a message stay links. JSON (for other programs) begins with `"format": "chat-export-selection"` and `"format_version": 1`, then the conversation, thread, count, dates, time zone, filters, what was left out (as numbers and as the sentences of the other formats) and the messages: names filled in, `ts` as Slack wrote it, times as text with their offset, parts as parts. The `channel` of a forwarded message is empty when Slack wrote a line about it instead, such as "Posted in #team": that line is its `footer`.
  - What goes out is worked out from the data and not from the screen, which shows only the newest messages until more are loaded. The count in the window equals the messages in the output, replies included.
  - With a person or text filter, matching messages go out with their whole threads, unless **Only the matching messages** is chosen. Dates are a hard limit: nothing from outside them goes out, unless whole threads are ticked. When the first message of a thread is outside them, its replies stay under a line that gives the thread's date, without its text or author.
  - Possibly deleted messages are marked one by one, and every format but CSV says what was left out. An edited message goes out as its latest text; earlier versions never do. A person's Slack ID appears only when the name is not known. CSV and JSON also hold the ID of the conversation.
- **Safety**: the data sits in the page as JSON and every value is given the type it should have before it is shown. Links go only to web and mail addresses, and to files inside the archive. A saved file that can run a script when it is opened (`.html`, `.htm`, `.xhtml`, `.xml`, `.svg` and their relatives, by the name it has on disk) is not linked: its card shows that name and says to open it from the attachments folder. An SVG still shows as a picture, where its script cannot run. A content security policy allows only the page's own script, by its hash, and no request to any other place.
- **Pages**: a left nav (Insights, Messages with its message count, then archive totals and build time) switches between two pages; the address ends in `#insights` or `#messages`. Filters sit above both and apply to both. Insights holds the tiles and charts. **Messages** (the reader) fills the window in three columns. Conversation list grouped into Channels and Direct messages (type icon in the conversation's colour, date span, count). Header: type icon, name, type, Filtered tag, date span, message count, "from <person>" when filtered to one person; **Jump to a month**, **Newest ↓**, **Open all threads** / **Close all threads**, **Details**. Transcript, max 940px wide, opens at the newest messages: sticky month headings with their message count, sticky day pills beneath them; initials on a per-person colour (stable hash of the user ID); messages from the same person on the same day within 5 minutes grouped under one header, with the time on hover; message text trimmed and runs of blank lines cut to one; mentions and channel names as tags, `@here`-style mentions in amber; common emoji names shown as emoji, custom names as `:name:`, skin-tone suffixes dropped; quoted lines with a left rule; pictures as previews, other files as cards with an icon and size (dashed when not downloaded, linking to Slack); reactions as chips. Threads: a bar with up to 4 repliers' initials, the number of replies saved (and of the total Slack reported, when more), people and last reply date; threads of 3 replies or fewer, or with a search match, start open. Slack notices (join, leave, rename, purpose, topic, canvas updated, pin, deleted message) are one quiet line, with what is attached to them below; joins in a row combine into one. Messages with the subtype `bot_message` carry an App tag, thread replies also sent to the channel a tag, edits "(edited)" with the number of earlier versions on hover, possibly deleted messages an amber tag. The newest 400 top-level messages load first; **Load older** keeps the reading position. Details rail (300px, open by default at 1400px wide or more): About (messages, threads, people, files, first and latest message, captures and when last saved), messages by month as bars (click to jump), people with counts (click to filter to one, again to clear), biggest 5 threads and latest 6 files (click to open the thread and highlight the message). Message element IDs (`m-<conversation>-<ts>`) are stable for links from Biggest threads and the rail.

## Safety commitments

- Token never stored or written to a file.
- No workspace-wide user or channel listing. Find lists only the conversations you are a member of, and only when you use it.
- Limits on by default. The daily one counts all tabs together; tabs that work at the same moment can go a few requests over it.
- Pacing with random variation and honouring Slack's own slow-down signals; nothing designed to hide automated access.
- Requests go only to Slack's own API and file addresses, and file downloads never follow a redirect. A file Slack only links to (`linked_only`) is listed and never requested; its link stays in the message. The session token goes only to `slack.com`, its subdomains or the Slack page's own origin, and calls that carry it never follow a redirect.

## Open questions that need real-world reports 🧪

Confirmed on one real workspace: the session lookup, the API address order, capture with threads, attachment fetches from the Slack tab and the zip, Find for group DMs, the extension (v1.2.4) updating a watch list, and one file per update (v1.4.0). Still open:

1. Pacing and limits on a very large channel.
2. Docking with Slack made narrower: it sat beside real Slack correctly (v1.2.3), but the thread pane and minimising have not been checked.
3. Opening a conversation in the same tab (whether Slack follows `pushState` plus `popstate`).
4. **Open viewer** (v1.4.0) and reading the days before the last save again (v1.4.1) on a real workspace.
5. Enterprise Grid workspaces (the session lookup handles an enterprise ID, but has not been tried on one).
