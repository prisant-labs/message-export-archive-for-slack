---
description: Plan for removing standing access to Slack and the test address from the extension, using access granted by the toolbar click instead.
tags: [plan, permissions, activeTab, manifest, chrome web store, security]
verified: { "date": "2026-12-22" }
---

# Plan: ask for less access

Backlog P2.12. Size S. Delete this file when it lands.

## Outcome

Installing the extension no longer shows that it can read and change your data on Slack. It gets access to a Slack tab only when you press its button there.

| | Install warnings (read from Chrome) |
|---|---|
| Today | Read and change your data on 127.0.0.1 and app.slack.com; Manage your downloads |
| Test address removed | Read and change your data on app.slack.com; Manage your downloads |
| **This plan** | **Manage your downloads** |

It also closes a small opening. Today any page served from port 8765 on your own computer can ask the extension for its stored data, because the test address ships with it.

## Tested already

A temporary copy with the reduced access ran against the fake Slack in Chrome:

- Without a click, the extension was refused access to the tab.
- After a toolbar click triggered through Chrome's testing interface, the panel connected and saved a file.
- Access continued after moving to another conversation and after a reload.

## What gets worse

Pressing the button while on another site today switches to your open Slack tab. With less access, the extension finds only Slack tabs where you have already pressed the button. If you haven't pressed it in any, it opens a new Slack tab. This is worth accepting: you then press the button once more, as you do today.

## Changes

1. **`manifest.json`**: permissions become `activeTab`, `scripting`, `storage`, `unlimitedStorage`, `downloads`. Remove `host_permissions` and `content_scripts`. The button already adds `bridge.js` before the panel.
2. **`background.js`**: remove the test address from `SLACK`. Keep the search for an open Slack tab as it is: it already opens a new one when it finds none.
3. **`background.js`, message checks**: they read `sender.tab.url`, which the browser hides once access ends. Check whether `sender.url` stays available. If it does, use it. If it does not, answer with a message that asks for another press of the button, so a save never fails without a reason.
4. **Tests**: the temporary copy puts the test address into `background.js` only, not the manifest. Replace the direct `openPanel` call with a triggered toolbar click (`Extensions.triggerAction` on the target of type `tab`).
5. **Docs**: SECURITY.md, USAGE.md, SPEC.md and the comparison page.

## Done when

- `chrome.management.getPermissionWarningsByManifest` returns only `Manage your downloads`, as a test.
- The shipped extension folder contains no `127.0.0.1`.
- All extension tests pass in both modes, using the triggered toolbar click.
- These are checked by hand in Edge on a real workspace:
  - a press of the actual toolbar button, then a normal save
  - a save started after reloading Slack and pressing the button again
  - an update of the watch list with the Slack tab in the background
  - an update long enough for the browser to put the extension's background part to sleep
  - **Open viewer**
- A watch list from the earlier version is still there after the change.

## Considered and left out

- **Making downloads optional too.** Chrome then shows no warning at install, but asks at the first save. That swaps one clear warning for an interruption, so it can wait for a store listing.
- **Asking for Slack access as an optional extra**, only to find an open Slack tab. Too much for a small convenience.
- **Limiting what the panel can do inside Slack.** No permission does this. Once you press the button, the panel can act in that tab as you. See [how it reads Slack](how-it-reads-slack.md).

Sources: [activeTab](https://developer.chrome.com/docs/extensions/develop/concepts/activeTab), [permission list](https://developer.chrome.com/docs/extensions/reference/permissions-list).
