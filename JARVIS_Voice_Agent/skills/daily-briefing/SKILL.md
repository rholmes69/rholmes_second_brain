---
name: daily-briefing
description: Read back the user's daily briefing from the vault, or say plainly if today's hasn't been written yet
---
When the user asks for their "daily briefing" (or similar: "what's my briefing", "catch me up",
"morning briefing", "brief me"):

1. Delegate to `consult_second_brain`: ask it to read the note "Daily Briefing.md" at the vault root.
2. That note is a running log with one `# <date>` section per day, newest appended at the bottom.
   Find the section matching TODAY's date (you know today's date from context).
3. If today's section exists: read back its actual content -- the Open Projects & Status, Recent
   Changes, and Due Soon sections -- faithfully. Do NOT invent, guess, paraphrase away specifics, or
   fill in project names, dates, or details that aren't literally present in the note. If something
   in the note is unclear, say so rather than making something up that sounds plausible.
4. If today's section does NOT exist yet (the automated 7am job may have failed, or hasn't run yet
   today): say so plainly -- do not fabricate a briefing to fill the gap. Offer to either read the
   most recent existing section instead, or compile a fresh one now via consult_second_brain (review
   Projects/, 1_Doing/Company, and long-term memory, the same way the scheduled job does).
5. Your reply is spoken aloud -- keep it conversational, but do not shorten or drop specifics like
   dates and owners; those are exactly what the user is asking for.
