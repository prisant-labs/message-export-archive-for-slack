# Backlog

What is planned, in priority order. Each item says why it matters and roughly how big it is (S: an hour or two, M: a day or so, L: several days). Done items move to [CHANGELOG.md](CHANGELOG.md).

## Next up

The order of work. The numbers below are names, not ranks: an item keeps its number when the order changes.

| Order | Item | What it is | Size | Waits on |
|---|---|---|---|---|
| 1 | P1.41 | Look by hand at what a test cannot see: pasting, spreadsheets, the print window | S | Nothing |
| 2 | P2.14 | A guided getting-started flow, worked out together before anything is built. [Notes](docs/plans/getting-started.md) | Not sized | A working session |
| 3 | P2.15 | A full-page experience, whatever the panel looks like. No spec yet | Not sized | Agreement on what the page is for |
| 4 | P2.8, then P2.7 | A simpler install, then a store page. [Approach](docs/plans/simpler-install.md) | L | Seven browser checks for P2.8; P0.1 and P0.4 for P2.7 |

P0.1 and P0.4 can move at any time, since they are questions for other people. Everything else waits its turn. P3.4 (search) has a full spec and is deliberately not in this list. P2.13 (a new panel design) is set aside: today's panel stays.

## How the sections are grouped

First what must be true before anyone else runs the tool, then what makes it trustworthy on real workspaces, then what makes it easier to install and use, then bigger ideas.

## P0 - Before it is published

Nothing here is code-heavy, but each one can stop a release.

| # | Item | Why | Size |
|---|---|---|---|
| P0.1 | **Clear the name for use.** Chosen: Message Export & Archive for Slack, short form Message Archive, in a repository called `message-export-archive-for-slack`. A web search found no store listing with the full name, but "Message Archive" on its own is already the name of an iPhone app; several similar tools exist (Exporter for Slack, Slack Channel Exporter), and "/archive for Slack" archives channels rather than messages. Slack's [Marketplace guidelines](https://docs.slack.dev/slack-marketplace/slack-marketplace-app-guidelines-and-requirements) prefer the "something for Slack" form, but only for Marketplace apps, and they list tools that export or back up messages as unsuitable for the Marketplace. Its [brand terms](https://slack.com/terms-of-service/slack-brand) do not mention the form, say most uses of the name need a license, rule out domains and trademark applications containing "slack", and ask for a trademark notice. Still to do: ask Slack or a lawyer whether the title is fine for an unofficial extension, add the notice, and check trademark registers. | A listing can be taken down over a name, and changing it after release is harder. | S |
| P0.4 | **Read Slack's current Terms of Service and API Terms** for what they say about automated access from a signed-in browser session, and adjust the README's Responsible use section to match. First reading is in [docs/file-saving-guide.html](docs/file-saving-guide.html#rules): the API terms and developer policy restrict bulk export and unpublished APIs, and don't say whether an extension in a signed-in tab is covered. Still needs an answer from Slack or a lawyer. | The tool reuses the page's own session instead of a Slack app token. Users deserve a plain statement of what that means. | S |
| P0.7 | **Scan for anything private** before every push: names, employer, real workspace IDs, real paths. Repeat on `tests/fixtures/` and `tests/expected/`. | The fixtures are generated; a scan once is not a guarantee for later changes. | S |

## P1 - Trustworthy on real workspaces

| # | Item | Why | Size |
|---|---|---|---|
| P1.1 | **Confirm the five open questions** in [docs/SPEC.md](docs/SPEC.md#open-questions-that-need-real-world-reports-): pacing on a very large channel, docking (the thread pane and minimising), opening a conversation in the same tab, **Open viewer** with reading earlier days again, and Enterprise Grid. Update USAGE.md's confirmed list, the user guide ticks and the README Status line as each is confirmed. | These are proven on the mock only, or not at all. | M, spread over time |
| P1.4 | **Skip the file when nothing is new.** A since-last-save run always writes a capture, because the days before the last save are read again. This was built for 1.8.0 and taken out before the release. It is not enough that an update reads the same as the last save did: the archive must have that save whole, and nothing since may have brought back an old text or taken a mark away. Two reviews found nine orders of events in which a change could stay away, most of them rare. Next time the merge has to say, for each conversation, that the last save is whole in the archive and that no other save overlapped it, also after the archive was replaced or restored. The code and its 23 checks are in the history of 1.8.0 (6a31ee2). | **Update all** on a quiet day saves a zip with nothing new in it. | M |
| P1.5 | **Compare fresh captures with the committed ones in CI.** Run `tests/make_captures.mjs` there, merge its output, and compare the messages of each conversation with those of the committed captures. A comparison file by file cannot work: the committed captures keep old names and fields on purpose. | Every suite runs in CI, so a broken save is found. A capture that changes shape without breaking a check is not. | M |
| P1.41 | **Look by hand at what a test cannot see.** Paste a shared conversation into Google Docs, Gmail, Word and Slack. Open a shared CSV in Excel, Numbers and Google Sheets: accents, every `message_id` whole, and a message that starts with `=1+1` shown as text. Press **Print or save as PDF** and look at the browser's own print window. | The tests read what the viewer puts on the clipboard and into the files, not what another program makes of it. | S |
| P1.42 | **Small known faults,** listed [below](#small-known-faults-p142). | Each is rare or small, and none loses a message. | S each |

### Small known faults (P1.42)

Found by the reviews of 1.8.0. Most are older than that version.

**Viewer and transcripts**

- The month counts in the reader include replies that were also sent to the channel. With a filter on they can be higher than the count in the header.
- An old mention of a person missing from the names shows the ID, also when Slack sent a label with it.
- Text in a message can imitate the heading of another message in a transcript or a Markdown share. The formatted copy, the print and the web page are not affected.
- Printing more than about 100,000 messages at once does not finish.
- The Share window does not say when the archive has a gap in the period that is shared.

**Merge**

- `recent-conversations.md` leaves out the earlier message that a recent reply answers, when that reply was also sent to the channel.
- A reply that was sent to the channel only after the first save can miss its mark as possibly deleted in one order of merging.
- Marks that are missing or wrong because an earlier version merged the saves in another order, or for another person, stay as they are.
- A thread that was left out of a save stays in the restore file after all its replies were deleted.
- If version 1.5.2 merged a message whose list of files is malformed, later captures of that conversation are skipped. They stay in the save folder. Slack is not known to send such a message.
- A conversation folder that was deleted by hand comes back when the archive rebuilds a damaged record, because `raw/` still holds its captures.
- After a rebuild, two captures that ended in the same second can give a count of earlier versions that is too high.
- On a Mac, automatic merging may not notice a file that lands in a folder inside the save folder. It then merges at its next half-hourly run. Not tried on a Mac.
- A message that holds nothing but a block of an unknown kind looks empty in the viewer and in `conversation.md`. The files for AI assistants and a share say that something is not shown.
- A file that version 1.5.2 copied only in part counts as saved, when the original is no longer in the save folder.
- A merge without readable transcripts adds file links to the archive, but not to a `conversation.md` that is there already.
- "Leave out all direct messages" knows a group message by the kind the capture gives. A file made up to call one a channel is believed.

**Panel**

- **Find** finds a direct message by a person's name only when the panel has seen that name before.
- A person whom Slack cannot name is asked for once more in every later save.
- Whole files are held in memory, so a save near 1,000 MB may run out of it. This was not measured.
- **Get the rest** is not offered when an older save without attachments covers the older part.
- The list of attachments that could not be downloaded is not in the restore file that the merge writes. On a new computer they are not tried again. **Export everything** in the panel has the list.
- After the panel said that a try was the last, it can ask once more: for a thread that is still active, or after **Resume**.
- After a stop, a save of a single thread and the reading of a long history go on from a place that Slack gave. If Slack no longer accepts that place, **Resume** fails each time, and only **Save what was collected** or **Discard** helps. A long thread inside a save of a conversation is read from its start instead.
- With a browser that asks where to save, a person can give a zip of attachments another name. The capture file records that name, and the merge leaves the zip alone.
- **Save what was collected** after a file that a limit cut short counts a second try for each missing thread and attachment.
- When the file of an update could not be saved, saving it again does not wait for a save in another Slack tab. Waiting could lose it.

**Tests**
- `tests/test_extension.mjs` still gives the panel a fixed time in about thirty places, between 0.3 and 2.5 seconds. On a computer that is fully busy with other work, a check can fail for that reason alone. Run the part again by itself before you look for a fault.

## P2 - Easier to install and use

| # | Item | Why | Size |
|---|---|---|---|
| P2.1 | **Try the browser's side panel instead of docking.** The extension (v1.1.0) opens the panel in the page, floating or docked on the right. The browser's own side panel (`chrome.sidePanel`) would leave Slack's layout untouched, but the panel would then run outside the Slack page and need another way to reach the session. | Docking with Slack made narrower restyles Slack's page, so a change on Slack's side can break it. | M |
| P2.8 | **Save into a folder the person picks, and merge inside the extension.** No Save dialogs, Python or background job. Guide: [docs/file-saving-guide.html](docs/file-saving-guide.html), with the approaches compared, the limits and the seven checks (T1 to T7) to pass first. A small test extension and [a one-page checklist](tests/folder-checks/CHECKLIST.md) take a person through them in about 20 minutes for each browser. Chrome and Edge only. | The simplest setup for other people: install, pick a folder. Approach: [simpler install](docs/plans/simpler-install.md), track A. | L |
| P2.2 | **Automatic merging on Windows and Linux.** `auto_merge.py` is macOS only (a LaunchAgent). Windows: Task Scheduler; Linux: a systemd user path unit. | Half the potential users cannot use the hands-off flow. | M |
| P2.3 | **One-step install for the merge side:** a `pipx`-installable package or a single download, so people do not need to clone a repository. | Python standard library only, so packaging is light. | M |
| P2.4 | **Put the screen recording in the README.** A script records capture, merge, the viewer and sharing on the test workspace, so no real data appears. What is left is to look at it and decide whether it goes in. | People decide in seconds whether a tool is for them. | S |
| P2.5 | **An Update command** that runs the merge and extension tests and reminds the person to reload the extension. Since 1.8.0 the merge says when the extension is newer than the merge scripts. | The pieces are updated by hand, one by one. | S |
| P2.6 | **A self-testing local updater.** Once a day the automatic-merge job checks GitHub releases, verifies the checksum, sets the current version aside, installs, runs the merge test and restores the old version if it fails. A release that changes the archive format copies and converts the archive first. Needs releases on GitHub, which exist since 1.7.0. | The local files update without the person doing anything, and never stay half-installed. | M |
| P2.7 | **A public Chrome Web Store listing** for the extension, opened first as an unlisted page, the only way the in-Slack part updates itself: Slack's page rules block a loader bookmark, and Chrome blocks off-store installs outside managed Chrome. Waits on P0.1 and P0.4. The package, the icon, the pictures and the words are ready in [docs/store-listing.md](docs/store-listing.md). | People always run the current capture code. Approach: [simpler install](docs/plans/simpler-install.md), track B. | M |
| P2.11 | **Export many conversations at once, as a zip with their attachments,** from the merge page. When someone needs it. Spec: [a zip with attachments](docs/plans/file-formats.md). | A full handover needs the files too, and the viewer can only share one conversation without them. | M |
| P2.13 | **A new design for the panel. Set aside: today's panel stays.** The three designs tried so far (Focus, Library, Full page) were not chosen, and others will be explored later. | Saving the conversation you are reading takes a form, an estimate and then the save. | Not sized |
| P2.14 | **A guided getting-started flow.** Takes a new person from installing to reading their first saved conversation. The direction is the version that installs from a folder, shown with today's panel. The first prototype was not clear or useful enough, so agree what it should be first. What was wrong with it, and what to settle: [notes](docs/plans/getting-started.md). | Setup has several steps outside the tool, and today only the written guide covers them. | Not sized |
| P2.15 | **A full-page experience.** A page in its own tab, whatever happens to the panel's design. To settle first: what it is for (the watch list and history, reading the archive, or both), and how it relates to the viewer, which is already a full page but is a file made by the merge. Two limits: a page in its own tab cannot use the Slack session, so saving still needs a Slack tab open; and it cannot show the archive by itself until the extension can read a folder (P2.8). | The panel is narrow for managing many conversations. | Not sized |

## P3 - Bigger ideas

| # | Item | Why | Size |
|---|---|---|---|
| P3.1 | **Other chat tools (Microsoft Teams, Google Chat, Discord).** Start with a source-neutral capture format (a `format_version` 2 with a `source` field) and per-source readers in `merge.py`, so the archive and viewer are shared. Each source needs its own capture side and its own terms check. | The archive and viewer are the reusable part. The name says Slack, so another source would be a separate extension with a matching name (Message Export & Archive for Microsoft Teams, for example), built from the same code and saving into the same archive. | L per source |
| P3.2 | **Things Slack keeps outside messages:** canvases, lists, huddle notes. Currently non-goals in the spec. | Asked for by some teams, but each has its own API and format. | L |
| P3.3 | **Encrypted archive option.** The archive is plain files today. | For people who keep sensitive conversations. | M |
| P3.4 | **Save search results, and keep a search up to date.** Search from the panel, tick messages, keep them in the same archive. Save the search, and press a button later to find what is new. Saved items may work as a search for `is:saved`. **Specified, not prioritized.** Spec: [search and saved items](docs/plans/search-and-saved.md). | Keeps the messages that matter without saving whole conversations. Adds requests to Slack, so it comes last. | L |
| P3.5 | **Hide sensitive details in the files for AI assistants.** Emails, phone numbers, links and names. **Not prioritized:** a lot of effort, and automatic hiding always misses some. Leaving out whole conversations, which the merge page offers, is the simpler protection. | Some people will want it before sharing files with an assistant. | M |

## Not planned

- Scheduled or background capture runs. Every capture starts with a click.
- Workspace-wide capture: every channel, the member directory, or every result of a search at once.
- Anything meant to make automated access look human.
