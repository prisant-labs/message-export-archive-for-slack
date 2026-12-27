# #product-launch

Rendered from the archive by merge.py VERSION. Times are in UTC, the time zone of the computer that merged them.

## Thursday 10 September 2026

**Sam** 16:08  
@Sam set the channel description: Everything about getting Driftwood 2.0 (shared trips) out the door.

**Sam** 16:14  
Welcome to #product-launch :wave: This is the home for Driftwood 2.0. The short version: people can plan a trip *together*, see one shared itinerary, and split costs without a spreadsheet.
Kickoff is Thursday at 10. Agenda and the one-pager: [Driftwood 2.0 one-pager](https://docs.example.com/driftwood-2-one-pager)  
📎 [driftwood-2-one-pager.pdf](<attachments/F00001CK1_driftwood-2-one-pager.pdf>)

> **Jo** 16:32  
> Excited about this one. Shared trips is the most requested thing in every support queue we have.

> **Gus** 16:46  
> Can confirm. "Can my partner edit the trip too?" is our number one ticket tag :sweat_smile:

> **Fay** 17:00  
> Do we have a working name for marketing yet, or is it just "shared trips"?

> **Sam** 17:18  
> "Shared trips" for now. Naming is on the kickoff agenda.

**Ari** 17:58  
Engineering estimate is in the doc. Rough shape:
• sync service changes: 3 weeks
• invites and permissions: 2 weeks
• cost splitting: 2 weeks
• mobile polish: ongoing
That gets us to a beta around day 50 if nothing explodes.

## Sunday 13 September 2026

**Sam** 18:03  
Kickoff notes, decisions in *bold*:
1. *Launch target is the week of day 80.* Beta about four weeks before.
2. *Cost splitting ships as "even split" only.* Custom splits come later.
3. Offline maps stay out of 2.0. @Dee P will spike it anyway so we know the cost.
4. Name: Fay and Max to bring three options next week.
Recording:  
📎 [kickoff-recording.mov](<https://fernwood-labs.example.com/files/U01SELF/F00002CK1/>)

> **Dee P** 18:28  
> Spike sounds good. I'll timebox it to three days.

> **Max (contractor)** 18:53  
> Happy to take the naming. Any words we definitely *don't* want?

> **Sam** 18:58  
> Anything that sounds like a social network. It's for planning, not posting.

> **Fay** 19:09  
> :100:

## Friday 18 September 2026

**Fay** 21:23  
Naming options, ranked by our gut:
1. *Trip Crew*
2. *Shared trips* (plain, safe)
3. *Plan Together*
Full write-up with the reasoning:  
📎 [naming-options.pdf](<attachments/F00003CK1_naming-options.pdf>)

> **Jo** 21:36  
> Plain wins for me. "Shared trips" says what it does.

> **Bea** 21:48  
> Agree. "Trip Crew" is fun but it reads like a feature for big groups only.

> **Max (contractor)** 22:03  
> Fair. I'll write the copy around "shared trips" and keep Trip Crew for the campaign line.

> **Sam** 22:17  
> Decision: the feature is *Shared trips*. Thanks both.

## Thursday 24 September 2026

**Ari** 18:17  
Status: sync service branch is up. Conflict handling works for itinerary items; costs are next. @Cam Nguyen is pairing with me on the merge rules.

**Cam Nguyen** 18:21  
The hard case is two people editing the same stop offline. Right now last write wins, which is fine for notes and terrible for times.

> **Bea** 18:29  
> What does the person see when we drop their change?

> **Cam Nguyen** 18:38  
> Today, nothing. That's the bit I don't like.

> **Bea** 18:50  
> Let's show a small "Your change to *Dinner* was replaced by Ari's" note. I'll mock it.

> **Sam** 19:04  
> +1, silent data loss is the thing that would actually hurt trust.

## Thursday 01 October 2026

**Eli** 23:49  
Test plan for shared trips is ready for review. Biggest risks I see: offline edits, invite links forwarded to the wrong person, and currency rounding in splits.  
📎 [shared-trips-test-plan.pdf](<attachments/F00004CK1_shared-trips-test-plan.pdf>)

> **Hana** 02 October 2026 00:03  
> For rounding, which currency has the worst case? JPY has no minor unit, which trips up a lot of splitters.

> **Eli** 02 October 2026 00:05  
> Good one. Adding JPY and KWD (three decimals) to the matrix.

> **Cam Nguyen** 02 October 2026 00:12  
> We store minor units as integers so it *should* be fine, but "should" is doing a lot of work there.

## Thursday 08 October 2026

**Sam** 16:35  
Two weeks to beta. Where we are:
• Itinerary sync: done
• Invites: in review
• Cost splitting: in progress, needs design sign-off
• Conflict notes: designed, not built
Anything blocked? @launch-crew

> **Kai** 16:49  
> Not blocked, but I start Monday and would love a starter ticket in this area.

> **Ari** 16:55 _(edited)_  
> @Kai welcome in advance! The invite email template is a nice first one.

> **Dee P** 17:04  
> Offline maps spike result: doable, about 5 weeks. Confirms we leave it out of 2.0.

## Monday 19 October 2026

**Kai** 17:09  
@Kai has joined the channel

**Kai** 17:12  
Hi all, first day :wave: Excited to be here. Picking up the invite email template today.

> **Sam** 17:37  
> Welcome Kai! The template copy is in Max's doc, ping him with questions.

> **Max (contractor)** 17:57  
> Doc is here: [Invite copy v3](https://docs.example.com/invite-copy-v3). Comments welcome.

## Friday 23 October 2026

**Sam** 22:17  
Beta plan:
• 200 people from the waitlist, invites go out day 50
• Feedback form in the app, plus a #beta-feedback label in support
• Daily check of sync errors and crash rate
> We stop the beta if sync errors go above 0.5% of trips for a day.
@Hana can you set up the dashboard?

> **Hana** 22:21  
> Yes. I'll have a first version by Thursday.

> **Hana** 22:24  
> Dashboard is live: [Shared trips beta](https://analytics.example.com/d/shared-trips-beta)  
> 📎 [beta-dashboard.png](<attachments/F00005CK1_beta-dashboard.png>)

## Thursday 29 October 2026

**Sam** 15:46  
Beta invites are going out now :rocket:

**Gus** 18:46  
First beta feedback is in. People love the shared itinerary. Two people already asked about custom splits.

> **Sam** 19:06  
> Expected. Logging them, not changing scope.

> **Gus** 19:10  
> One bug report: a beta tester in Japan sees costs rounded to two decimals.  
> 📎 [jpy-rounding-bug.png](<attachments/F00006CK1_jpy-rounding-bug.png>)

> **Eli** 19:18 _(also sent to the channel)_  
> Reproduced. JPY shows ¥1,234.50 in the split view. Filed as a blocker for launch.

> **Cam Nguyen** 19:20  
> My fault, the formatter ignores the currency's minor unit. Fix is small.

**Eli** 19:18 _(also sent to the channel)_  
Reproduced. JPY shows ¥1,234.50 in the split view. Filed as a blocker for launch.

## Saturday 31 October 2026

**Ari** 20:44  
Heads up: we have a sync incident in progress, details in #inc-sync-outage. Beta is paused until it's resolved.

## Monday 02 November 2026

**Ari** 02:16  
Sync incident resolved, beta resumed. Postmortem to follow.

## Friday 06 November 2026

**Bea** 19:05  
Final cost-splitting screens for sign-off. Changes since last week: bigger totals, "who owes who" in plain words, and the settle-up button moved to the bottom.  
📎 [split-summary-v4.png](<attachments/F00007CK1_split-summary-v4.png>) 📎 [settle-up-v4.png](<attachments/F00008CK1_settle-up-v4.png>)

> **Sam** 19:10  
> Signed off. The plain-words summary is so much better than the table.

> **Jo** 19:24  
> Agree. Ship it.

> **Dee P** 19:33  
> Mobile build has these by Wednesday.

## Wednesday 11 November 2026

**Eli** 17:23  
Bug bash results: 31 bugs filed, 4 launch blockers, 3 already fixed. Spreadsheet: [Bug bash, shared trips](https://sheets.example.com/bug-bash-shared-trips)

> **Sam** 17:41  
> Which one is the scariest?

> **Eli** 17:45  
> Invites: forwarding a link lets the second person join even after the first used it. Security-ish.

> **Ari** 17:58  
> On it today. Links become single use, with a "request access" fallback.

> **Eli** 18:00  
> Verified fixed on staging.

## Wednesday 18 November 2026

**Fay** 22:03  
Launch comms draft: blog post, email to everyone, and a short video. Max's copy is in, screenshots needed from @Bea.  
📎 [launch-comms-plan.pdf](<attachments/F00009CK1_launch-comms-plan.pdf>)

> **Bea** 22:24  
> Screenshots by Friday.

> **Fay** 22:45  
> Here's the hero image I'm thinking for the blog.  
> 📎 [blog-hero-draft.png](<attachments/F00010CK1_blog-hero-draft.png>)

> **Lena** 22:53  
> Love it. Could the trip card use the real app font? It reads a bit generic at the moment.

> **Fay** 23:12  
> Good catch, fixing.

## Tuesday 24 November 2026

**Sam** 18:33  
Launch day run sheet, also in the snippet below. Go or no-go call at 08:00 on launch day.  
📎 [launch-run-sheet.txt](<attachments/F00011CK1_launch-run-sheet.txt>)

> **Ari** 18:54  
> Rollback plan: flag off. Data written by shared trips stays readable by old clients, we tested that.

> **Ivan** 19:07  
> I'm on call that day. @oncall pages go to me first, then Cam.

## Saturday 28 November 2026

**Sam** 16:05  
*Go.* Flag to 10% now. @launch-crew

**Hana** 17:40  
10% looks healthy. Sync errors 0.08% of trips, crash rate flat.

**Sam** 18:05 _(not seen in a later capture)_  
Flag to 50%.

**Sam** 20:05  
Flag to 100% :tada: Shared trips is live for everyone.

> **Jo** 20:18  
> Proud of this team. Thank you all.

> **Fay** 20:26  
> Blog post and email are out: [Introducing shared trips](https://blog.example.org/introducing-shared-trips)  
> > Link preview: blog.example.org  
> > [Introducing shared trips in Driftwood](https://blog.example.org/introducing-shared-trips)  
> > Plan a trip together, keep one itinerary, and split costs without a spreadsheet.

> **Gus** 20:47 _(also sent to the channel)_  
> Support queue is calm so far. Three "how do I invite" questions, all answered by the help article.

**Gus** 20:47 _(also sent to the channel)_  
Support queue is calm so far. Three "how do I invite" questions, all answered by the help article.

## Monday 30 November 2026

**Hana** 17:20  
First 48 hours: 18% of active planners created a shared trip, and shared trips have twice as many itinerary items on average. Details:  
📎 [launch-48h.png](<attachments/F00012CK1_launch-48h.png>) 📎 [shared-trips-week1.sql](<attachments/F00013CK1_shared-trips-week1.sql>)

> **Sam** 17:22  
> That's well above the 10% we hoped for.

> **Jo** 17:28  
> Can we break it down by plan? Curious whether free users share more.

> **Hana** 17:42  
> Free users share slightly more, 19% against 16%. The SQL is in the snippet if anyone wants to rerun it.

## Saturday 05 December 2026

**Sam** 00:04  
Retro on Thursday. Add notes before then: what went well, what didn't, what we'd change. [Retro board](https://board.example.com/shared-trips-retro)

> **Ari** 00:15  
> Went well: the beta caught the rounding bug and the invite bug. Didn't: the sync incident, we should load-test before inviting people.

> **Bea** 00:22  
> Went well: conflict notes. Nobody complained about lost edits, which was my biggest worry.

> **Eli** 00:30  
> Didn't: the bug bash was too late. Two weeks earlier would have been calmer.

> **Gus** 00:33  
> Went well: the help article was ready on day one. Support was quiet.

> **Gus** 09 December 2026 15:59  
> Late reply on an older thread: one more customer asked about this today.

## Monday 07 December 2026

**Sam** 19:42 _(edited)_  
Retro summary:
Next up is custom splits, then offline maps. Thanks everyone, this was a good one. (Update: numbers corrected after a recount.)  
📎 [shared-trips-retro.pdf](<attachments/F00014CK1_shared-trips-retro.pdf>)

## Wednesday 09 December 2026

**Gus** 15:10  
Support update: 40 tickets about shared trips this week, 31 of them asking for custom splits. Adding them to the request tracker.

**Hana** 15:14  
Week two numbers are in: 21% of active planners have now created a shared trip.

**Sam** 15:19  
Custom splits scoping on Tuesday with @Bea and @Ari. Bring your favourite support tickets.

**Fay** 15:23  
The launch video passed 10,000 views :tada:

**Eli** 15:26  
Regression run on the 2.9.2 build is clean, nothing new.

**Dee P** 15:30  
Android widget for upcoming trips is in review. Screenshots in #design-crit later today.

**Kai** 15:34  
Small fix shipped: the invite email now shows the trip's dates in the right time zone.

**Ari** 15:39  
Reminder: no deploys on Friday afternoon this week, half the team is out.

**Jo** 15:42  
Thanks again everyone. Board was very happy with the launch numbers.

**Cam Nguyen** 15:47  
Sync error rate still under 0.05%. Quiet week, the best kind.

**Bea** 15:50  
Custom splits sketches coming Monday. Early, please be brutal.

**Max (contractor)** 15:55  
Help article for shared trips is now in Portuguese and Spanish too.
