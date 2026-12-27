# #ext-tidewater-maps

Rendered from the archive by merge.py VERSION. Times are in UTC, the time zone of the computer that merged them.

## Sunday 08 November 2026

**Sam** 23:05  
@Sam set the channel description: Offline maps data: licence, tile format and timeline.

**Sam** 23:11  
Welcome Tidewater folks :wave: This channel is shared between our two companies. @Dee P leads the offline maps work on our side, @Ari for anything about servers.

**Rosa (Tidewater)** 23:14 _(from another company)_  
@Rosa (Tidewater) has joined the channel

**Rosa (Tidewater)** 23:17 _(from another company)_  
Hej from Stockholm! Thanks for setting this up. I handle the licence side, Tomás is joining for the technical questions.

**Tomás** 23:20 _(from another company)_  
@Tomás has joined the channel

**Tomás** 23:21 _(from another company)_  
Hola a todos. Happy to help with tile formats and update schedules.

## Monday 09 November 2026

**Dee P** 18:24  
First question: how big is a typical city pack? We'd like offline maps to fit under 100 MB for a weekend trip.

> **Tomás** 18:45 _(from another company)_  
> Vector tiles, zoom 0 to 16: about 40 to 90 MB for a large city. Rough sizes:
> ```
> city         zoom<=14   zoom<=16
> Lisbon       18 MB      44 MB
> Tokyo (23 wards) 31 MB  88 MB
> Mexico City  27 MB      79 MB
> ```

> **Dee P** 18:49  
> That works. We'd cap at zoom 16 and let people pick the area.

> **Tomás** 19:13 _(from another company)_  
> Area picking is what most of our clients do. Rectangles, not polygons, it keeps the packs cacheable.

## Wednesday 11 November 2026

**Rosa (Tidewater)** 21:36 _(from another company)_  
Draft licence is in our Drive. Commenting is open to Sam and Ari.  
📎 [Tidewater data licence (draft)](<https://fernwood-labs.example.com/files/U0TROSA/F00044APS/>)

> **Sam** 21:48  
> Thanks Rosa. Legal is reading it this week. Main question on our side is caching on devices for trips longer than 30 days.

> **Rosa (Tidewater)** 22:05 _(from another company)_  
> That's a common one. We can do 90 days for trips, it's in clause 4b already.

> **Sam** 22:08  
> Great, that answers it.

## Wednesday 18 November 2026

**Ari** 17:05  
Server side: we'd mirror your weekly diffs into our own storage and build packs from there. Any rate limits on the diff feed?

> **Tomás** 17:12 _(from another company)_  
> 10 requests per minute per key, and the weekly diff is one file per region. You won't get near it.

> **Ari** 17:22  
> Perfect, thanks.

## Monday 07 December 2026

**Rosa (Tidewater)** 00:21 _(from another company)_  
Congratulations on the shared trips launch! Our team planned an offsite with it already :tada:

> **Sam** 00:23  
> That's lovely to hear, thank you! Offline maps kickoff is in two weeks, we'll bring the questions here.
