# Message Archive - screens

What each screen of the capture panel and the archive viewer shows and does. Behaviour behind the buttons is in [SPEC.md](SPEC.md); step-by-step use is in [USAGE.md](USAGE.md).

## Design rules

- **Light mode only**, plain system fonts, one accent blue. The panel uses its own shadow root, so Slack's styles do not reach it and its styles do not reach Slack.
- **Labels above values** inside narrow cards (no left label column), so the panel works from about 320px wide.
- **Anything pressable looks pressable**: buttons are bordered, collapsible rows show a caret and a hover background, names that open something are blue and bold.
- **Say what will happen before it happens**: every run that calls Slack shows an estimate or a summary first, except **Save thread**, which starts at once, and the Watch list tab says that an update saves no file for a conversation with nothing new, once the archive has its last save.
- **Messages carry their own action**: the message strip at the top of a tab can hold one button (Undo after Remove, Open in a new tab when Slack does not switch, Get the rest after a save that the message limit stopped).
- **No sideways scrolling**: tables became cards wherever the panel is narrow.

## The panel

### Frame

- **Title bar**: tool name, version pill, **Open viewer ↗** (opens the archive in a new tab; only in the extension), **⇥ / ⇱** (dock on the right / float), **-** (minimise), **x** (hide). Dragging the title bar moves the floating panel.
- **Docked**: full height on the right edge. A 6px grip on its left edge sets the width (320px up to the window width less 360px). Depending on Settings, Slack is made narrower beside it or the panel sits on top of Slack.
- **The first question**: the only thing on the panel until it is answered. **I understand, and I am allowed to save these conversations** opens the panel, **Not now** removes it. The line under them says "Nothing has been read yet." After **Forget all local data** the question is back, and the line says that the data was forgotten, here or in another tab, and that saved files stay. It also says when the old copy in the page's storage could not be cleared.
- **Status line**: who is signed in to which workspace, or **Not connected**, with **Test connection**, and a bar of the requests to Slack today against the daily limit.
- **Tabs**: Save, Watch list, Conversations, History, Settings.
- **Banners** at the top of any tab: an unfinished capture (Resume, Save what was collected, Discard), a capture running in another tab (an unfinished capture is not offered while that tab works on it), and short messages with **OK** and an optional action. A button that another tab's save holds back says why, such as "Another Slack tab is saving #general now. Wait until it is done." A tab whose offer of an unfinished save is out of date says that another tab has worked on it since, and shows what that tab left. When that tab has finished or discarded it, the panel says so and offers nothing.
- **Reload the extension to finish updating**: a note under the status line while the browser still runs another version of the extension than the panel's.
- **Whose are these?**, on the Save and Watch list tabs: data from a version before 1.5.4, with a tick for each conversation and for an unfinished save. **The ticked ones are mine here** takes those over, **None of them** takes none. The rest are offered again in another workspace.
- **The extension was reloaded or updated**: takes the place of the tabs in a panel that lost its extension, and lists what it still holds. **Save to the downloads folder** saves that as an ordinary download, which does not count as saved. **Close this panel** asks first when something would be lost.

### Save tab

- **What to save**: the conversation open in Slack (or the one picked with **Find a conversation**, with **Use the open conversation instead**), **Just the open thread** when a thread is open, and **Or paste a Slack message or thread link** with **Paste** and **Clear**. **Find a conversation** opens a search box over the conversations you are in, with **Reload**. While the link box holds something that is not a link to a Slack message or conversation, a red note says so in place of a conversation, and the save button is off.
- **Date range**: Since last save, From / to with quick ranges (7, 30, 90 days, 1 year), Everything. **Not saved yet** lists each gap with **Save this**.
- **Options**: thread replies on or off; attachments details only, images, or all files.
- **Scan and estimate**, then the **Estimate** card: messages, threads, threads to re-check, files and their size, calls and minutes, how many earlier messages were read again, and a messages-per-day chart with hover counts. **Continue**, **Save without threads**, **Cancel**.
- **Running / Last run**: progress by phase with counts, **Cancel** (then Save what was collected, Keep to resume later, Discard), and the result.
- **The result message** names the file, and says how many threads are without their replies, how many attachments are missing, and whether another try will come. It also says when an attachment that was missing is no longer available in Slack. After a save that the message limit stopped it has **Get the rest**, unless earlier saves already cover the older part.
- **Add to watch list** (shows **On watch list** when it already is).

### Watch list tab

- **Update all since last save** with a one-line summary and **What to expect**, a disclosure listing starting points, the days read again, thread re-checks and what is missed, never-saved conversations, the least number of calls and time against calls left today, when it stops, what to do afterwards, and that starting points belong to this browser profile. **Stop after this one** while a round runs.
- **Not in your archive**, on the Watch list tab: saved periods that the last merge did not have. **Save them again with the next update**, or **They are fine**.
- **Update card**, at the top of the Watch list and Save tabs during an update and until dismissed: overall count and bar, one row per conversation (icon and word for its state, current step with a bar, then new messages, files and time, or that no file was saved), in how many conversations nothing was new, the file names once saved (a large update is more than one file), and **Stop after this one** / **Cancel this one and stop**, **Save the file again** / **Discard** after a failed save, or **Dismiss**. A conversation that such a failed save cut short stays marked as partial, with a note that the next update gets the rest.
- **Expand all / Collapse all**.
- **One card per conversation**. Closed: caret, name, type and newest saved message, a files tag (Details, Images, All files). Open: Saved up to, Last run and result, Saved so far, Slack ID; when an update last found nothing new, until the next file is saved; **Not saved**, **Without their replies** and **Not downloaded** with **Get them**, when something is missing; **Files to save with updates**; **Save new messages** (or **Save whole history**), **Open in Slack**, **New tab ↗**, **Remove**. Cards stay open while the panel redraws during a run.
- A line when saved conversations are not on the list, with **Show in Conversations**.
- **Restore from your last merge** (only while the list is empty and `merge.py` has written `extension/restore-watchlist.json`): one button restores every archived conversation and where each left off.
- **Back up the list**: **Export JSON** and **Import JSON**. Import also takes `archive/restore-watchlist.json`, which `merge.py` writes after every merge, and restores where each conversation left off (only moving a point forward).

### Conversations tab

- A filter box (name or ID) and chips: All, Channels, DMs, Group DMs, Not watched.
- One row per conversation: the name as a blue link (opens it in Slack in this tab), type, number of runs, the last run and how it ended if not complete, the newest saved message; **↗** (new tab); **+ Watch** or a **Watched** tag.
- **Add the N saved conversations not on the watch list**.

### History tab

- **Requests to Slack, last 14 days**: a bar per day with the daily limit line.
- **Runs**: one card per run with status, conversation, when, range, duration and counts as chips (also attachments not downloaded, and those not tried again), and **Files saved to your computer**: each file with **Copy path**, plus **Copy all paths**, **Copy merge command** and, on macOS, **Copy Finder command**.
- **Your exports**: watch-list, history and **Export everything** files with Copy path. **Export history JSON**.

### Settings tab

- **Pacing and limits**: pause, variation, per-run and per-day limits, file size caps, thread re-check window, confirm threshold. **Save settings**, **Restore defaults** (keeps the panel position and folders). Pointing at either size field shows "At most 1,000."; a larger number is set to 1,000, and the message after saving says so.
- **Connection**: workspace and API address in use, **API address override** (Slack addresses only; anything else is refused with a message), **Browser downloads folder** (the extension saves into its `chat-export` subfolder) and **Tool folder** (used only for copied paths and commands), send cookies, attachments as one zip per capture, watch-list updates as one zip. A note that the session token is never saved.
- **Local data**: **Export everything**, **Import everything** (asks before it replaces anything) and **Forget all local data**. Forgetting asks first, and names what goes and what stays. Import and Forget are refused with a message while a save or an update runs in any tab; Forget also while this tab holds an update that is not saved.
- **Panel**: Position (Floating; Docked, Slack made narrower; Docked, on top of Slack), the current docked width, and **Unload panel**.

## The merge page (`merge_ui.py`)

One local page in the same light style, top to bottom:

- **Title bar**: name and **Stop**.
- **Folders**: Save folder and Archive folder (labels above the boxes), **Look again**, **Show save folder**. Both are remembered.
- **Waiting to merge**: a one-line count ("4 captures from 2 conversations"), then a table: conversation (bold) with the file name under it, when it was saved and how (since last save, date range, everything), the first and last message, messages, replies, and a zip tag (green, or red "zip missing"). Status other than complete shows as an amber tag. Captures in subfolders show their folder before the file name. Folded below: Already merged, still in the save folder; Zips without their capture file; Files that could not be read.
- **Merge**: two ticks with a plain explanation each (Write readable transcripts, which also writes the two files for AI assistants; Delete files from the save folder once they are merged), a sentence on why merging again is safe, and the **Merge N captures** button. The result: a green note (how many merged, how many added nothing new, how many files were deleted, how many captures were kept because their zip has not arrived), an amber note when the extension is newer than the merge scripts, a table of new, edited, already had and files per capture, and the full merge output folded.
- **Files for AI assistants** (once the archive holds a conversation): what goes into `all-conversations.md` and `recent-conversations.md`. A tick to leave out all direct messages and group messages, the number of recent days, and a folded list of the conversations with a tick each. Two conversations with the same name show their Slack ID. **Save choice** says whether the two files were written again. A change that is not saved yet shows "Not saved yet."
- **Archive**: conversations and captures held, **Open the viewer**, **Show archive folder**.
- After **Stop**, the page says it has stopped and can be closed.

## Automatic merging (`auto_merge.py`, macOS)

No page. **Automatic merging on or off.command** opens a Terminal window that says whether it is now on or off, the folders, and the last result. Each merge that changes something shows one Mac notification titled Message Archive, such as "2 captures merged, 37 new messages (team-a, team-b)." or "1 kept until its zip arrives."

## The viewer (`archive/viewer.html`)

One offline page built by `merge.py`, light mode, with two pages chosen from a left nav. Every chart has hover values; Activity over time and Coverage and captures also have a table.

- **Filters** in one row above both pages (conversations, dates with presets, person, text); they apply to both.
- **Possibly deleted messages**, at the end of that row: **Show and mark** (the default) or **Hide**, remembered by the browser. With **Hide**, those messages leave every chart, count, list and share, a note says how many are hidden with a **Show them** button (**Show it** for one), and a thread whose first message is hidden keeps its replies under "(first message possibly deleted in Slack, hidden)".
- **Totals**: conversations, messages, replies, threads, people, files saved, date span.
- **Activity over time**: stacked bars per week or month by conversation (top 7 plus Other); click a bar to zoom, click a legend item to hide a conversation, **Show as a table**.
- **When people post**: weekday by hour heatmap.
- **Most active people** (click to filter), **Biggest threads** (click to read) and **Conversations** (messages, replies and latest date of each; click to read).
- **Coverage and captures**: per conversation, the periods saved in full as bars (none where that is not known; a save without thread replies has its bar too, which the card says) and each run as a dot; a table of all runs linking each run's capture file, attachments folder, transcript and merged messages.
- **Pages**: a left nav with **Insights** (everything above) and **Messages** (with its message count), and the archive's totals and build time at the bottom. Below 1000px the nav shrinks to icons.
- **Messages**: full height, three columns. Left: conversations grouped into Channels and Direct messages (type icon, date span, count). Middle: a header (name, type, Filtered tag, date span and count on the left; **Jump to a month**, **Newest ↓**, **Open all threads** / **Close all threads**, **Share**, **Details** on the right) and the transcript, laid out month, day, then person: sticky month headings, sticky day pills, initials on one colour per person, messages grouped by person, mentions as tags, emoji, quoted lines with a rule, app content, link previews and forwarded messages with a rule at their left (heading, title, text, fields, footer, and buttons drawn with dashed edges as not usable), file cards, reaction chips, thread bars (who replied, how many, last reply) with **Share thread** beside each, that open a framed reply list, and Slack notices as one quiet line, with what is attached to them below. Right: **Details**, with labels above values: About, Messages by month (bars to click), People (rows to click to filter), Biggest threads and Latest files (rows to click to go there). Pictures enlarge, step with the arrow keys and close with Esc.
- **Names and marks**: a message of someone the archive proves to be from another company carries a **From another company** tag beside the time (on the first of a run of messages). The direct message with yourself is listed as **Notes to yourself**, with your name. A file that Slack no longer hands over has a card titled **File deleted in Slack**, **File hidden by the storage limit of the Slack plan** or **File with no name**, which is a link only where there is an address.
- **The Share window** opens from **Share** in the header or **Share thread** beside a thread, over the page; **×** or Esc closes it. From top to bottom: the title (**Share this conversation** or **Share this thread**); what will go out in words (name, messages, dates, people, the filters that are on, what is left out, the time zone), and a note when possibly deleted messages are included; **Which messages**, only with a person or text filter on (matching messages with their whole threads, which for one thread reads **The whole thread**, or **Only the matching messages**); **Dates**, only with dates set (a tick to include whole threads, also outside them); **Include** (**File names, and saved pictures in print**, on; **Reactions**, off; **Join, rename and other notices from Slack**, off; **Messages possibly deleted in Slack**, as the setting beside the filters has it); a caution for anything but a public channel; a line on what the other formats are for; a preview of the first messages; and **Copy**, **Save as Markdown** (a text file), **Print or save as PDF**, **Save as CSV** (a table for a spreadsheet), **Save as web page** (one file to send and read) and **Save as JSON** (for other programs), with a line beside them that says what happened. The buttons are off when there is nothing to share. Above 2,000 messages, printing wants a second press. When the browser refuses to copy, the preview shows all of the text, selected.
