# Store listing: draft text

Draft words for a Chrome Web Store page, so the method and risk are as plain there as in the README. Nothing has been submitted. The name is chosen, but not yet cleared with Slack (P0.1).

**Not ready to submit.** It waits on an answer about Slack's rules (P0.4).

## Name

Message Export & Archive for Slack

## Summary

Chrome allows [132 characters](https://developer.chrome.com/docs/extensions/reference/manifest/description). This is 126.

> Save the Slack conversations you choose as files on your computer. Uses your signed-in Slack tab. Unofficial, not a Slack app.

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
> The full explanation of the method and every risk we know of: [link to docs/RISKS.md]
>
> **What it does**
>
> - Saves a channel, direct message, group message or single thread that you choose
> - Adds only what is new the next time
> - Keeps threads, edits and, if you want, pictures and files
> - Works with a separate Python program, from the project's GitHub repository, that builds a page you can search and read offline
>
> **What it does not do**
>
> - No copy of a whole workspace
> - Nothing runs by itself: every save starts with a click
> - No online service and no usage tracking. Requests go to Slack only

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
- The two links lead to this repository, so they work for others only once it is public.

## Privacy answers

| Asked for | Draft answer |
|---|---|
| Single purpose | Save Slack conversations the person chooses as files on their own computer |
| Authentication information | Yes. The Slack session token is used in memory to ask Slack for messages. It is not stored |
| Personal communications | Yes. The messages the person chooses to save |
| Names and other personal details | Yes. Names of people in those messages |
| Privacy policy | [In force](PRIVACY.md) since 1.7.0. Required, even though everything stays on the computer. Its public address is `https://github.com/prisant-labs/message-export-archive-for-slack/blob/main/docs/PRIVACY.md` |

| Permission | Why |
|---|---|
| `scripting` | Opens the panel in the Slack tab when the button is pressed |
| `storage`, `unlimitedStorage` | Keeps settings, the watch list and an unfinished save, which can be large |
| `downloads` | Saves the files |
| `activeTab` | Gives access to the Slack tab only when the button is pressed. The extension has no standing access to any site |

## Pictures

- **Required:** a 128 by 128 icon (none exists yet, see P2.7) and at least one screenshot, 1280 by 800 or 640 by 400.
- Take screenshots on the test workspace, so no real message appears.
- Use the first screenshot for the consent screen, so the method is visible before anyone installs.

## Still open

Chrome's rules ask for stored user data to be encrypted. They don't say whether files a person saves to their own computer count, and the unfinished save kept in the extension's storage is a closer match. Ask before submitting; if they count, P3.3 comes first.

Sources: [listing](https://developer.chrome.com/docs/webstore/cws-dashboard-listing), [images](https://developer.chrome.com/docs/webstore/images), [privacy answers](https://developer.chrome.com/docs/webstore/cws-dashboard-privacy), [user data](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq).
