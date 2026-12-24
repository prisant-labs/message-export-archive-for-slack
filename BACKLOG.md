# Backlog

What is planned, in priority order. Each item says why it matters and roughly how big it is (S: an hour or two, M: a day or so, L: several days). Done items move to [CHANGELOG.md](CHANGELOG.md).

## Next up

The order of work. The numbers below are names, not ranks: an item keeps its number when the order changes.

| Order | Item | What it is | Size | Waits on |
|---|---|---|---|---|
| 1 | P0.5 | Put the folder under version control, on this computer only. Nothing can be undone safely until then | S | Nothing |
| 2 | **P2.10** | **Share one conversation from the viewer. Must-have.** [Spec](docs/plans/share-from-viewer.md) | M | Nothing |
| 3 | P2.14 | A guided getting-started flow, worked out together before anything is built. [Notes](docs/plans/getting-started.md) | Not sized | A working session |
| 4 | P2.11 | Export as CSV, a web page and JSON. [Spec](docs/plans/file-formats.md) | S | P2.10 |
| 5 | P2.12 | Ask for less access. [Plan](docs/plans/less-access.md) | S | Nothing |
| 6 | P1.9 | Correct starting point after a partial save (bug) | S | Nothing |
| 7 | P2.15 | A full-page experience, whatever the panel looks like. No spec yet | Not sized | Agreement on what the page is for |
| 8 | P2.8, then P2.7 | A simpler install, then a store page. [Approach](docs/plans/simpler-install.md) | L | Seven browser checks for P2.8; P0.1, P0.4, P0.9 and P2.12 for P2.7 |

P1.2 (link previews and app messages) is worth doing alongside P2.10 and P2.11, because shared conversations show the same gaps. P0.1 and P0.4 can move at any time, since they are questions for other people. Everything else waits its turn. P3.4 (search) has a full spec and is deliberately not in this list. P2.13 (a new panel design) is set aside: today's panel stays.

## How the sections are grouped

First what must be true before anyone else runs the tool, then what makes it trustworthy on real workspaces, then what makes it easier to install and use, then bigger ideas.

## P0 - Before it is published

Nothing here is code-heavy, but each one can stop a release.

| # | Item | Why | Size |
|---|---|---|---|
| P0.1 | **Clear the name for use.** Chosen: Message Export & Archive for Slack, short form Message Archive, in a repository called `message-export-archive-for-slack`. A web search found no store listing with the full name, but "Message Archive" on its own is already the name of an iPhone app; several similar tools exist (Exporter for Slack, Slack Channel Exporter), and "/archive for Slack" archives channels rather than messages. Slack's [Marketplace guidelines](https://docs.slack.dev/slack-marketplace/slack-marketplace-app-guidelines-and-requirements) prefer the "something for Slack" form, but only for Marketplace apps, and they list tools that export or back up messages as unsuitable for the Marketplace. Its [brand terms](https://slack.com/terms-of-service/slack-brand) do not mention the form, say most uses of the name need a license, rule out domains and trademark applications containing "slack", and ask for a trademark notice. Still to do: ask Slack or a lawyer whether the title is fine for an unofficial extension, add the notice, and check trademark registers. | A listing can be taken down over a name, and changing it after release is harder. | S |
| P0.4 | **Read Slack's current Terms of Service and API Terms** for what they say about automated access from a signed-in browser session, and adjust the README's Responsible use section to match. First reading is in [docs/file-saving-guide.html](docs/file-saving-guide.html#rules): the API terms and developer policy restrict bulk export and unpublished APIs, and don't say whether an extension in a signed-in tab is covered. Still needs an answer from Slack or a lawyer. | The tool reuses the page's own session instead of a Slack app token. Users deserve a plain statement of what that means. | S |
| P0.5 | **Make it a repository.** `git init` and a first commit. `.gitignore` is ready. Doing this on your own computer publishes nothing; the checks above apply before the first push. | Nothing is under version control yet, so a build that goes wrong cannot be undone. | S |
| P0.6 | **CI that runs `python3 tests/test_merge.py`** on every push (Python only, no browser needed). | Keeps the merge and viewer from regressing once others contribute. | S |
| P0.7 | **Last scan for anything private** before the first push: names, employer, real workspace IDs, real paths. Repeat on `tests/fixtures/` and `tests/expected/`. | The fixtures are generated; a scan once is not a guarantee for later changes. | S |
| P0.8 | **Issue templates:** "Report from a real workspace" (what worked, what did not, Slack plan, Enterprise Grid or not) and "Bug". | Most open questions can only be answered by other people's workspaces. | S |
| P0.9 | **Say how it works, and the risk, everywhere someone might install it.** Written: the top of the README, [docs/RISKS.md](docs/RISKS.md), and draft words for the store page and a consent screen in [docs/store-listing.md](docs/store-listing.md). Still to do: build the consent screen (shown before the first request to Slack), and write the privacy policy. | People should know the method and the risk before they install, and Chrome requires consent inside the extension. | M |

## P1 - Trustworthy on real workspaces

| # | Item | Why | Size |
|---|---|---|---|
| P1.1 | **Confirm the five open questions** in [docs/SPEC.md](docs/SPEC.md#open-questions-that-need-real-world-reports-): pacing on a very large channel, docking (the thread pane and minimising), opening a conversation in the same tab, **Open viewer** with reading earlier days again, and Enterprise Grid. Update USAGE.md's confirmed list, the user guide ticks and the README Status line as each is confirmed. | These are proven on the mock only, or not at all. | M, spread over time |
| P1.2 | **Show link previews and bot attachment details** (alert titles, fields, colours) in the viewer and the markdown transcripts. The test workspace already contains both; add expected output to `tests/expected/`. | Captured but invisible: an incident channel reads as empty bot lines. | M |
| P1.3 | **Bug: the zip can carry a channel's old name after a rename.** The zip name comes from the panel's names cache, the capture file from the API. Take both from the same fresh `conversations.info`. Add a rename to the mock's advance step and assert the names match. | Confusing file names; `merge.py` is unaffected. | S |
| P1.4 | **Skip the file when nothing is new.** A since-last-save run always writes a capture, because the days before the last save are read again. Write nothing (and say so) when no message is new, edited or gone and no thread changed. | **Update all** on a quiet day saves a zip with nothing new in it. | S |
| P1.6 | **Show forwarded messages and app layouts.** A forwarded message's copy of the original, and an app's header, context line and buttons, are saved but appear in neither the viewer nor the transcripts (see `#support` and `#eng-reviews` in the test workspace). Fold into P1.2's renderer. | A forward reads as "Forwarding so everyone sees it:" followed by nothing. | S, with P1.2 |
| P1.8 | **Small display gaps the test workspace shows:** a file hidden by the plan limit shows only its ID in transcripts, with no reason; people from another company are not marked as such in the names list (their team ID is not kept); the DM with yourself is labelled "DM with Sam" rather than as notes to yourself. | Each is minor, but each is visible in a real archive. | S each |
| P1.5 | **Panel and extension tests in CI.** Run `tests/make_captures.mjs` in CI (Node and headless Chrome) and compare its output with the committed captures, ignoring run IDs and times; run `tests/test_extension.mjs` (both modes) there too. | Today only `merge.py` and the viewer data are guarded; a panel change can break captures silently. | M |
| P1.9 | **Bug: a partial save sets the wrong starting point.** `write_restore()` in `merge.py` uses the newest saved message, even when only one thread was saved. Take it only from complete captures of the whole conversation. Details: [search and saved items](docs/plans/search-and-saved.md#fix-this-first). | After restoring the watch list, an update can skip older messages with no warning. | S |

## P2 - Easier to install and use

| # | Item | Why | Size |
|---|---|---|---|
| P2.1 | **Try the browser's side panel instead of docking.** The extension (v1.1.0) opens the panel in the page, floating or docked on the right. The browser's own side panel (`chrome.sidePanel`) would leave Slack's layout untouched, but the panel would then run outside the Slack page and need another way to reach the session. | Docking with Slack made narrower restyles Slack's page, so a change on Slack's side can break it. | M |
| P2.8 | **Save into a folder the person picks, and merge inside the extension.** No Save dialogs, Python or background job. Guide: [docs/file-saving-guide.html](docs/file-saving-guide.html), with the approaches compared, the limits and the seven checks (T1 to T7) to pass first. Chrome and Edge only. | The simplest setup for other people: install, pick a folder. Approach: [simpler install](docs/plans/simpler-install.md), track A. | L |
| P2.9 | **Choose what goes into the files for AI assistants.** Leave out direct messages or single conversations, and set the number of recent days. Today `all-conversations.md` holds everything saved, and the recent file covers 30 days. | People may be allowed to share a channel with an assistant but not their direct messages. | S |
| P2.2 | **Automatic merging on Windows and Linux.** `auto_merge.py` is macOS only (a LaunchAgent). Windows: Task Scheduler; Linux: a systemd user path unit. | Half the potential users cannot use the hands-off flow. | M |
| P2.3 | **One-step install for the merge side:** a `pipx`-installable package or a single download, so people do not need to clone a repository. | Python standard library only, so packaging is light. | M |
| P2.4 | **A short screen recording or GIF** of capture, merge and the viewer for the README. Record it on the mock so no real data appears. | People decide in seconds whether a tool is for them. | S |
| P2.5 | **One version number and an Update command.** Every piece (extension, merge scripts, merge page, viewer) carries one release number; the merge, merge page, viewer and automatic-merge notice say when a capture came from an older or newer panel. An Update command runs the merge and extension tests and reminds the person to reload the extension. (private draft). | Today the pieces carry their own version numbers, so nothing can tell when one piece is behind. | S |
| P2.6 | **A self-testing local updater.** Once a day the automatic-merge job checks GitHub releases, verifies the checksum, sets the current version aside, installs, runs the merge test and restores the old version if it fails. A release that changes the archive format copies and converts the archive first. Needs P0.5 (git and releases). | The local files update without the person doing anything, and never stay half-installed. | M |
| P2.7 | **A public Chrome Web Store listing** for the extension, opened first as an unlisted page, the only way the in-Slack part updates itself: Slack's page rules block a loader bookmark, and Chrome blocks off-store installs outside managed Chrome. Waits on P0.1, P0.4, P0.9 and P2.12. It also needs an icon; the extension has none yet. | People always run the current capture code. Approach: [simpler install](docs/plans/simpler-install.md), track B. | M |
| P2.10 | **Share one conversation from the viewer.** A **Share** button on each conversation and thread: check what goes out, then copy it, save Markdown, or print to PDF. Follows the filters on screen. Spec: [share from the viewer](docs/plans/share-from-viewer.md). | Must-have. The archive is readable, but there is no way to hand one part of it to someone else. | M |
| P2.11 | **Export as other file formats.** First CSV, a standalone web page and JSON from the viewer. Later, when someone needs it, a zip with attachments, for many conversations at once, from the merge page. Spec: [file formats](docs/plans/file-formats.md). | Different people need different things: a table to sort, a page to read, a record to file. | S and M |
| P2.12 | **Ask for less access.** Drop the test address and standing access to Slack; the toolbar click gives access to that tab. Tested in a temporary copy: the install warning about reading data on Slack goes away. Plan: [less access](docs/plans/less-access.md). | A shorter warning, and less that a bad copy could reach without a click. | S |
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
| P3.5 | **Hide sensitive details in the files for AI assistants.** Emails, phone numbers, links and names. **Not prioritized:** a lot of effort, and automatic hiding always misses some. P2.9 (leave out whole conversations) is the simpler protection. | Some people will want it before sharing files with an assistant. | M |

## Not planned

- Scheduled or background capture runs. Every capture starts with a click.
- Workspace-wide capture: every channel, the member directory, or every result of a search at once.
- Anything meant to make automated access look human.
