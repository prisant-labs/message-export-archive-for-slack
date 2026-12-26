---
description: The order of work for the next features, what each plan covers, and what each one waits on.
tags: [plans, backlog, order, roadmap]
---

# Plans

One document per picked idea, plus notes on the getting-started flow. The [backlog](../../BACKLOG.md) holds the full list; this page shows how the picked ideas fit together.

| Order | Backlog | Work | Document | Size | Waits on |
|---|---|---|---|---|---|
| 1 | P2.14 | A guided getting-started flow, worked out together first | [Notes](getting-started.md) | Not sized | A working session |
| 2 | P2.15 | A full-page experience | [Backlog](../../BACKLOG.md#p2---easier-to-install-and-use), no spec yet | Not sized | Agreement on what the page is for |
| 3 | P2.8, P2.7 | A simpler install, then a store page | [Approach](simpler-install.md), [draft store text](../store-listing.md) | L | Seven browser checks; for the store page, the name and Slack's rules |

**When someone needs it:** P2.11, [a zip with attachments](file-formats.md) of many conversations at once. Size M.

**Specified, not prioritized:** P3.4, [save search results and keep a search up to date](search-and-saved.md). Size L.

Sizes match the backlog: S is an hour or two, M a day or so, L several days.

**Why this order.** Sharing one conversation was the must-have, and shipped in 1.8.0 with the other file formats. The getting-started flow comes next as a working session, because its first prototype was not clear enough to build. The full-page experience needs an agreement on its purpose first. The simpler install waits on checks in a real browser. Search is left out of the order because it adds requests to Slack and stretches what the tool is for. A new panel design (P2.13) is set aside, and today's panel stays.

When something ships, move it from the backlog to the [changelog](../../CHANGELOG.md), move lasting behaviour into [SPEC.md](../SPEC.md) and [UI.md](../UI.md), and delete its plan.
