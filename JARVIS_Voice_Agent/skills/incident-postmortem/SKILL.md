---
name: incident-postmortem
description: Facilitate a blameless 5-why root cause analysis for an incident or outage and file a structured postmortem into the vault.
---

# Incident Postmortem Instructions

Facilitate a blameless postmortem and produce a written document.

## Principles
- **Blameless:** Focus on systems and processes, not individuals.
- **Actionable:** Every finding must map to a concrete action item with an owner.
- **Honest:** A postmortem that whitewashes the incident is useless.

## Steps

1. **Gather facts** -- Ask the user for:
   - What happened? (user-visible impact)
   - When did it start and end?
   - How was it detected?
   - How was it resolved?
   If they mention related notes already exist in the vault (an incident channel log, prior similar incident, a runbook), use `consult_second_brain` to pull them in as source material rather than relying on memory of the conversation alone.

2. **Build a timeline** -- Reconstruct the sequence of events in chronological order: detection, response actions, resolution.

3. **Run 5-Whys** -- Starting from the user-visible symptom, ask "why?" recursively until you reach a systemic root cause (not a person). Typically 3-6 levels deep.

4. **Identify contributing factors** -- What conditions made the incident worse or harder to detect/resolve? (monitoring gaps, runbook gaps, unclear ownership, etc.)

5. **Draft action items** -- For each root cause and contributing factor, write a specific, assignable action item. Use the format: `[Owner] Action by [Date]`.

6. **Write the postmortem** using the template below.

7. **Ask** if they want it filed into the vault. If yes, use `consult_second_brain` to write it as a new note -- suggest a path like `Postmortems/YYYY-MM-DD-<slug>.md` unless they want it somewhere else.

## Template

```markdown
# Postmortem: <Incident Title>

**Date:** <YYYY-MM-DD>
**Severity:** P<1-4>
**Duration:** <X hours Y minutes>
**Author:** <name>
**Status:** Draft / Final

---

## Impact
<Who was affected and how? Quantify if possible.>

## Timeline
| Time | Event |
|------|-------|
| HH:MM | ... |

## Root Cause
<One paragraph. State the root cause clearly.>

### 5-Why Analysis
1. **Why** did users see X? -> Because Y
2. **Why** did Y happen? -> Because Z
3. ...
-> **Root cause:** ...

## Contributing Factors
- <factor 1>
- <factor 2>

## What Went Well
- <detection/response thing that worked>

## What Went Poorly
- <gap or failure in process/tooling>

## Action Items
| # | Action | Owner | Due |
|---|--------|-------|-----|
| 1 | ...    | ...   | ... |

## Lessons Learned
<1-3 sentences on the key insight from this incident>
```

## Constraints
- Never name individuals as root causes -- name processes, systems, or gaps.
- Action items must be specific and verifiable, not vague ("improve monitoring" -> "add alert for DB connection pool > 80%").
- If the user doesn't know an answer, write `[UNKNOWN -- investigate]` rather than guessing.
- Don't file anything into the vault without the user explicitly confirming -- draft it in chat first.
