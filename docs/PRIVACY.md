# Privacy policy

For the browser extension Message Export & Archive for Slack, and the programs that come with it. In force since version 1.7.0, the first public release.

**In short:** there is no online service behind this tool. What you save goes from Slack to your own computer. The people who make the tool receive nothing.

## What the tool uses

| What | Why | Where it is kept | How long |
|---|---|---|---|
| Your Slack session token, from the Slack tab you are signed in to | To ask Slack for the conversations you choose | The tool's own copy in that tab's memory only. The tool never writes it to a file or to storage. Slack's page keeps its own in your browser | Until you unload the panel, or reload or close the tab |
| Messages, threads, reactions and file details from conversations you choose | To save them for you | In files on your computer. While a save is unfinished, also in the extension's storage. When an update puts several conversations in one file, the finished ones wait in the tab's memory until that file is written | The files until you delete them. The unfinished save until it is saved or discarded. What waits in the tab's memory until the file is written, or the tab is closed or reloaded |
| Pictures and files, if you ask for them | To save them for you | In files on your computer | Until you delete them |
| Names of the people in those conversations, and whether an account is a bot or deactivated | So messages show names instead of IDs | In the saved files and in the extension's storage | Until you delete the files, and press **Forget all local data** |
| Names of the conversations you are in, when you use **Find a conversation** | So you can pick one | In the tab's memory, and in the extension's storage for those you pick or save | As above |
| Settings, watch list, history of saves, where each conversation left off, and the names and Slack addresses of attachments that could not be downloaded | So the next save adds only what is new, and tries those attachments again | In the extension's storage | Until you press **Forget all local data** or remove the extension |

From a person's Slack profile the tool keeps the names only, not the email address, phone number or picture. Messages and the details of the conversation are saved as Slack sends them, so they can contain such things.

## Where it goes

- **Slack.** The extension sends requests to Slack, with your session, to read what you chose. Slack's own privacy policy covers what Slack records about them.
- **Nobody else.** There is no usage tracking, no advertising, and no error reporting. Nothing is sold or shared, and no person or company behind this tool can see your data.
- **Your browser's sync** does not include the extension's storage.
- **Your own backups and synced folders** do include the saved files, if the folder you choose is part of them.
- **An AI assistant** receives a saved file only if you give it one yourself.

## Protection

The saved files and the extension's storage are **not encrypted**. Anyone who can open your computer's files can read them. Use disk encryption, and protect the folder as you would the conversations themselves.

## Other people's messages

A conversation holds other people's words. They are not told that you saved it. Your workspace, your employer or the law where you live may limit what you may keep and for how long. That is your responsibility: ask first if you are not sure.

## Your choices

- The first time, the panel waits for your agreement, and contacts nobody before that. From then on, opening it asks Slack who is signed in, and the name of the conversation on the screen. It reads and saves messages only after you choose a conversation and press the button.
- **Settings > Forget all local data** clears the extension's storage. Removing the extension does too. If you used a version from before the extension, its records are still in Slack's own page storage. The panel takes them over again the next time you open it, until you clear the site data of `app.slack.com`.
- Delete the saved files like any other file.

## Changes and questions

Changes to this page are listed in the [changelog](../CHANGELOG.md). When a new version collects something else, or sends it somewhere else, its makers set it to ask for your agreement again. Ask questions in a [public issue](https://github.com/prisant-labs/message-export-archive-for-slack/issues), without private details. Report security problems as [SECURITY.md](../SECURITY.md) says.

The risks in detail: [RISKS.md](RISKS.md).
