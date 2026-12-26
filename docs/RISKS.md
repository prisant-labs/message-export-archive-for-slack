# How it reads Slack, and the risks

Read this before you use the tool. The short version is first; the detail follows for anyone who wants it, including a security team. It describes version 1.8.0 and is not legal advice.

## The short version

**How it works.** This is not an official Slack app. When you open the panel, it uses the sign-in your Slack tab already has. It asks Slack for messages the same way Slack's own page does, and saves the answers as files on your computer.

**What that means for you**

| Risk | In plain words |
|---|---|
| **It can act as you** | From when you open the panel until you unload it or reload the Slack tab, its code could do anything your Slack account can do. Closing the panel with **x** only hides it. It is written only to read, but Slack does not enforce that |
| **You have to trust the copy you install** | Someone who changed the extension's files could misuse your account |
| **Slack may not allow it** | Slack's rules restrict unpublished ways of reading its data, and copying it in bulk. They don't say whether a tool like this counts |
| **Your workspace may not allow it** | Your employer or admins may have rules on keeping copies. The tool does not ask them, and it working does not mean it is allowed |
| **The files are not protected** | Saved messages are ordinary, unencrypted files. Anyone who can open the folder can read them |
| **They are other people's words too** | Your copy keeps messages that others may later edit or delete |

**Don't use it if** you are not sure you may keep a copy, your workspace forbids it, or you can't store the files safely.

## What happens when you save a conversation

1. You press the toolbar button on a Slack tab. The panel's code starts in that tab, in a space of its own that Slack's code cannot enter. The first time, it explains itself and waits for you to agree.
2. It reads the session token: the piece of text that proves to Slack that you are signed in. Slack's page already keeps it in the browser.
3. It sends the token to Slack with each request for messages, names or lists, along with your Slack cookies, the way Slack's page does. Pictures and files are asked for with the cookies only.
4. Slack returns the messages your account can see.
5. The panel saves them through the browser's normal downloads. The merge and viewer then work on those files, with no contact with Slack.

These are all the Slack methods the panel calls. Every one reads; none can post, edit or delete.

| Method | Used for |
|---|---|
| `auth.test`, `api.test` | Checking the connection and who is signed in |
| `users.conversations` | The list of conversations you are in, when you use **Find** |
| `conversations.info`, `conversations.members` | A conversation's name and who is in a group message |
| `conversations.history`, `conversations.replies` | Messages and thread replies |
| `users.info` | Names of the people who appear |

## The risks in detail

### Your Slack account

**A session token is powerful.** It is not limited to reading, or to one conversation. What the panel does with it is decided by the panel's code, not by a permission Slack checks.

What the tool does about it:

- Keeps its own copy of the token in the tab's memory, until you unload the panel, reload the tab or press **Forget all local data**. The panel never writes it to storage, a saved file, the history or an error message.
- Sends it only to `https` addresses on `slack.com` or its subdomains, or to the Slack page's own address. This is checked before every call that carries it, and those calls stop if they are redirected.
- Uses no outside libraries and no build step, so the code you can read is the code that runs.

What remains:

- **A bad copy or a bad update.** Install only from a source you trust. A store installs updates by itself, so if the publisher's account were taken over, a harmful version could reach everyone.
- **Other code in the Slack tab.** Slack's own code, and any other extension you allow on Slack, can already reach the session: Slack's page keeps it in the browser. This tool cannot change that.
- **What Slack answers.** The panel saves what comes back from Slack. Slack's own page code can stand between the tab and the network, so it could change what those answers look like.
- **What is on the screen.** The panel is drawn on Slack's page. Code there can remove it, cover it, or draw something that looks like it. It could trick you into pressing a button of the panel.
- **Don't use versions before 1.5.3.** Before 1.5.3 the panel could record a save whose file was never written, a merge stopped at the wrong moment could lose a file, and a made-up capture file could run code in the viewer. All three were found by testing. Before 1.5.1 nothing limited where the token could go, though no leak has been seen. Before 1.5.2 saving attachments could send a request, without the token, to another site a file was linked from.

### What leaves your computer

| Goes to | What | When |
|---|---|---|
| Slack | Your token, your Slack cookies and the request | Every time the panel reads messages, names or lists. A setting can leave the cookies out |
| Slack | Your Slack cookies and the request, without the token | Every picture or file you ask for |
| Slack | A request with neither | Once when the connection fails, to find out why |
| Anyone else | Nothing | There is no online service behind the tool, no usage tracking and no account |

A file Slack only links to, such as a Google Drive document, is listed with its link and never requested. If Slack redirects a file's address somewhere else, the panel stops there, records the file as failed and says so. This has been tested on a fake Slack, not yet on a real one.

### What is kept in your browser

The extension's own storage holds your settings, watch list, run history, names of people and conversations, which periods of each conversation were saved, a hash of what was last read of each (a short code that holds no text), and which threads and attachments are missing. For a missing attachment that is its name, type, size, who shared it, and its address in Slack, which works only for somebody who is signed in. The watch list, history, names, periods and any unfinished save are kept apart for each workspace and person. The settings, your agreement, the daily count of requests, the list of exported files and a note of who was last signed in to each workspace are shared by all of them. It is not encrypted.

- **Settings > Export everything** writes all of it to one file in your downloads folder, for every workspace. Treat that file like the storage itself: it holds names, and message text if a save is unfinished.
- **An unfinished save also holds message text**, so it can resume. Finishing or discarding it removes the text.
- **An update that saves several conversations as one file** holds the finished ones in the tab's memory until the file is written. If the tab closes first, that copy is gone. Nothing of it counts as saved, so the next update reads it again.
- **Other code in the Slack tab cannot reach this storage.** The panel runs apart from the page's own code, and the extension answers the panel only. Code in the page cannot read or change the items above. It cannot make the extension save a file or open your viewer, and it cannot make a save count that was not written. Tests with a fake Slack try each of these. In version 1.5.4 and before, all of them were possible.
- **Code in the page can see that a save is running.** While one runs, the panel leaves a lock and a small record in the page, so that your other Slack tabs wait. They hold a random ID for the tab, the time, and your workspace and member IDs, and no names or messages. Code in the page could put up its own, and the panel would then wait for a save that does not exist.
- **There is one exception, on first use.** When this storage is empty, the panel takes over what an early version of the tool left in Slack's own page storage. Code in the page could have put false settings, a false watch list, a false history or false starting points there. An unfinished save is never taken over. A false starting point can make **Since last save** leave out messages. Once the panel has stored anything besides your agreement this cannot happen. **Forget all local data** clears the old copy too. If no request to Slack was counted on the day you press it, the storage holds nothing but your new agreement, so the panel looks at the page storage once more.
- **Another extension that you allow on Slack** may be able to press the panel's buttons, because browsers give extensions more reach than pages. It cannot open this storage itself. Neither was tested.

**When the extension is reloaded or updated while a Slack tab is open**, the panel in that tab loses its access to this storage. It stops, says so, and offers what it still holds as an ordinary download. It never counts that download as saved. The next panel offers the unfinished save as far as it was stored. A panel of version 1.5.4 or before does not say so by itself: press the toolbar button, and the extension tells you what to do.

**Settings > Forget all local data** clears this storage, and the old copy that a version from before the extension may have left in Slack's own page storage. It forgets the Slack sign-in held in the tab and asks the first question again. Today's count of requests stays, and so do saved files. It does not start while a save or an update runs, in any Slack tab, or while this tab holds an update that is not saved yet.

### The files on your computer

- **Nothing is encrypted**: not the downloads, the archive, the viewer or the files for AI assistants. Turn on your computer's disk encryption, and lock the screen.
- **Watch for syncing.** If your Downloads or archive folder is copied to a cloud drive or a backup, your messages go there too.
- **Files for AI assistants gather everything in one place**, direct messages included, until you leave something out on the merge page. That choice changes only those two files: the rest of the archive folder still holds everything. Giving one to an assistant shares it with whoever runs that assistant.
- **Removing the extension leaves the files.** Delete the folder yourself when you no longer need it.

### Slack's rules

- Slack's [Developer Policy](https://docs.slack.dev/developer-policy) forbids using unpublished APIs, and its [API terms](https://slack.com/terms-of-service/api) limit bulk export by apps offered outside their own organization. Both are written for apps built on Slack's platform. Neither says whether an extension in your own signed-in tab counts.
- Slack's [user terms](https://slack.com/terms-of-service/user) say the workspace's owner controls its messages. That may be your employer, not you.
- **We don't know how Slack would respond** if it objected, or whether Slack or your admins can tell these requests from normal use. Assume they can. The tool keeps its requests slow and limited, and does nothing to hide that they are automated.

If Slack says your organisation restricts this kind of access, stop.

### Other people, and the law

- Messages can hold personal details, health information, salaries, or legal advice. Rules on keeping them vary by workplace and country.
- A copy can outlive the original. If your workspace deletes messages after a set time, your copy does not follow.
- When someone deletes a message, your archive keeps it and marks it as possibly deleted. Think before you share one.
- Copies kept for work may have to be handed over in a legal case, like any other record.

## Lowering the risk

1. Ask first, if it is a work Slack. Show your admin this page.
2. Save only the conversations you need, and choose **Details only** for files unless you need them.
3. Keep the folder on an encrypted disk, outside any synced folder.
4. Leave direct messages out unless the people in them are happy with it.
5. When you finish, press **Settings > Unload panel**, or reload the Slack tab. The **x** only hides the panel: its code, and the token it holds, stay in the tab.
6. Delete copies you no longer need.

**If you think a bad copy ran:** remove the extension, then sign out of Slack in every browser and device and sign in again, so that the old session stops working. For a work Slack, tell your security team.

## Why not another way

| | This tool's way | An official Slack app | Copying what is on the screen |
|---|---|---|---|
| Limits Slack enforces | None beyond your own account | Only the permissions it was given | None |
| Setup | None | A workspace app, often approved by an admin | None |
| Gets history, replies and edits | What Slack still shows you. The first wording of a message that was edited before you saved it is not there | The same, but slowly for apps outside Slack's Marketplace | Only what you scroll past |

An official app is the safer design where your workspace will approve one. The full comparison is in [how it reads Slack](plans/how-it-reads-slack.md).

Something here wrong or missing? See [SECURITY.md](../SECURITY.md) for how to report it.
