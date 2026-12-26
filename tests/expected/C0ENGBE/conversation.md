# #eng-backend

Rendered from the archive by merge.py VERSION. Times are in UTC, the time zone of the computer that merged them.

## Saturday 12 September 2026

**Cam Nguyen** 18:31  
Proposal for shared-trip sync: keep per-field versions on each itinerary item, merge field by field, and fall back to last-write-wins per field. Notes: [Sync merge rules](https://docs.example.com/sync-merge-rules)

> **Ari** 18:54  
> Per-field makes sense. What about deletes racing with edits?

> **Cam Nguyen** 19:19  
> Delete wins, and the person whose edit was dropped gets the conflict note. Bea is designing it.

> **Omar** 19:41  
> We hit that race on the old notes sync. A tombstone with the delete time solved it, happy to dig up the PR.

> **Cam Nguyen** 20:01  
> Yes please!

> **Omar** 20:20  
> Here: [PR 812, tombstones for notes](https://git.example.com/driftwood/sync/pull/812)  
> > Link preview: git.example.com  
> > [Tombstones for deleted notes #812](https://git.example.com/driftwood/sync/pull/812)  
> > Keeps a deletion marker for 30 days so late edits can't bring a note back.

## Thursday 17 September 2026

**Ari** 21:10  
Reminder: anything touching the trips table needs a migration review from me or Cam. The table is big and a careless index costs us an outage.

**Cam Nguyen** 21:14  
Migration for the shared trips columns. Adds two nullable columns and one concurrent index:
```
alter table trips add column shared_at timestamptz;
alter table trips add column owner_id bigint;
create index concurrently trips_owner_id_idx on trips (owner_id);
```

> **Ari** 21:36  
> Looks good. Run the index outside peak hours, please.

> **Cam Nguyen** 21:51  
> Will do it tonight.

## Monday 21 September 2026

**Omar** 16:06  
Friday is my last day, as most of you know. Handover doc for the notes sync and the export job: [Omar handover](https://docs.example.com/omar-handover)

> **Ari** 16:30  
> Thank you for the excellent handover. You'll be missed here.

> **Cam Nguyen** 16:35  
> Taking the export job. Ping me if anything comes up after you go, I know where you'll be :wink:

## Tuesday 29 September 2026

**Ivan** 23:33  
Sync service config for the shared trips rollout. Bumping replicas and making retry explicit.  
📎 [sync-config.yaml](<attachments/F00031GBE_sync-config.yaml>)

> **Cam Nguyen** 23:58  
> Batch size 200 might be too big on mobile networks. Can we try 100 in staging?

> **Ivan** 30 September 2026 00:13  
> Sure, I'll run both and compare p95 latency.

> **Ivan** 30 September 2026 00:29  
> 100 is better: p95 410ms against 690ms with 200. Switching.

## Monday 12 October 2026

**Dee P** 17:50  
The mobile client sometimes sends the same change twice after a reconnect. Is the server idempotent on change IDs?

> **Cam Nguyen** 18:03  
> It is, as long as the client reuses the same change ID. Are you generating a new one on retry?

> **Dee P** 18:27  
> ...yes. Fixing on our side :facepalm:

> **Cam Nguyen** 18:48  
> Easy to miss. Adding a server-side warning log when we see a duplicate payload with a new ID.

## Sunday 25 October 2026

**Cam Nguyen** 20:17  
Retry helper for the sync client, so we stop hand-rolling backoff in five places.  
📎 [with_retry.py](<attachments/F00032GBE_with_retry.py>)

> **Kai** 20:42  
> Should the jitter be random? With five clients retrying at the same moment, fixed backoff lines them all up again.

> **Cam Nguyen** 20:55  
> Good point, adding full jitter. Thanks Kai.

> **Ari** 21:07  
> Nice catch for a week-one review.

## Thursday 29 October 2026

**Ari** 00:22  
Before beta: should we load-test the sync service with realistic shared trips? We've only tested single-owner trips.

> **Ivan** 00:31  
> Agree, but I can't get to it before Friday.

> **Sam** 00:55  
> Is it a beta blocker?

> **Ari** 01:17 _(edited)_  
> Not strictly. We'll watch the dashboards.

## Monday 02 November 2026

**Ivan** 19:03  
Postmortem for the sync incident is in the incident channel. Short version: one shared trip with 40 people produced a fan-out storm, and the retry helper wasn't deployed to the worker yet. Action items:
1. Load-test shared trips with 50 members
2. Cap fan-out per change
3. Deploy the retry helper everywhere

> **Ari** 19:24  
> Owning item 1. Should have done it before beta, that one's on me.

> **Cam Nguyen** 19:42  
> Owning 2 and 3.

## Monday 09 November 2026

**Ari** 23:34  
Load test results with 50-member trips: p95 stays under 600ms up to 3x launch traffic. Graph:  
📎 [load-test-p95.png](<attachments/F00033GBE_load-test-p95.png>)

> **Ivan** 23:42  
> :chart_with_upwards_trend: Good. Fan-out cap is visible in the graph, the old spike is gone.

> **Sam** 23:47  
> That's the evidence I needed for the go decision. Thanks.

## Wednesday 02 December 2026

**Cam Nguyen** 18:16  
Post-launch: sync error rate is 0.04%, the lowest it has ever been. The per-field merge is doing its job.

> **Ari** 18:25  
> :tada: Great work everyone.
