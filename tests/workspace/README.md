# Test workspace: Fernwood Labs

A fictional company used by `tests/mock_slack_server.py`. Fernwood Labs makes Driftwood, a trip-planning app, and spends about 90 days shipping Driftwood 2.0 ("shared trips"). Every person, product, link and conversation here is invented. Emails use `example.com` and links use `example.com` or `example.org`.

- `company.json`: the workspace, a partner company (`external_teams`), people, bots, user groups and conversations (with topic, purpose, members and the day each was created). A person with `"team"` belongs to the partner company; a conversation with `"shared_with"` is shared with it (Slack Connect); `"archived_day"` marks a channel archived; a bot with `"webhook": true` posts as an incoming webhook (its own name and icon, no app profile). The handle `slackbot` is Slackbot (`USLACKBOT`), for a DM with Slackbot.
- `conversations/*.txt`: what was said, one file per conversation, in the format below.
- `workspace.py` (one folder up) reads these files and builds Slack-shaped messages from them: `text` in Slack's markup, a matching `rich_text` block, threads, reactions, files, edits, bots and Slack's own notices.

Dates are days of the story (1 to 90), not calendar dates. The mock places day 90 on the day before it starts (or on the day given with `--anchor`), so "last 7 days" and the thread re-check always find something.

## Conversation file format

```text
# A comment. Blank lines are ignored.
= day 12 09:05                     the clock: story day and time (24 hour, this computer's time zone)
sam: Morning! Kickoff at 10.       a message by a person (handle from company.json); the clock moves on a few minutes
+45 ari: Back from lunch.          move the clock 45 minutes, then post
  A second line of the same message.   two spaces continue the message above
> bea: A thread reply.             reply in the thread of the last top-level message
>! cam: Reply also sent to the channel.
deploybot: Deployed api 2.0.1      a bot (handle from company.json)
slackbot: Reminder: expenses.      Slackbot
```

In the text:

- `@ari` mentions a person, `@design-team` a user group, `@here`, `@channel` and `@everyone` notify, `#general` links a conversation.
- `[label](https://example.com/x)` is a link with a label; a bare `https://...` is a plain link.
- Slack's own markup works as in Slack: `*bold*`, `_italic_`, `~strike~`, `` `code` ``, a line of ```` ``` ```` opens and closes a code block, `>` at the start of a continued line is a quote, `- ` or `1. ` starts a list item, `:emoji:` is an emoji.

Extras go at the end of the line in double braces, several allowed:

| Extra | What it adds |
|---|---|
| `{{react: +1=ari,bea tada=cam}}` | reactions and who added them |
| `{{image: hero-v3.png 640x400}}` | a picture (a real PNG the mock serves) |
| `{{file: launch-plan.pdf}}` | a document (a real one-page PDF) |
| `{{snippet: retry.py python}}` | a code snippet file (text) |
| `{{bigfile: walkthrough.mov 80MB}}` | a file too large to download under the default limit |
| `{{deletedfile}}` | a file that was deleted in Slack (only its stub is left) |
| `{{hiddenfile}}` | a file hidden by the plan's storage limit (`mode: hidden_by_limit`) |
| `{{gdoc: Title \| https://docs.example.com/d/x}}` | a Google Drive file: Slack holds its details only, and its link opens a sign-in page, not the file |
| `{{share: channel-name \| start of the text}}` | a forwarded message: a copy of the first message in that channel whose text starts that way (the channel must come earlier in `company.json`) |
| `{{pinned}}` | the message is pinned in its conversation |
| `{{header: Title}}` `{{context: text}}` `{{divider}}` `{{buttons: A \| B}}` | for a bot: Block Kit layout the way apps post it (header, the text as a section, divider, context line, buttons) |
| `{{unfurl: https://example.com/x \| Title \| Description}}` | a link preview |
| `{{alert: danger \| Title \| Text \| Field=Value; Field=Value}}` | a bot attachment (colour good, warning, danger or a hex code) |
| `{{edited}}` | the message was edited in Slack |
| `{{deleted}}` | the message was deleted but its thread replies remain (Slack keeps a stub) |

Slack's notices are written as a person posting a command:

| Line | Notice |
|---|---|
| `kai: !join` | Kai joined the conversation |
| `ivan: !topic New topic` | channel topic changed |
| `ivan: !purpose New purpose` | channel description changed |
| `ivan: !rename old-name` | channel renamed from `old-name` to its current name |
| `ari: !archive` | channel archived (set `archived_day` in `company.json` too) |
| `gus: !me waves` | a `/me` action (`me_message`) |

`!generate deploys N` (in `deploys.txt`) adds N routine deploy notices spread over the 90 days, so one conversation is large enough to need several pages. `!generate replies N gus,noor,eli` adds N ticket-log replies to the thread of the message above it, taking turns among those people (used in `support.txt` for a thread longer than one page of replies).

Conversation IDs must look like Slack's: a letter (`C`, `D` or `G`) and at least six more capitals or digits, or the panel will not recognise them in the address.

## Where the shapes come from

Field names follow Slack's published references (message events, the file object, rich text elements, legacy attachments). Three shapes are not in Slack's references and follow what Slack is commonly seen to return: a deleted parent kept as a `tombstone` stub, a deleted file as `{"id": ..., "mode": "tombstone"}`, and a `thread_broadcast` reply carrying a `root` copy of its parent. Change them here if real Slack differs.
