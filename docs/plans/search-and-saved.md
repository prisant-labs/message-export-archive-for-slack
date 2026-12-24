---
description: Spec for keeping chosen Slack search results and saved items in the archive, and for bringing a saved search up to date with a click. Not prioritized.
tags: [spec, search, saved items, saved search, later, capture, merge, restore]
verified: { "date": "2026-12-23" }
---

# Spec: save search results, and keep a search up to date

Backlog P3.4. Size L. **Specified, not prioritized.** The bug in [Fix this first](#fix-this-first) is separate, and is prioritized. Checks S1 to S4 come before any building, and could change this spec.

## Outcome

- **Keep chosen messages.** You search Slack from the panel, tick the messages worth keeping, and find them in the same archive and viewer as everything else. Your saved items work the same way.
- **Keep a search up to date.** You save the search itself. Later you press **Update searches**, and it finds what has appeared since.

## The idea that could make this one feature

Slack's search accepts [`is:saved`](https://slack.com/help/articles/202528808). If it works through the method the panel would use, **saved items are a search with the words already filled in**, not a second feature. Files saved for later might not appear, so that needs checking.

## Fix this first

**P1.9: a partial save sets the wrong starting point.** After each merge, `write_restore()` in `merge.py` records where each conversation left off. It uses the newest message in the archive, even when only part of the conversation was saved.

Tested on the fake Slack's data:

| Archive holds | Restore file says the next update starts from |
|---|---|
| Only one thread of a channel | That thread's first message |
| Only one found message | That message |

Someone who restores that list and presses **Update all** would skip everything older, apart from the days read again, with no warning. Saving a single thread already causes this today. Search results would make it common.

**The fix (S) shall:**

- Take the starting point from complete captures of the whole conversation. Record it as each one is merged, and fill it in for existing archives from the captures kept in `archive/raw/`. The archive's `first_seen` and `last_seen` are not enough, because a later thread save replaces the second one.
- Leave it empty when there is none, so the panel offers the full history.
- Have a test for each: one thread only, one found message only, a cancelled capture, a thread saved after a complete capture, and a complete capture between two saves of the same thread.

## Check on a real workspace

These need a few requests on your own account, started by you. If the first fails, stop.

| | Question | Why it matters |
|---|---|---|
| S1 | Does `search.messages` accept the page's session? | Everything depends on it |
| S2 | Does it understand `is:saved`, and does the count match Slack's own Saved list? | Decides whether saved items come free |
| S3 | Does a result identify the thread of a reply? | Needed to fetch the full reply |
| S4 | How often are nearby matches folded into one, and how soon does a new message appear in results? | A count could be too low, and an update could miss recent messages |

## Which Slack method

| Method | Verdict |
|---|---|
| [`search.messages`](https://docs.slack.dev/reference/methods/search.messages) | **Use, if S1 passes.** Up to 100 results a page. Slack calls it legacy, so it may go away |
| [`assistant.search.context`](https://docs.slack.dev/reference/methods/assistant.search.context) | **Don't use.** Its [guide](https://docs.slack.dev/apis/web-api/real-time-search-api) forbids storing what it returns |
| [`todos.list`](https://docs.slack.dev/reference/methods/todos.list) | Fallback for saved items if S2 fails. New, returns links rather than message text, and may not include every plain saved item |
| `stars.list` | Don't use. It no longer returns newly saved items |

## Part 1: keep chosen messages

1. A **Search** tab with one box that takes Slack's own search words, and a **Saved items** button.
2. Results in a list, newest first, with conversation, author, date and text. Nothing is selected to begin with. Messages already in the archive say so.
3. You tick what to keep, up to 200 messages. The panel shows how many requests that takes and roughly how long. At the tool's normal pace, 200 separate messages take 4 to 5 minutes.
4. The panel fetches each ticked message in full. For a reply it also gets the message that started the thread, so it makes sense later.
5. Everything is saved in one zip, one capture file per conversation, and merged as usual.
6. The viewer marks these conversations **Chosen messages only**, so nobody mistakes them for a full history.

## Part 2: keep a search up to date

**Up to date means when you press a button.** Nothing runs by itself, which keeps the rule that every contact with Slack starts with a click.

1. After a search, **Save this search** keeps its words and a name you give it.
2. Saved searches are listed on the Search tab, each with its name, words, when it was last checked and how many messages it has kept. Each has **Check now**, **Rename** and **Remove**. **Update searches** checks them all.
3. Each saved search has one choice:
   - **Show me what is new, and I tick** (default)
   - **Keep everything new**, up to 100 messages each time. Past that, it stops, says how many are left and asks.
4. The panel shows how many searches it will run and the least number of requests before it starts.
5. **Update searches is separate from Update all** on the watch list, so each has a cost you can predict.

**How it finds what is new.** Results come newest first. The panel reads pages until it reaches messages older than the last check, less 14 days, because an edit can make an older message match. It leaves out messages already kept or already turned down.

**What it stores** for each search, in the extension's own storage: name, words, choice, last check, and the IDs of messages kept or turned down in the last 14 days before that check. No message text.

**Removing a saved search** keeps the messages it found.

**What it does not do, and says so on the tab:**

- Follow edits, deletions or new replies on messages it has already kept. Put the conversation on the watch list for that.
- Promise that every match was found. It can only return what Slack's search returns to you.

## Rules that protect the archive

- **Never store the search result itself.** It has fewer details than the full message. Merging it would replace a better copy and record an edit that never happened.
- **Put found replies in `messages`, never in `threads`.** A `threads` entry means the whole thread was read. The merge would mark every other reply as possibly deleted.
- **Use a new capture kind, `selection`.** The deletion check applies only to whole conversations, so it skips this kind.
- **Never move the starting point** of a conversation, in the panel or the restore file.
- **A failed or cancelled save leaves the last check where it was**, so nothing is skipped the next time.
- An older `merge.py` shall not misread the new kind. If it could, raise `format_version`.

## Limits that stay

- Every search and every update starts with a click. No searches that run by themselves.
- No "select all" across every page of results. This is for keeping chosen messages, not for copying a workspace.
- Up to 20 saved searches, so an update stays small.
- Searches use the same pacing and daily limits as captures.
- Canvases, lists, to-dos and activity stay out.

[SPEC.md](../SPEC.md) lists search-based capture as something the tool does not do, and points here. [RISKS.md](../RISKS.md) lists every Slack method the panel calls, so `search.messages` has to be added there.

## Order of work

1. P1.9, on its own.
2. Checks S1 to S4.
3. Part 1, with saved items if S2 passes.
4. Part 2, once Part 1 has been used for real.

## Done when

- P1.9 is fixed and S1 to S4 are answered.
- Saving found messages into an archive that already holds the whole conversation adds no edits, no deletion flags and no duplicates.
- Saving one found reply flags nothing else in its thread.
- After a found message is saved, updating that conversation still offers its full history.
- The number of messages saved equals the number ticked, or the panel names each one it could not get and why.
- Checking a saved search twice in a row offers nothing the second time.
- A message turned down is not offered again on the next check.
- An older message edited to match within the 14 days is offered.
- Cancelling an update, then running it again, finds the same messages.
