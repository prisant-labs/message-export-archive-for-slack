# Store listing: draft text

Words and pictures for a page in the Chrome Web Store and in Microsoft Edge Add-ons, so the method and risk are as plain there as in the README. Nothing has been submitted. The name is chosen, but not yet cleared with Slack (P0.1).

**Not ready to submit.** It waits on an answer about Slack's rules (P0.4).

## Name

Message Export & Archive for Slack

## Summary

Both stores take it from `description` in `extension/manifest.json`. Chrome allows [132 characters](https://developer.chrome.com/docs/extensions/reference/manifest/description).

> Save the Slack conversations you choose, from your signed-in tab, as files on your own computer. Not affiliated with Slack.

## Description

> **Keep your own copy of the Slack conversations that matter to you, and read them without Slack.**
>
> **READ THIS FIRST**
>
> - This is an unofficial tool. Slack did not make it, approve it or check it.
> - It works by using the sign-in in your open Slack tab. From when you open its panel until you unload it or reload the Slack tab, it could do anything your account can do. It is written only to read.
> - Slack's rules may not allow it, and your workspace may not either. If this is a work Slack, ask first.
> - Your saved messages are ordinary files on your computer. They are not encrypted.
>
> The full explanation of the method and every risk we know of: https://github.com/prisant-labs/message-export-archive-for-slack/blob/main/docs/RISKS.md
>
> **What it does**
>
> - Saves a channel, direct message, group message or single thread that you choose
> - Adds only what is new the next time
> - Keeps threads, edits and, if you want, pictures and files
>
> **You need one more thing to read what you saved**
>
> The extension saves files. A separate free program from the project's GitHub page merges them into one archive, with a page you can search and read offline. It needs Python 3.8 or later. The last two pictures show that page.
>
> **What it does not do**
>
> - No copy of a whole workspace
> - Nothing runs by itself: every save starts with a click
> - No online service and no usage tracking. Requests go to Slack only
>
> Slack is a trademark and service mark of Slack Technologies, Inc., registered in the U.S. and in other countries. This extension is not created by, affiliated with, or supported by Slack Technologies, LLC.

## Consent screen in the extension

Chrome says a store description [does not count](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq) as telling people how their data is handled. It has to be inside the extension, with a clear action to agree, before anything is collected. This is what the panel says:

> **Before you start**
>
> This tool uses your Slack sign-in to read the conversations you choose, and saves them as unencrypted files on this computer. It is not made or approved by Slack.
>
> Until you unload it or reload this tab, it could do anything your Slack account can do. It only reads.
>
> Your workspace may have rules about keeping copies, and Slack's own rules may not allow it. If this is a work Slack, ask first.
>
> [How it works and the risks] [Privacy]
>
> **I understand, and I am allowed to save these conversations** / **Not now**

- Shown before the first request to Slack, and again after **Forget all local data** or if what the tool collects changes.
- **Not now** removes the panel. Nothing has been read.
- The two links lead to this repository, which is public.

## Privacy answers

| Asked for | Answer |
|---|---|
| Single purpose | Save the Slack conversations that a person chooses as files on their own computer |
| Remote code | No. All code is in the package |
| Authentication information | Yes. The Slack session token is used in memory to ask Slack for messages. It is not stored |
| Personal communications | Yes. The messages the person chooses to save |
| Personally identifiable information | Yes. Names of people in those messages |
| Sold, used for something else, or used for credit decisions | No |
| Privacy policy | [In force](PRIVACY.md) since 1.7.0. Required, even though everything stays on the computer. Its public address is `https://github.com/prisant-labs/message-export-archive-for-slack/blob/main/docs/PRIVACY.md` |

| Permission | Why |
|---|---|
| `activeTab` | Gives access to the open Slack tab only when the person presses the button. The extension has no standing access to any site |
| `scripting` | Opens the panel in that tab when the button is pressed |
| `storage` | Keeps settings, the watch list and an unfinished save on the person's computer |
| `unlimitedStorage` | An unfinished save of a long conversation can be larger than the normal limit |
| `downloads` | Saves the files into the downloads folder, and checks that each one was written |

## For the reviewer

Both stores have a box for this. The extension does nothing outside Slack, so a reviewer needs a workspace with made-up messages and a test account. The maintainer makes both, and enters the sign-in in the store's own form, never here.

> The extension works only on https://app.slack.com, in a tab that is signed in.
>
> 1. Sign in at https://app.slack.com with the test account, and open the channel #general.
> 2. Press the extension's toolbar button. A panel opens and asks a question first. Nothing is read before you agree.
> 3. Press "I understand, and I am allowed to save these conversations".
> 4. On the Save tab choose "Everything", press "Scan and estimate", and then "Continue".
> 5. A JSON file appears in the folder chat-export in your downloads folder.
>
> The extension has no server. It sends requests to Slack only. "Read my files" opens the guide to a free Python program on GitHub that merges the files into a page for reading. That program is not part of the extension.

## Pictures

They are in [store/](../store/), made from the fictional workspace by `node tests/make_store_pictures.mjs`. Nothing on them is a real message, and the page behind the panel is not Slack's.

| File | Where it goes | Words for it |
|---|---|---|
| `screenshot-1.png` | First, so that the method is visible before anyone installs | It says what it does, and asks before it reads anything |
| `screenshot-2.png` | Second | Choose what to save. It counts first, and says how long the rest takes |
| `screenshot-3.png` | Third | Bring a list of conversations up to date with one click |
| `screenshot-4.png`, `screenshot-5.png` | Last | Read, search and chart your copy offline, with the separate free program from GitHub |
| `promo-440x280.png` | The small promo tile of both stores | |
| `logo-300.png` | The logo for Edge. Chrome takes the icon from the package | |

`icon.svg` and `icon-small.svg` are the sources of the icons in `extension/icons/`.

## The package

`python3 tools/package_extension.py` builds the zip for both stores. `node tests/test_store.mjs` checks it.

## Still open

- Chrome's rules ask for stored user data to be encrypted. They don't say whether files a person saves to their own computer count, and the unfinished save kept in the extension's storage is a closer match. If they count, P3.3 comes first.
- The name is not cleared with Slack (P0.1), and neither are Slack's rules (P0.4).

Sources: [listing](https://developer.chrome.com/docs/webstore/cws-dashboard-listing), [images](https://developer.chrome.com/docs/webstore/images), [privacy answers](https://developer.chrome.com/docs/webstore/cws-dashboard-privacy), [user data](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq), [Edge](https://learn.microsoft.com/en-us/microsoft-edge/extensions/publish/publish-extension).
