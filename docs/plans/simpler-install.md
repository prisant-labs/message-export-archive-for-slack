---
description: Approach for installing without developer mode or Python, in two tracks - merging inside the extension, and an unlisted store listing.
tags: [approach, install, chrome web store, edge add-ons, file system access, merge, onboarding]
verified: { "date": "2026-12-22" }
---

# Approach: a simpler install

Backlog P2.8 (save to a folder and merge in the extension) and P2.7 (store listing). Size L.

## Outcome

Someone who has never opened a terminal installs the extension, picks a folder, saves a conversation and opens the viewer. Updates arrive by themselves.

| Step today | After |
|---|---|
| Download the files and turn on developer mode | Install from a link |
| Load the extension folder | |
| Install Python and run the merge, or set up the Mac job | The extension merges as it saves |
| Turn on access to file addresses for **Open viewer** | Open `viewer.html` from the folder, or a viewer inside the extension |
| Replace files and reload for each update | The store updates it |

## Two tracks

They solve different steps and can start separately. **Track A comes first**: it helps everyone, including people who load the extension by hand, and it does not depend on Slack's or Chrome's rules.

### Track A: no Python (P2.8)

| Slice | What it delivers | Go on only if |
|---|---|---|
| A1. Folder checks | T1 to T7 in [the file saving guide](../file-saving-guide.html), done by a person with the test extension and [checklist](../../tests/folder-checks/CHECKLIST.md). Its automated test uses a private folder, so it is half a proof at most | A picked folder keeps working after a browser restart in Chrome and Edge, and a large zip arrives whole. If not, keep Downloads and stop here |
| A2. Merge in JavaScript | The rules in `merge.py` as one plain JavaScript file, with no screen of its own | It produces the same archive as Python for every test capture |
| A3. Setup page | Pick a folder once, see that it works, get back in when access lapses | A first-time user finishes without help |
| A4. Save and merge | Each save merges and rebuilds the viewer | A save that fails halfway leaves the old archive intact |

**Rules for track A**

- The archive's folder layout and file formats stay the same, so an existing archive carries on and Python can still read it.
- Python stays supported. Both versions run the same test captures and expected results, so a rule changed in one fails the tests until it is changed in the other.
- Write to a temporary file, then replace. Allow one merge at a time across windows.
- Chrome and Edge only. Elsewhere the tool keeps saving to Downloads.
- The restore file moves into the picked folder, because an extension can't write into its own installed folder.

**The main cost** is A2: about 2,750 lines of Python with more than 200 tests, plus keeping two versions in step.

### Track B: no developer mode (P2.7)

Prepare in this order, because the first row can stop the rest.

| Needed | Why |
|---|---|
| **An answer on Slack's rules** (P0.4) | See [how it reads Slack](how-it-reads-slack.md#the-bigger-question-is-slack-not-chrome) |
| A cleared name (P0.1) | Hard to change after release. The license is chosen: MIT |
| Less access. Done: the extension gets a Slack tab only when its button is pressed there | Sensitive permissions slow a review, and the rules ask for the least access that works |
| An answer on encrypting saved files | Chrome's FAQ asks for encryption at rest and does not say whether files you save yourself count. May need P3.3 first |
| A privacy policy page. Done: [PRIVACY.md](../PRIVACY.md) | Required even when data stays on the computer |
| Consent inside the extension before the first capture. Done in 1.7.0 | Chrome's FAQ says a store description is not enough |
| Declarations for authentication information and personal communications | The tool handles both |

**The aim is a public listing.** The three ways to hand it out:

| | Handed over by you | Unlisted store page | Public store page |
|---|---|---|---|
| Who can find it | People you send the files to | Anyone with the link | Anyone who searches |
| How they install it | Developer mode, then load a folder | One click | One click |
| Updates | They replace the files | By themselves | By themselves |
| Chrome's rules and review | None | [The same as public](https://developer.chrome.com/docs/webstore/cws-dashboard-distribution) | Yes |
| Slack's rules (P0.4) | Still apply | Still apply | Still apply, and Slack is likelier to notice |
| What it asks of you | Helping each person | Little support | Support and reviews from strangers |

**Decided: open an unlisted page first, then a public one.** The preparation is the same, so nothing is wasted, and a small group finds the problems before strangers do. Chrome's guide does not say whether switching later needs a new review, so check before relying on it.

The draft words for the page, the consent screen and the privacy answers are in [store-listing.md](../store-listing.md).

| Store | Cost | Unlisted option | Review |
|---|---|---|---|
| Chrome Web Store | One-time fee; two-step sign-in required | Unlisted, or private to named testers | Most within a few days, some a few weeks |
| Microsoft Edge Add-ons | Free | Hidden | Up to seven business days |

Edge can also install from the Chrome store, so one listing covers both to begin with.

**A listing without track A is not enough.** People would install easily and then hold files they need Python to read.

## In the meantime

For a few people you know, one download with the extension folder, the merge page and a one-page guide is the practical route. It still needs developer mode and Python. P2.3 (one-step install of the merge side) helps here, but is wasted if track A works, so run the A1 checks before starting it.

## Done when

- Two people who have not seen the tool go from the link to reading a saved conversation in under ten minutes, without a terminal and without help.
- Merging the test captures gives the same messages, edits, deletion flags, names and attachments in both versions.
- Removing the extension leaves the folder and viewer working.
- An existing archive opens in the new version and still merges with Python.

Sources: [listing visibility](https://developer.chrome.com/docs/webstore/cws-dashboard-distribution), [review](https://developer.chrome.com/docs/webstore/review-process), [user data FAQ](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq), [Edge publishing](https://learn.microsoft.com/en-us/microsoft-edge/extensions/publish/publish-extension), [Edge account](https://learn.microsoft.com/en-us/microsoft-edge/extensions/publish/create-dev-account).
