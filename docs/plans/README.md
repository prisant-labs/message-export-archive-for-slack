---
description: The order of work for the next features, what each plan covers, and what each one waits on.
tags: [plans, backlog, order, roadmap]
---

# Plans

One document per picked idea, plus notes on the getting-started flow. The [backlog](../../BACKLOG.md) holds the full list; this page shows how the picked ideas fit together.

| Order | Backlog | Work | Document | Size | Waits on |
|---|---|---|---|---|---|
| 1 | P0.5 | Version control, on this computer only | [Backlog](../../BACKLOG.md#p0---before-it-is-published) | S | Nothing |
| 2 | P2.10 | **Share one conversation from the viewer** (must-have) | [Spec](share-from-viewer.md) | M | Nothing |
| 3 | P2.14 | A guided getting-started flow, worked out together first | [Notes](getting-started.md) | Not sized | A working session |
| 4 | P2.11 | Export as CSV, a web page and JSON | [Spec](file-formats.md) | S | P2.10 |
| 5 | P2.12 | Ask for less access | [Plan](less-access.md) | S | Nothing |
| 6 | P1.9 | Correct starting point after a partial save (bug) | [Search and saved items](search-and-saved.md#fix-this-first) | S | Nothing |
| 7 | P2.15 | A full-page experience | [Backlog](../../BACKLOG.md#p2---easier-to-install-and-use), no spec yet | Not sized | Agreement on what the page is for |
| 8 | P2.8, P2.7 | A simpler install, then a store page | [Approach](simpler-install.md), [draft store text](../store-listing.md) | L | Seven browser checks; for the store page, Slack's rules, P0.9 and P2.12 |

**Specified, not prioritized:** P3.4, [save search results and keep a search up to date](search-and-saved.md). Size L.

Sizes match the backlog: S is an hour or two, M a day or so, L several days.

**Why this order.** Sending requests to Slack only came first, and shipped in 1.5.1 and 1.5.2. Version control comes next, so any later change can be undone. Sharing is the must-have. The getting-started flow follows as a working session, because its first prototype was not clear enough to build. Formats build on sharing. Less access is a small job that any wider release needs. Search is left out of the order because it adds requests to Slack and stretches what the tool is for. A new panel design (P2.13) is set aside, and today's panel stays.

When something ships, move it from the backlog to the [changelog](../../CHANGELOG.md), move lasting behaviour into [SPEC.md](../SPEC.md) and [UI.md](../UI.md), and delete its plan.
