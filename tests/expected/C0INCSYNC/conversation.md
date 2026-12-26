# #inc-sync-outage

Rendered from the archive by merge.py VERSION. Times are in UTC, the time zone of the computer that merged them.

## Saturday 31 October 2026

**Pager Alerts** 20:24  
[FIRING] Sync error rate above 2% for 5 minutes  
> App content  
> Sync error rate high  
> sync-worker error rate 4.8% (threshold 2%)  
> Service: sync-worker  
> Severity: P1

**Ivan** 20:25  
Ack. Looking. @oncall

**Ivan** 20:28  
Errors are all from shared trips. Worker queue depth is climbing fast.

**Cam Nguyen** 20:30  
Joining. Looks like one trip is producing thousands of change events per second.

> **Cam Nguyen** 20:53  
> Trip has 40 members. Each change fans out to every member, and failures retry without backoff.

> **Ivan** 21:10  
> So we're retrying the storm into a bigger storm. Can we pause that trip?

> **Cam Nguyen** 21:12  
> Yes, there's a per-trip kill switch from the beta. Flipping it.

**Ivan** 21:18  
@Ivan has renamed the channel from "inc-sync-errors" to "inc-sync-outage"

**Ivan** 21:19  
Queue depth falling after pausing the trip. Errors down to 1.1%.

**Ari** 21:23  
Pausing the beta invite flow too until we understand it. Posted in #product-launch.

**Gus** 21:35  
Support has 6 tickets about "my trip won't save". Can I say anything yet?

> **Ivan** 21:54  
> "We found the problem and a fix is in progress. Your changes are saved on your phone and will sync once it's fixed." True for all six.

> **Gus** 21:56  
> Thanks, sending that.

**Pager Alerts** 22:26  
[RESOLVED] Sync error rate above 2% for 5 minutes  
> App content  
> Sync error rate normal  
> sync-worker error rate 0.3%  
> Service: sync-worker  
> Severity: P1

**Cam Nguyen** 22:31  
Deploying the retry helper to the worker now. It was only on the API until today.

**Cam Nguyen** 22:56  
Deployed. Unpausing the big trip in staging first.

> **Eli** 23:16  
> Ran the 40-member scenario on staging three times. No storm, changes arrive within two seconds.

> **Cam Nguyen** 23:25 _(also sent to the channel)_  
> Unpausing in production. Watching.

**Cam Nguyen** 23:25 _(also sent to the channel)_  
Unpausing in production. Watching.

## Sunday 01 November 2026

**Ivan** 17:14  
Overnight: no alerts, error rate 0.06%. I'm calling this resolved.

**Ivan** 17:18  
@Ivan set the channel topic: RESOLVED. Postmortem linked in the last message.

> **Jo** 17:35  
> Thanks for the calm handling, all. Customers got a clear message within 30 minutes, that's what matters.

**Ari** 18:05  
Beta resumes this afternoon.

## Monday 02 November 2026

**Ivan** 18:46  
Postmortem: [Sync fan-out storm, day 52](https://docs.example.com/postmortem-sync-fanout)  
📎 [postmortem-sync-fanout.pdf](<attachments/F00034YNC_postmortem-sync-fanout.pdf>)
