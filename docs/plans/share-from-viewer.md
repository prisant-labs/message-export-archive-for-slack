---
description: Spec for sharing one conversation or thread from the offline viewer by copying it, saving Markdown, or printing to PDF.
tags: [spec, viewer, share, copy, markdown, print, pdf, thread]
---

# Spec: share one conversation from the viewer

Backlog P2.10. Must-have. Size M. Changes `viewer-template.html` only; no new access and no contact with Slack.

## Outcome

You are reading a conversation in the viewer and someone needs to see it. You press **Share**, check what will go out, and paste it into an email or hand over a file. The person receiving it needs no tool, and can tell who said what, when, and what was left out.

## What you see

**Where it starts**

- **Share** in the conversation header, before **Details**.
- **Share thread** on each thread, for the first message and its replies.

**The Share window**

1. **What is included**, in words: `#product-launch, 312 messages, 3 March to 9 December, 7 people`. It follows the filters on screen and names them.
2. **Which messages**, only when a person or text filter is on:
   - Matching messages with their whole threads (default, the same as the screen)
   - Only the matching messages

   When dates are set, a separate tick: **Include whole threads, also outside these dates** (off).
3. **Include**: file names (on), reactions (off), join and rename notices (off), messages possibly deleted in Slack (on and marked, unless you hide them in the viewer).
4. **A caution** for direct messages, group messages and private channels: `This is a private conversation. Check that the people in it are happy for you to share it.`
5. **A preview** of the first messages.
6. **Actions**: **Copy**, **Save as Markdown**, **Print or save as PDF**. [Other formats](file-formats.md) join this row later.

## Messages possibly deleted in Slack

The archive keeps a message that later disappears from Slack, and marks it. By default the viewer and anything you share include these messages, marked `(possibly deleted in Slack)`.

- **One setting in the viewer**, beside the filters: **Possibly deleted messages: Show and mark** (default) or **Hide**. The viewer remembers it in that browser.
- **Hide** leaves them out of the reader, the counts and every share. The viewer says how many are hidden, with a link to show them.
- **The Share window starts from that setting** and has its own tick, so you can choose differently for one share without changing the setting.
- **When any are included, the window says so before you send**: `Includes 2 messages possibly deleted in Slack. Someone may have removed them on purpose.`
- If the message that started a thread is hidden, its replies stay, under the line `(first message possibly deleted in Slack, hidden)`.
- **Hiding never deletes anything.** The archive files stay as they are.

## Decisions already made

| Question | Decision | Why |
|---|---|---|
| Build from the screen or the data? | The data | The reader shows only the newest messages until you load more, and folds long threads. Copying the screen would silently lose messages |
| What does Copy put on the clipboard? | Formatted text and Markdown together | The app you paste into takes the one it understands |
| Pictures and attachments | Names only in Copy and Markdown. Pictures already saved appear in print | Tested: the browser won't let an offline page read the attachment files beside it, though it can show them |
| A word or person filter is on | Matching messages go out with their whole threads. A switch in the window sends only the matches | One reply often makes no sense without its thread. Example: you filter to Bea, who wrote one reply in a ten-message thread. The default sends all ten; the switch sends Bea's reply alone |
| A date filter is on | The dates are a hard limit: nothing from outside them goes out. A tick in the window includes whole threads, also the parts outside the dates | Somebody who picks dates expects nothing else to leave. This differs from a word or person filter on purpose, and from the reader, which shows whole threads |
| Possibly deleted messages | Included and marked, with the setting above | The archive's job is to keep the record, and the choice stays with the person sharing |
| File paths | Never included | A path on your computer is useless to others and shows your folder names |
| Very long conversations | Ask before printing more than 2,000 messages | Browsers slow down on very long print jobs. Tune the number after measuring |

## Rules the export shall follow

**Accuracy**

- The count in the window shall equal the messages in the output, replies included.
- The output shall start with the conversation's name, date span, message count, any filters, and the time zone.
- Possibly deleted messages that are included shall be marked, one by one, in every format.
- Anything left out shall be stated: `2 messages possibly deleted in Slack were left out.`
- A message with no text the viewer can show, such as an app alert, shall say `(app message: its content is not shown by this tool)`. P1.2 later fills these in.
- Edited messages shall show the latest text and `(edited)`. Earlier versions are never exported.
- A reply posted on another day than its first message shall show its own date.
- With dates set and the tick for whole threads off, no message from outside the dates shall go out. When the first message of a thread is outside them, its replies stay, under the line `(the thread started on 3 March 2026, outside these dates)`, without its text or its author. The window shall say how many messages of these threads were left out.

**Safety**

- Message text shall be escaped, so nothing in a message can run as code in the copy or the print view.
- Names shall be the display names in the viewer. User IDs shall not appear unless no name is known.

**Behaviour**

- When copying is blocked, the window shall show the text selected, ready to copy by hand.
- Print shall lay out every included message with threads open, and shall wait for pictures to load.
- The window shall work from the keyboard, close with Escape and return focus to the button.

## How to build it

One function turns the choices into a selection. Each output is a small writer that reads the selection and nothing else.

```text
filters + thread + options -> buildSelection() -> { about, items: [{ message, replies }], leftOut }
                                                    |-> Markdown
                                                    |-> formatted text (clipboard)
                                                    |-> print layout
                                                    '-> later formats
```

| Piece | Start from |
|---|---|
| Which messages match | `filtered()`, `repliesOf`, and the `topKeys` logic in `renderReader()` |
| System notices | `isSys()`, `SYS`, `JOINS` |
| Message text as HTML | `linkify()`, without the search highlight |
| Message text as Markdown | A port of `mrkdwn_to_md()` in `merge.py` |
| Copy with a fallback | The copy buttons in `docs/user-guide.html` |

Print cannot reuse the reader on screen, because it scrolls inside a fixed area. Render the selection into its own container and hide the rest with `@media print`.

## Slices

1. **Whole conversation**: window, selection, the possibly-deleted setting, Copy, Save as Markdown.
2. **One thread**, from the thread itself.
3. **Print or save as PDF**.

## Done when

- On the test workspace, the exported message count matches `messages.json` for a channel, a direct message and the 230-reply thread.
- A conversation longer than one page of the reader exports in full without pressing **Load older**.
- For every test message that has text, the viewer's Markdown body matches the one `merge.py --markdown` writes. The same check runs in the tests, so the two can't drift apart.
- A message containing HTML tags appears as text in Copy, Markdown and print.
- With a word filter on, both scope choices give the counts shown in the window.
- With dates set, every message in the output is inside them. With the tick for whole threads on, the output also has the rest of those threads, and the count follows.
- With possibly deleted messages shown, then hidden, the reader, the count and the export agree, and `messages.json` is unchanged.
- Pasting is checked by hand in Google Docs, Gmail, Word and Slack.
- A new `tests/test_viewer.mjs` opens a built viewer in headless Chrome from a `file://` address and covers the points above.

## Checked so far

In headless Chrome, a page opened from a `file://` address could copy plain and formatted text and save a file. It could not read an attachment beside it. How the copied text looks after pasting is not yet checked, nor is Edge.
