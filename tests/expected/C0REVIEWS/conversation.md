# #eng-reviews

Rendered from the archive by merge.py VERSION. Times are in UTC, the time zone of the computer that merged them.

## Tuesday 20 October 2026

**Code Review** 17:11  
*Kai Mensah* opened a pull request: [Invite email template for shared trips](https://git.example.com/driftwood/web/pull/941)  
> App content  
> Review requested  
> driftwood/web · +214 −37 · 6 files changed  
> Buttons (not usable here): Review, Approve, Snooze

> **Ari** 17:19  
> :eyes: taking this one.

> **Ari** 17:27  
> Approved with two small comments about the plain-text version of the email.

> **Kai** 17:45  
> Fixed both, merging. Thanks!

## Monday 26 October 2026

**Code Review** 22:33  
*Cam Nguyen* opened a pull request: [Per-field merge for itinerary items](https://git.example.com/driftwood/sync/pull/1203)  
> App content  
> Review requested  
> driftwood/sync · +1,048 −212 · 23 files changed · needs 2 approvals  
> Buttons (not usable here): Review, Approve, Snooze

> **Ivan** 22:40  
> :eyes: I'll do the retry and config parts.

> **Ari** 23:04  
> I'll take the merge rules.

> **Cam Nguyen** 23:08  
> Thanks both. The tests in `merge_rules_test.go` are the best place to start.

## Saturday 31 October 2026

**Status page** 20:27  
:large_orange_circle: *Degraded performance*: some trips are not saving. We're investigating.

**Status page** 21:11  
:large_green_circle: *Monitoring*: a fix is in place and saving works again. We're watching closely.

## Sunday 01 November 2026

**Status page** 17:20  
:white_check_mark: *Resolved*: trip saving has been working normally since yesterday afternoon.

## Thursday 12 November 2026

**Code Review** 19:05  
*Ari Lee* opened a pull request: [Single-use invite links with request-access fallback](https://git.example.com/driftwood/api/pull/377)  
> App content  
> Review requested  
> driftwood/api · +388 −95 · 9 files changed · security label  
> Buttons (not usable here): Review, Approve, Snooze

> **Cam Nguyen** 19:16  
> :eyes:

> **Cam Nguyen** 19:40  
> Looks right. One question: what happens to links already sent before this ships?

> **Ari** 19:56  
> They keep working once, then become single use. Covered in the migration test.

> **Cam Nguyen** 20:08  
> Approved.

## Saturday 28 November 2026

**Status page** 15:57  
:large_blue_circle: *Scheduled*: new features rolling out today between 08:00 and 12:00. No downtime expected.
