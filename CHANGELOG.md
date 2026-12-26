# Changelog

Changes to Message Export & Archive for Slack (called Slack backup before v1.5.0) and its docs. The panel's version is in the second line of `extension/panel.js`, in `extension/manifest.json` and in the panel title; capture files record it as `tool_version`. The capture file format is `format_version` 1.

## v1.8.0 - share a conversation, see everything in it (not released)

You can hand one conversation to someone else, the viewer shows what it left out before, and saves and merges look after more of what can go wrong. Tested with a fake Slack only, not yet on a real one.

**After updating:** merge once, with readable transcripts on if you use them. That adds the content of app messages, link previews and forwards to the archive you already have. Nothing needs to be saved again.

**Sharing**

- **New: Share, on each conversation and each thread in the viewer.** A window shows what will go out and what is left out, with a preview. Then you copy it for a document, a mail or a chat, save it as Markdown, or print it, also as a PDF with the saved pictures. It follows the filters and dates on the screen.
- **Also as a CSV, a web page or JSON:** a table for a spreadsheet, one file to send that opens in any browser, or data for another program. Text in a CSV cannot run as a formula. `merge.py` does not take a shared JSON back into the archive, because it is only a part of it. It says so and leaves the file where it is.
- Every share but a CSV says how many messages it holds, which dates and filters were used, what was left out, and which time zone the times are in. A CSV holds only the messages. A share names files and leaves out their address in Slack. Links written in the text of a message stay.
- **New setting beside the filters: Possibly deleted messages.** Show and mark them, or hide them in the viewer and in what you share. Hiding deletes nothing.

**A viewer that shows more**

- **App messages, link previews and forwarded messages show what they say,** in the viewer, its search, the transcripts, the files for AI assistants and everything you share. Before, an incident channel could read as empty lines. Buttons are named but cannot be pressed, and no picture is loaded from the internet.
- **The coverage chart no longer claims too much.** It draws a bar only for a period that was saved in full. A save that stopped at the message limit has a bar only for the part it saved in full. A save that another limit stopped, a cancelled one and one of a single thread have none.
- **A reply that was also sent to the channel shows in both places,** in its thread and in the channel, and is marked. It is counted once.
- Search finds what you can read on the screen: names of mentioned people and channels, file names, link addresses, and text next to an emoji.
- The viewer and the transcripts say which time zone their times are in.
- A file that Slack no longer hands over says what happened to it. Your direct message with yourself reads as **Notes to yourself**. People from another company are marked in the channels you share with them, where the saved messages prove it.
- **Fix: links that hold `&` open the right page,** and names and labels no longer show codes such as `&amp;`. A label that holds `|` is shown whole.
- Fix: a code block of several lines keeps its first line in the transcripts, and neither it nor a line of `~~~` swallows the messages after it. An old transcript is corrected the next time it is written.
- Fix: **Details** counts and lists threads whose first message was never saved.

**Saves**

- **New: Get the rest.** When a save stops at the message limit, a button saves the older part that was left out, with the same choices for threads and attachments.
- **An update that finds nothing new saves no file,** and says so, once your archive has the last save. The panel sees that after a merge, when `merge.py` is in the same folder as `extension/`. In any doubt it saves the file. A conversation also gets one while replies or attachments of it are missing, or when its newest message has an attachment that updates download. The card shows when the conversation was last checked. An edit, a deletion, a reaction or a new name counts as new. **Save** on the Save tab always writes its file.
- **A save that stopped inside a long thread goes on inside that thread** when you press **Resume**. Before, it read the thread again from its start, and a thread longer than the limit could never be finished. The file of the stopped save now holds the replies that were read, and says that the thread is partly saved.
- **Fix: the capture names the files that are really on your disk.** When a name is taken, the browser adds a number such as ` (1)`. The capture still gave the name without it, so the merge could miss attachments, for example after **Resume**. The guide told you to delete a file that ends in ` (1)`. Please do not: it can be the only copy.
- **An attachment that could not be downloaded is tried again** by the next updates that save files of its kind, three times in all with the first try. The card of the conversation says how many are missing, and **Get them** asks once more. When Slack says that one was deleted, the panel says so and stops asking. Before, updates did not ask for it again, and the Watch list did not show it.
- **One Slack tab at a time works on your unfinished save.** Another tab says that a save is running, and cannot discard, resume or replace it. It offers the unfinished save as soon as the first tab is closed. When its own offer is out of date, it shows what is there now. Before, a second tab could delete what the first was collecting.
- **Forget all local data forgets everything** that the tool keeps in the browser. Before, an old copy could come back after a reload. It also drops the Slack sign-in it held in the tab, and asks the first question again. It does not start while a save runs in any Slack tab, and says so. The day's request count stays, and so do your files.
- **Fix: a pasted link that is not a link to a conversation is refused,** and the panel says why. Before, the conversation that was open was chosen in its place. A link to a whole conversation now also works in the form `.../archives/<conversation ID>`.
- Fix: when a resumed save writes a second zip of attachments, its `README.txt` and `manifest.json` no longer list files of the other zip as if they were in this one. `manifest.json` names the other zip for those, under `not_in_zip`.
- The extension saves only files that its own panel made, and refuses any other address.
- Fix: after a channel is renamed, the zip and the capture carry the same, current name.
- The size limits for one attachment and for all attachments of one save can be set to 1,000 MB at most. A large update is split into more files, now also halfway through a conversation. Before, a zip could grow too large to open.
- Fix: in **Whose are these?**, the button takes what you chose. Pressed right after changing tabs, it could take over a conversation you had unticked.
- When a large update cannot save its file halfway through a conversation, that conversation is shown as not finished.

**Merges**

- **A damaged archive repairs itself.** When a file in which the archive keeps its records is damaged, for example by a full disk or a power cut, the next merge builds it again from the saved captures in the archive and says so. The damaged file is kept beside it. Before, every merge stopped there.
- **New: choose what goes into the files for AI assistants.** On the merge page you can leave out all direct and group messages, or single conversations, and set how many days the recent file covers. The choice is kept with the archive, and every way of merging follows it. Until you change it, everything goes in, as before.
- **The merge says when your extension is newer than the merge scripts,** and so do the merge page and automatic merging. Update both together.
- **Fix: messages are no longer marked as possibly deleted because someone else saved the conversation.** Only a message that your own earlier save had counts. Marks that are wrong already stay.
- **Fix: the order of merging no longer matters for deleted messages.** When you merged an old backup, or saves from a second computer, after newer ones, a message that was deleted in between looked as if it was still there. A save of one thread now also notices that its last reply was deleted.
- Fix: a reply that was also sent to the channel always shows in the channel, whichever of your saves is merged first.
- **An app that changes its message leaves a trace.** The archive keeps the earlier version, as it does for an edit, and the viewer and transcripts say that the message changed.
- **The merge page says what it skipped and why,** how many messages were not seen, and how many files have not arrived. It no longer says that all is done when something was left out.
- A file shared in several messages is linked from all of them, also when the saves were merged at different times.
- A damaged capture inside a batch file leaves out only that capture.
- Text or a file name in a capture can no longer write a line of its own into the results of a merge.
- Merging into very large conversations with many threads is much faster. One of 100,000 made-up messages took 11 seconds instead of three minutes.
- Fix: a conversation whose name has letters that a Windows console cannot show no longer stops the merge.
- Fix: the merge page no longer fails with "Failed to fetch" when two of its requests come together.

**For developers**

- A new test merges made-up saves in a random order, stops some merges half way and damages some archives, and compares the result with a plain merge. It found several of the faults above.
- `tests/folder-checks/` is a small test extension with a one-page checklist, for the seven checks that a simpler install waits on.
- GitHub also runs the extension test with a cancelled Save dialog.

## v1.7.0 - it asks first, and Slack's page cannot reach it

The first public release, marked as a pre-release.

- **The panel asks before it does anything.** The first time you open it, it says that it uses your Slack sign-in, that files are not encrypted, and that your workspace may have rules. Until you agree it does not read your sign-in, contact Slack or store anything. **Not now** removes it. It asks again only if what the tool collects changes.
- **Easier to use without a mouse or with a screen reader.** The tabs work with the arrow keys, every button and field has a name that is read aloud, the focus is always visible, and all text on the panel has a contrast of at least 4.5 to 1. Messages and results are read aloud. The keyboard stays where it was when the panel is drawn again; before, the next key could go to Slack.
- **Fix: a file name over 120 characters keeps its ending,** such as `.docx`. Before, it was cut off, and a double-click could not open the file. Files merged before keep the name they have.
- **Fix: a file shared in several messages is linked from each of them.** Before, only the first one had the link, and the others showed the file as not saved.
- Fix: a link in a transcript did not open a file with `#` or `%` in its name.
- Fix: on some Macs the merge page took many seconds to open.
- When a path in the archive is too long for Windows, the merge says so and what to do.
- **Fix: an estimate could stay hidden while you typed in the panel,** and the save then waited without saying so. Now it appears, and your typing goes on.
- Fix: with **Find** open, the panel could take the keyboard away from Slack's message box.
- **Fix: Find could ask Slack for the same person over and over,** without a pause, when Slack could not name them. That could use up the day's requests in seconds. Now it asks once, and again only when it reads your list of conversations again, as **Reload** does.
- Fix: when Slack sent the same part of your list of conversations again and again, **Find** went on reading it. Now it stops, shows what it has, and says that the list may be incomplete.
- Fix: after **Reload** in Find failed, for example at the day's request limit, its error stayed until you reloaded the Slack tab. Now closing and opening Find tries again.
- Fix: a save that ended wiped a setting or link you had typed but not saved.
- Fix: in **Whose are these?**, a conversation you had unticked was ticked again when the tab was drawn again, and could be filed under your name.
- Fix: after **Unload panel**, a list of conversations that was still being read went on asking Slack. Now nothing more is sent.
- While a save runs, only its numbers are drawn again, so a click on **Cancel** is not lost.
- **Windows:** double-click `Merge chat exports.cmd` to open the merge page. The panel and the guide now copy commands and paths that work on Windows, and USAGE.md says how to get the tool and Python. The panel warns when a folder name has a character that the Windows command line can change.
- **The daily limit counts every request to Slack.** Attachments and failed requests were left out before. A save that reaches the limit while it downloads attachments stops as partial, and **Resume** gets the rest.
- **The extension has no standing access to Slack any more.** It gets a Slack tab only when you press its button there, and the browser takes that back when the tab leaves Slack. Installing it now warns about managing downloads and nothing else. Before, it also said "Read and change your data on 127.0.0.1 and app.slack.com".
- Nothing of the extension is in a Slack page before you press the button. Before, its storage link was on every Slack page.
- Changed: pressing the button on another site goes to a Slack tab only if you pressed it there before. Otherwise it opens a new one.
- The address of the test workspace is no longer in the extension. `node tests/extension_for_mock.mjs` makes a copy for trying it by hand.
- **Other code in the Slack tab can no longer reach what the extension stores.** The panel now runs apart from the page's own code. Before, that code could read and change the watch list, the history and the starting points, and have files saved to your downloads. It could also make the panel record a save whose file was never written. We know of no case where this happened.
- What remains: Slack's own page code can still reach your session, and can change what Slack's answers look like.
- **Reloading or updating the extension during a save loses nothing.** The panel in the tab stops and says so. The next panel offers to resume. What the old panel still holds can be saved as an ordinary download, which does not count as saved.
- **When you update, finish running saves first, then reload the extension and the Slack tab.** A panel of version 1.5.4 that is still working stays open, but it can no longer save. The message says to finish or reload the tab. Its unfinished save is offered again.
- **Tested with a fake Slack only, not yet on a real one.**
- New: `docs/PRIVACY.md`, the privacy policy. It takes effect with this release.
- New: forms for reporting how the tool does on a real workspace, and for reporting a fault. Both ask people to leave out names and message text.

## v1.5.4 - nothing skipped quietly

This version is about knowing what was not saved. The panel now remembers which periods of a conversation it saved, not only how far it got. Tested with made-up data only, on Windows, not yet on real Slack.

**After updating:** the panel shows what it stored before under **Whose are these?** Tick the conversations that belong to the workspace on the screen. Nothing old is changed or deleted, so going back to 1.5.3 still works.

**Gaps**

- **Fix: messages between two date ranges are no longer skipped without a word.** The Save tab and the watch list name each period that was not saved, with a button to save it. An update asks once whether to save it too. What you leave out stays listed.
- **Fix: a save that reaches the message limit is finished by the next updates.** Before, you had to work out the missing dates yourself.
- **The archive is asked too.** When your last merge does not have a period the panel saved, the watch list says so and offers to save it again. This finds files that were deleted or moved before a merge.
- The restore file and exported watch lists carry the saved periods. A browser that starts from one knows the gaps.
- When Slack says there are more messages but not where they continue, the save is partial, and the next update gets the rest. Before, it counted as complete.
- A day in **From / to** now ends at its very last moment.
- **Fix: Resume no longer skips messages.** When the tab closed right after the last page of the history, Resume read the newest page again. With the message limit reached, messages that came in between were never saved.
- **Fix: a save that a limit stopped is not forgotten.** What you asked for stays on record, so a later save of other dates shows the gap. This also covers such saves made with 1.5.3.
- When you say no to a question about a gap, only the part you never asked for is left out.
- The watch list also names a conversation that is missing from the archive altogether, and a single missing message. It no longer names a save whose file was written after the merge.
- When the archive proves less than an uncertain starting point, the next update starts where the proven part ends.
- An imported file can no longer set a starting point in the future.

**Threads**

- **Fix: a thread whose replies could not be fetched is no longer forgotten.** The next updates try it again, up to three times. After that it stays listed, with a button to get it.
- Threads left out with **Save without threads** are listed too. An update does not fetch them by itself.
- **Fix: half a thread no longer counts as saved.** A thread that was cancelled or stopped part way is listed as partly saved, and the next update gets the rest.
- The starting point and the list of missing threads are stored in one write, so an interruption cannot separate them.
- Exported watch lists carry the missing threads. An import keeps a thread on the list when only some of its replies are known.
- A save of chosen dates no longer checks threads outside them.
- Transcripts show replies whose first message is not in the archive.

**Whose data**

- **Fix: watch list, history, starting points and unfinished saves are kept apart for each workspace and person.** A channel two companies share has the same ID in both, so saving it in one workspace could move the starting point in the other.
- The panel follows when the tab changes to another workspace, or someone else signs in. A save always carries the name of the person who started it.
- A tab whose address names a workspace this browser is not signed in to is refused. Before, the panel used another workspace's account.
- An import, a name lookup and taking over old data stay with the person they began with, also when someone else signs in meanwhile. **Undo** goes away when the person changes.
- After a save, the panel notices that the tab moved to another workspace in the meantime.
- **Whose are these?** also asks about an unfinished save from an earlier version. Two tabs can no longer take over the same conversation.
- From an archive that several people saved into, the panel uses only your own starting points. Captures that do not say who saved them give none.
- **Settings > Export everything** and **Import everything** move all stored data to another browser. The export holds one moment, also during a save. No import runs during a save.

**Merging**

- An older capture that is merged late no longer brings an old name back. Its text is kept as an earlier version of the message.
- **Fix: the restore file remembers where an update was to start.** When the message limit stopped an update, the part it did not reach was forgotten. Now it is a gap.
- **Fix: one saved reply no longer makes a thread count as complete.** The restore file lists a thread until a capture has read all of it.
- **Fix: a conversation saved by several people has one item for each in the restore file.** Before, one person's starting point could come from what another had saved.
- **Fix: two captures with the same ID both count.** Before, the archive forgot the period of the first. The next merge brings it back from the archive's own copies.
- **Fix: a batch file is no longer taken for merged when it was not.** This could happen after an interrupted merge, when an earlier capture had the same ID. The merge page and automatic merging make the same check.
- **Fix: a copy in the archive that cannot be read, or is damaged, is tried again at the next merge.** Before, its period was lost for good. Until it is put right, what it was asked for shows as a gap.
- **Fix: a capture that an interrupted merge had only copied into the archive is merged from there.** The same goes for one that 1.5.2 or 1.5.3 forgot because a later capture had its ID.
- **Fix: a capture that takes the place of half a copy is not lost when the merge is stopped there.**
- **Fix: one odd record or message in an old archive no longer stops every merge.** Version 1.5.2 checked nothing before it merged. What cannot be used counts as not known.
- **Fix: a zip or batch file is deleted only after every byte in it was compared with the archive.** Before, the length and the checksum were enough.
- A file that was renamed between two merges no longer shows as two captures. A cancelled save never counts as a saved period.

**Tests**

- New: `tests/test_completeness.mjs` (76 checks) compares what was saved with everything the test workspace holds. `tests/test_merge_periods.py` (41 tests) covers the merge side.
- The merge safety test also stops a merge at every file operation while a second capture with the same ID comes in, and on archives that 1.5.2 and 1.5.3 wrote (74 tests).
- The browser suites never run more than four browsers at once. `BROWSERS=2` sets another number.

## v1.5.3 - your files are safe

This version is about never losing a file and never claiming one that is not there. After updating, reload the extension, and run a merge once so that `viewer.html` is rebuilt. Tested with made-up data only, on Windows, not yet on real Slack.

**Saving**

- **Fix: a save counts only once the extension confirms its file.** When the extension answered with an error, or not at all, the panel started an ordinary download and recorded the save as done. If that download failed, the next update skipped those messages. Now nothing is recorded, and what was collected is kept to resume or save again. The same goes for a partial save at a limit, **Save what was collected**, attachments and exports.
- **Fix: a Save dialog left open for a while no longer confuses the save.** The browser can stop the extension's background worker during a download. The panel now asks again how the download ended.
- **Fix: a capture never names an attachment that is not there.** When a save failed and the tab was then reloaded, **Resume** could write a complete capture that named a zip nobody had. Resume now downloads the lost files again. A capture saved part way lists every file it did not get, with the reason, and the panel says how many.
- An export is listed under **Exports** only once it is saved.
- When the extension goes silent during a run, the panel says so and keeps what it collected. **Resume** and **Save what was collected** use what the tab holds, not an older stored copy.
- The panel no longer looks for a test function in the page. Any script on the page could have defined it and received every saved file.

**Merging**

- **Fix: a merge that is interrupted can no longer lose a file.** Files are copied into the archive under a temporary name, compared with the original, and only then given their real name. Originals leave the save folder last, each only when the archive holds the same bytes. Before, a merge stopped at the wrong moment could leave half a file in the archive and delete the whole one on the next run. A half copy left by an older version is repaired if the original is still there.
- **Fix: a file in a zip can no longer replace a different, smaller file already in the archive.** Both are kept, and the merge says so.
- **Fix: one bad file no longer stops the others.** A capture is checked before anything is written. One that is damaged, or that names a place outside the archive, is skipped and named with the reason. So is a zip that cannot be opened. An emoji that Slack cut in half no longer stops the merge.
- **Fix: two different captures with the same ID are both merged,** also when the merge is stopped between them. Before, the second was filed away without its messages.
- **Fix: a batch file is not finished with until its attachments are whole and shown with their messages.** After a merge that was stopped, the next one skipped it.
- An attachment with a very long name that ends in an emoji now reaches the archive.
- **Fix: only this tool's attachment files for the same conversation are read, moved or deleted.** A capture that named another file in the save folder could have had that file taken into the archive and deleted.
- **Fix: automatic merging stops when its settings cannot be read or are incomplete,** and says so. Before, it fell back to all of Downloads. The merge page shows the same problem and turns deleting off until you tick it.
- **Fix: the merge page merges with the folders and ticks on the screen,** not the ones saved earlier.
- **Fix: an old temporary download no longer blocks automatic merging.** One that has not changed for 10 minutes is ignored.
- Two merges at once are now prevented on Windows too.
- When a file stays in the save folder, the merge and the merge page say which one and why.
- **Fix: a capture with an impossible date no longer stops every later merge.** One saved in the year 9999, for example, was merged, and each merge after it failed, even with the file deleted. A capture dated before 2000 or more than two days in the future is now refused. An archive that already holds such a date works again: the date counts as not known.
- **Fix: one capture that cannot be merged no longer stops the others.** A capture that is nested too deeply, or whose conversation is named like a Windows device (`NUL`), is refused. When a file cannot be read or written, because the disk is full or another program has it open, the merge goes on with the others, names the file and the reason, and ends with an error (exit code 1). The file stays in the save folder. If the merge cannot record its progress, or cannot write the transcripts or the viewer, it deletes nothing.
- **Fix: a small zip can no longer fill the disk.** A file in a zip is refused when it would unpack to more than 5 GB, or to more than 1 GB and 200 times its packed size. Unpacking also stops at the size the zip gives. The zip is kept.
- **On Windows, attachments keep the mark that says they came from the internet.** Windows and Office use it to warn before a file is opened. It was lost when a file was copied into the archive. Attachments merged before this version do not get it, and on macOS the mark is still lost.

**Viewer and merge page**

- **Fix: nothing in a capture can run code in the viewer.** A made-up capture could, through a reaction count or a file's link. The viewer now gives every value the type it expects, and allows only web and mail links, and files inside the archive.
- The viewer and the merge page carry a content security policy. It allows only the page's own script, and stops every request to another place.
- **Fix: a name such as `<!--<script>` no longer leaves the viewer blank.**
- **Fix: the viewer is no longer blank where the clock changes at midnight.** This hit time zones such as Santiago, Beirut, Havana and Cairo, when a message was posted on the day of the change. The **to** date now also includes the last hour of a day in which that hour comes twice.
- **The viewer no longer links to saved web pages, XML files and SVG pictures.** Opening one ran the script in it. Its card now shows the file's real name and says to open it from the attachments folder. SVG pictures still show in the message.
- Very long messages made of one repeated character no longer make the viewer or the merge slow.

**Transcripts and files for AI assistants**

- **Fix: only web and mail addresses become links.** Other addresses, such as `file:` and `javascript:`, are shown as text.
- **Fix: a message can no longer put a picture or HTML into `conversation.md`.** A picture is loaded as soon as the page is opened, which tells its owner. `<` is written as `&lt;` where it would start a tag, and text such as `a < b` stays as it is.
- **Fix: a name can no longer forge a message.** A line break in a person's name, a channel name or a file name started a new line, which could look like a message from someone else.

**Tests**

- New: extension checks 18 to 20, for the test function, saves that are not confirmed, and lost attachments (59; 32 with `PROMPT=1`).
- New: the viewer has a test in a real browser (111 checks). It puts hostile values into one field at a time, and opens the viewer in five time zones on the day the clock changes.
- New: a merge safety test (52 tests). It stops and kills a merge at many points, fills the disk at many others, and damages captures one value at a time.
- The merge test passes on Windows as well as macOS, with no check skipped. Transcripts can be written in a chosen time zone, which the tests use; what you see does not change.
- The browser tests find Chrome and Python on macOS, Windows and Linux. The extension test runs in four parts side by side, so it takes about 80 seconds instead of four minutes.
- The merge test is set up to run on every push, on Windows, macOS and Linux.
- The ignore rules cover the file names used before v1.5.0, and exported watch lists and histories.
- Docs: the license and the number of checks now agree everywhere.

## v1.5.2 - attachments come from Slack only

- **Fix: saving attachments never sends a request to another site.** A file Slack only links to, such as a Google Drive document, was requested from the site that holds it. The Slack token was not sent. Such files are now listed as `linked_only`, with the link kept in the message.
- An attachment address that redirects is not followed. The file is recorded as failed, with the reason.
- The panel says how many attachments could not be downloaded. Before, only the capture file did.
- `merge.py` only changes its version number.
- Tests: new `tests/test_attachments.mjs` (10 checks). The version before this fix fails eight of them. Tested on the mock only, not yet on real Slack.

## Docs - the risks in plain view, names and decisions

- **Decided:** the name stays, the repository will be `message-export-archive-for-slack`, the license is MIT, and a store page starts unlisted. Today's panel stays. A full-page experience (P2.15) is new on the backlog, and the getting-started flow moves up, with [notes](docs/plans/getting-started.md) to work from.
- New page `docs/RISKS.md`: how the tool reads Slack, and every known risk, in short and in detail. The README now opens with the method and the main risks.
- **Correction:** the docs said requests go to Slack only. When attachments are saved, a file Slack only links to is requested from the site that holds it, without the Slack token. Fixed in 1.5.2.
- New: `docs/store-listing.md` (draft store page and consent screen, not submitted).
- Specs updated for sharing, file formats and a simpler install. Search now has a full spec, and is not prioritized.

## v1.5.1 - the session token goes to Slack only

- **Fix: the session token goes to Slack only.** The panel could send it to any address typed in **API address override**, and to an address the Slack page had already called if it was shaped like an API address. It now accepts only `https` addresses on `slack.com` or its subdomains, or the Slack page's own origin, and checks again before every call. No real leak was seen.
- Calls that carry the token never follow a redirect.
- Settings refuses any other override and says why; the other settings are still saved. An override stored earlier that is not a Slack address is ignored.
- `merge.py` only changes its version number.
- Tests: extension check 17, in six parts (38; 29 with `PROMPT=1`).

## v1.5.0 - a new name, and files for AI assistants

- **New name: Message Export & Archive for Slack**, or Message Archive for short (panel, merge page, viewer, notifications). It was called Slack backup.
- **New file names.** Captures are `chatexport_*.json`, zips `chatexport-files_*.zip` and `chatexport-batch_*.zip`, saved in `Downloads/chat-export`. The panel is `extension/panel.js`, and the merge page opens with `Merge chat exports.command`. Formats inside the files start `chat-export-`.
- **Older files still work.** `merge.py`, the merge page and automatic merging read captures, zips and batch files with the old names, and existing archives carry on as they are. The panel imports older watch lists.
- **If you used an earlier version:** turn automatic merging off before replacing the files, then on again, and set the save folder on the merge page to `Downloads/chat-export`. In the browser, reload the extension from the same folder to keep its watch list, or press **Restore from your last merge**.
- **Two files for AI assistants.** `--markdown` (the merge page's **Write readable transcripts**, and automatic merging) also writes `archive/all-conversations.md`, every message on a line of its own with date, conversation and author, and `archive/recent-conversations.md`, the last 30 days. Both start with a table of conversations and the line each starts at. They include direct messages.
- **Fix: replies in transcripts show their date.** `conversation.md` gave replies a time only, so a reply posted days later looked like the same day.
- Docs: corrected test counts, what has been confirmed on a real workspace, and rows missing from the interactive guide. CONTRIBUTING explains where the name lives.
- New folder `docs/plans/`: specs and approaches for sharing from the viewer, file formats, less access, a simpler install, and search and saved items. The backlog starts with the order of work.
- **Two copies can run side by side.** Messages between the panel and the extension carry a tag of their own, so a copy under another name (Slack backup, for example) loaded in the same browser no longer stores this panel's data as its own.
- Tests: 9 new merge checks (48), and extension check 16, which loads a second copy beside this one (32; 23 with `PROMPT=1`).

## v1.4.1 - updates catch first replies

- **Fix: a first reply on an older message is no longer missed.** An update used to read only messages newer than the last save, and to re-check only threads it had already saved. A message saved before anyone replied was in neither group, so its first reply was never fetched. Updates now also read the days before the last save again (14 by default) and fetch every thread there that is new or has newer replies.
- The same reading catches **edits and deletions** on messages from those days. The archive keeps the earlier text and flags the deleted message, as before.
- The days are counted back from the **last save**, not from today, so a long gap between updates misses nothing in between.
- The new-message counts, the estimate and the chart leave out messages that were only read again; Previous captures shows them as **read again**. Their files are not downloaded a second time.
- The setting is now called **Re-check the N days before the last save**. 0 turns it off. If the messages-per-run limit is reached during the reading again, the run still counts as complete and the file says how far back it got.
- Capture files gain `range.since` (the last save) and `counts.reread_messages`; `range.oldest` is where reading started. `format_version` stays 1.
- An update does not reach back past the date a conversation was first saved from, when this browser's history shows it.
- Still missed: replies, edits and deletions on messages older than that, in threads with no recent activity. Raise the number of days for one run, or save the whole conversation again.
- Tests: extension check 15, in seven parts (31; 22 with `PROMPT=1`), written first and seen to fail on 1.4.0. `PORT=...` runs several at once.
- One file per update (1.3.0) is confirmed on a real workspace, merged automatically.

## Docs - file saving guide

- `docs/file-saving-guide.html`: an interactive guide to how a browser extension can save files, with the approaches compared, the limits (several measured in Chrome 159), store and Slack rules, checks to run and decisions to make. Backlog P0.4 and the new P2.8 link to it.

## v1.4.0 - readable folders, open the viewer from the panel

- **Readable folder names.** Each conversation's folder in `archive/conversations/` starts with its name: `product-launch_C0MOCK1` instead of `C0MOCK1`. The ID at the end is the only part looked up, so a renamed channel keeps one folder, which takes the new name. The first merge with this version renames existing folders by itself; nothing else in the archive changes, and a rename that is interrupted or refused is finished by a later merge.
- **Open viewer** in the panel's title bar opens `archive/viewer.html` in a new tab. `merge.py` writes its address into the extension's copy of the restore file. The Slack page is never told the address. If the browser keeps the extension from opening local files, the panel says which setting to turn on and opens it.
- **Links in `conversation.md` work.** They now start from the file's own folder, so they open in a markdown viewer and survive a renamed folder, and they handle spaces and brackets in file names. A file Slack would not hand over shows its name instead of an empty link.
- Docs: how to point an AI assistant at the archive.
- Tests: 9 new merge checks (39); extension check 14, in five parts (24; 22 with `PROMPT=1`). Opening a local file from an extension was also checked in headless Edge 159.
- `.gitignore` now covers batch files (`slackbackup-batch_*.zip`).
- Docs: the extension, updating a watch list and automatic merging are now confirmed on a real workspace (v1.2.4).

## v1.3.0 - one file and live progress for updates

- **One file per update.** **Update all since last save**, and **Save new messages** on a card, now save one zip (`slackbackup-batch_...zip`) holding every conversation's capture and attachments zip, so a browser that asks where to save asks once. Setting to turn it off.
- **Progress per conversation.** A card shows each one waiting, working (with its step and a bar), collected, saved, partial, failed or cancelled, with new messages, files and time. Never-saved conversations are asked about before the run starts, not halfway.
- **Safe by order:** nothing is recorded as saved until the one file has finished downloading. If that fails, **Save the file again** or **Discard**. Closing the tab first warns, and loses only the run: the next update collects it again.
- `merge.py`, automatic merging and the merge page read batch files; a damaged or incomplete one is kept. Versions before 1.3.0 ignore them.
- Fix: a test merge run from `/tmp` no longer overwrites the restore file in `extension/`.
- Tests: 7 new merge checks (30); extension checks 12 and 13 (19; 17 with `PROMPT=1`). Not yet tried on real Slack.

## v1.2.4 - says when the extension needs reloading

- After an update the browser runs the new panel (read from disk on every click) with the old background until the extension is reloaded, so restoring and later additions could silently not work. The panel now compares the two versions and shows "Reload the extension to finish updating", with both versions and the address to open.
- Tests: check 11. 15 checks; 14 with `PROMPT=1`.

## v1.2.3 - docked beside the page, restore says why

- **Docking:** narrowing the page body was not enough on a page that sizes parts of itself to the window (`width:100vw`): those still ran under the panel. While docked with Slack made narrower, any large part of the page still crossing into the panel's strip is capped at its container's width, checked again every 1.5 s; floating or closing the panel removes it. The mock page has such a part, and check 10 covers it.
- **Restore says why:** with an empty watch list and no restore offered, the "Back up the list" card says why (no file, the browser could not read it, no answer within 10 seconds).
- Tests: 14 checks; 13 with `PROMPT=1`.

## v1.2.1 - Watch list never blank

- The Watch list tab no longer waits for the extension to say whether a restore file exists: the list draws at once and the restore offer appears when the answer comes (5 s limit, checked again each time the tab is opened). Before, a missing answer left the tab blank for up to 20 seconds.
- A tab that fails to draw says so, with the error, instead of going blank.
- The bridge takes over from a copy an older version of the extension left in the tab, and panel and bridge use a new message format (2), so an old bridge cannot answer instead of it, or save a file twice.
- Tests: check 9, the list draws when the restore check never answers. 13 checks; 12 with `PROMPT=1`.

## v1.2.0 - one-click restore

- **Restore from your last merge.** When the watch list is empty, the Watch list tab offers to restore every archived conversation and where each left off, in one click, with no file picker. Same rules as Import JSON: adds what is missing, only moves a since-last-save point forward.
- `merge.py` writes a copy of `archive/restore-watchlist.json` into `extension/` after every merge (not for test archives under `tests/` or the temp folder), because the extension cannot read `archive/`. The service worker reads it from disk each time, so a new merge shows without reloading the extension. `.gitignore` leaves the copy out.
- Tests: `tests/test_extension.mjs` loads a temporary copy of the extension and adds check 8 (no offer without the file, the offer once it is written, one click restores): 12 checks, 11 with `PROMPT=1`.

## v1.1.0 - the extension

The capture panel runs only as an unpacked browser extension (`extension/`, Load unpacked). The DevTools Snippet and the bookmark are retired, with `make-bookmarklet.py`.

- Why: the snippet and the bookmark kept the watch list, history and since-last-save points in the page's own storage for app.slack.com, which the browser erases whenever it clears site data (for example on close). A browser set to do that lost a whole watch list.
- Storage: the panel keeps everything in the extension's own storage (`chrome.storage.local`), reached through a bridge content script. The first time it opens inside the extension it moves anything left in the page storage across.
- Saving: files go through the browser's downloads into a `slack-backup` folder inside the downloads folder, with no Save dialog unless the browser is set to ask. A download that does not finish (a cancelled Save dialog, a disk error) now stops the save with "... was not saved" and records no since-last-save point; before, a cancelled dialog went unnoticed and the next update skipped those messages.
- Early tabs: a Slack tab opened before the extension was loaded gets the storage bridge when the toolbar button is clicked, instead of quietly falling back to page storage.
- **Import JSON restores where each conversation left off**: `lastLatestTs` and the newest reply per thread, only ever moving a point forward.
- `merge.py` 1.1.0 writes `archive/restore-watchlist.json` after every merge: every archived conversation with its label, attachment choice and where it left off. Importing it rebuilds a lost watch list without saving whole histories again.
- Tests: `tests/test_extension.mjs` loads the extension into a throwaway headless Chrome against the mock (9 checks; `PROMPT=1` runs it as a browser that asks where to save, 8 checks). The merge test checks the restore file (23 checks).
- Tested on the mock only. Which folder a browser's Save dialog opens in, when it asks, is untested.

Also in this version (test workspace and fixes):

- `BACKLOG.md`: what is planned, in priority order (before publishing, real-workspace confirmation, easier install, bigger ideas). The README is rewritten as the project's front page and links to it.
- Test workspace: the mock now serves Fernwood Labs, a fictional company with 16 people, 3 bots and 10 conversations of every kind. The workspace contains threads, broadcasts, reactions, mentions, code, lists, other languages, link previews, bot alerts, Slack's notices, edits, a deleted message with replies, and real pictures, PDFs and snippets. The conversations are plain text files in `tests/workspace/`.
- `tests/test_merge.py`: a merge test against frozen captures made by the real snippet (three rounds: full saves, since last save after edits and a late thread reply, a full save that flags a deletion), compared with `tests/expected/`. `tests/make_captures.mjs` makes the captures again.
- Fixed: the viewer drew bot messages as a tall empty box (the App label shared a class name with the page layout).
- Fixed: transcripts showed user-group mentions as "@subteam" instead of the group's name.
- Test workspace, larger: 17 conversations and about 1,000 messages. New: a channel shared with another company (people with their own team), an archived channel, a DM with yourself, a DM with Slackbot, a second group DM with a guest, app messages with Block Kit layout (header, context, buttons), an incoming webhook with its own name and icon, forwarded messages, `/me` actions, pins, right-to-left text, a thread of 230 replies (two pages), a CSV, a file hidden by the plan limit and a Google Drive file. The merge test has 22 checks (was 16).
- Known gaps the test workspace shows, not fixed yet: link previews and bot attachment details (alert titles, fields) appear in neither the viewer nor the transcripts.

## v1.0.0

First complete version. It was not published.

- Capture panel for app.slack.com, run as a DevTools Snippet or a bookmark: save a conversation (channel, DM, group DM) or one thread, by date range, since the last save or everything; estimate first; pacing with random variation, Slack's slow-down signals honoured; per-run and per-day limits shared across tabs; cancel and resume with checkpoints.
- **Find a conversation** over the conversations you are in, for group DMs and DMs whose address has no ID; paste a message or thread link.
- Attachments: details only, images or all files, saved as one zip per capture with `README.txt` and `manifest.json` inside.
- Watch list as collapsible cards with per-item save, open in Slack, remove with Undo, and **Update all since last save** with a plain explanation of what it will do.
- Conversations tab: everything saved or scanned from this browser, with filters, **+ Watch**, and opening a conversation in Slack without reloading the page.
- History tab with run cards, file paths and commands to copy, and a 14-day chart of Slack calls.
- Panel floating or docked on the right (Slack made narrower, or on top of Slack), with a draggable width.
- `merge.py`: one archive, no duplicates, edits kept as versions, possibly deleted messages flagged, names and run history, optional markdown, `--move`.
- Offline viewer with two pages behind a left nav: Insights (filters, activity, heatmap, people, threads, coverage) and Messages, a full-height chat-style reader with a Details rail (facts, messages by month, people, biggest threads, latest files): conversations grouped by kind, a header with counts and month jump, messages grouped by person, emoji, file cards, reaction chips, thread bars, quiet Slack notices and picture previews.
- `merge.py` reads subfolders of the save folder, keeps a capture until its zip has arrived, adds late attachments on the next merge, and lets one merge at a time write to the archive.
- `auto_merge.py` (macOS): a background job that merges new captures once their download finishes and shows a notification; **Automatic merging on or off.command** turns it on and off.
- `merge_ui.py`: a local merge page (127.0.0.1 only, random key) that lists waiting captures (subfolders included), merges with or without deleting merged files, shows what each capture added and opens the viewer; `Merge Slack backups.command` opens it on macOS with a double-click.
- `make-bookmarklet.py`, and a mock Slack for testing.

Tested on the mock only: docking with Slack made narrower, opening a conversation in the same tab, the bookmark.
