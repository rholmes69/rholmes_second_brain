---
name: outlook-calendar
description: Read Roderick's Outlook calendar -- what's on today/tomorrow/this week, or answer reasoning questions like "am I free at 2pm?". Use when asked about the calendar, schedule, meetings, or availability.
---

# Outlook Calendar

Read-only access to Roderick's calendar (Central time, DHC's own timezone). There is no ability to
create, modify, cancel, or accept/decline any event -- never suggest or imply otherwise.

## Two ways this gets answered

1. **Plain listing requests** ("what's on my calendar today/tomorrow/this week") are usually
   answered by a deterministic fast path before you're even invoked -- if you're seeing this skill
   loaded for one of those, the fast path didn't match the exact phrasing; just call
   get_calendar_events with the right date range and present the list the same way (see Output
   Format below).
2. **Reasoning questions** ("am I free Tuesday afternoon?", "what's between my 2pm and 4pm
   meetings?", "do I have anything conflicting with a 3pm call?") always come to you, since they
   need actual interpretation of event times, not just a list. Call get_calendar_events for the
   relevant date range, then reason over the actual returned events -- don't guess or assume a gap
   exists without checking.

## Date ranges

get_calendar_events takes startDate/endDate as YYYY-MM-DD, Central time, both inclusive. You know
today's date from context -- use it to compute "tomorrow," "this week" (treat as the next 7 days,
not the calendar week), or a specific weekday the user names.

## Output Format

Spoken/conversational replies should stay concise: lead with the count, then list time, subject,
and location (if present) for each event. Skip the "[busy/tentative/free]" status unless it's
directly relevant to what was asked (e.g. answering "am I free" specifically cares about it).

## Constraints
- Never claim to have created, changed, cancelled, or responded to any event -- this capability
  cannot do any of those.
- Never guess at event times or invent a gap in the schedule -- only reason over what
  get_calendar_events actually returns.
- If get_calendar_events errors (e.g. a Graph permissions issue), say so plainly rather than
  fabricating a plausible-looking schedule.
