# Notes to yourself (Sam)

Rendered from the archive by merge.py VERSION. Times are in UTC, the time zone of the computer that merged them.

## Thursday 10 September 2026

**Sam** 14:51  
To do this week:
• one-pager for shared trips
• kickoff agenda
• ask Omar about the export job before he leaves
• ~book dentist~ done

## Thursday 17 September 2026

**Sam** 05:11  
Query for counting trips with more than one member. Remember: `members > 1 && status <> 'deleted'`
```
select count(*) from trips
where member_count > 1 and status <> 'deleted' and created_at >= now() - interval '7 days';
```

**Sam** 05:14  
jq to pull shared trips out of the API dump:
```
jq '.items[] | select(.members | length > 1) | {id, name, members: (.members | length)}' < trips.json > shared.json
```

## Monday 12 October 2026

**Sam** 15:08 _(edited)_  
Questions for the beta survey (draft, don't share yet):
1. How did you plan trips with others before?
2. What's the first thing you did in a shared trip?
3. What almost made you give up?
4. Would you pay for custom splits?

## Thursday 26 November 2026

**Sam** 07:43  
Launch day reminders for future me: breathe, read the run sheet, eat lunch.

## Tuesday 08 December 2026

**Sam** 16:02  
Custom splits: start by reading the 230 launch week tickets in #support, not by sketching.
