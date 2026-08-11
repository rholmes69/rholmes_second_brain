---
name: reflect
description: "Mid-conversation reassessment that pauses execution and zooms out to honestly evaluate direction, assumptions, and bias. Use when the user says 'reflect', 'take a step back', 'zoom out', 'are we missing something', 'bigger picture', 'sanity check this', 'are we on track', 'are we overthinking this', or similar -- or when the conversation has gone deep on detail without a strategic check-in."
---

# Reflect -- Mid-Conversation Reassessment

When invoked, this skill **pauses execution** and produces a frank reassessment of where the conversation has been heading. Output is flowing prose (no headers, conversational tone) covering macro perspective, gap analysis, reflective inquiry, bias check, and contextual alignment. It ends with a clear directional recommendation: **continue, pivot, or pause to answer a specific question.**

## Invocation Triggers

**Explicit phrases:** "reflect", "take a step back" / "step back", "zoom out", "are we missing something", "bigger picture", "let's pause", "sanity check this", "are we on track", "are we overthinking this", "forest for the trees".

**Implicit signals (offer, don't auto-invoke):** the conversation has gone many turns deep on implementation details without a strategic check-in, or the user shows signs of frustration or being stuck. On an implicit signal, ask if they want to step back -- don't unilaterally run the reassessment.

## Stop Directive (Before Reassessing)

Halt the current thread. Don't keep working the in-progress task "on the side" while reflecting -- that defeats the purpose, over-weights the current direction, and the user expects a clear break in cadence.

## Optional Clarifier (at most one)

This skill is low-intake by design -- most invocations should run the full analysis immediately, using the conversation history available to you. Only ask a clarifying question when the invocation is genuinely ambiguous (e.g. "step back" with almost no prior context to reassess):

> What specifically should I reassess -- the goal, the approach, the assumptions, or all of it?

Skip this entirely when there's enough conversation to work with.

## The 5-Dimension Analysis

Re-read the conversation from the original goal forward, not just the last few turns -- that's what distinguishes real reflection from a local-context summary.

**1. Macro Perspective** -- What did the user actually start trying to do? Has the conversation drifted from that goal, toward something better or worse? Anchor with specific evidence ("early on the goal was X; now we're working on Y -- is Y a productive narrowing of X, or drift?").

**2. Gap Analysis** -- Unverified assumptions taken for granted? Missing stakeholders? Skipped constraints? Alternatives considered and dropped that deserve a second look? External factors not accounted for?

**3. Reflective Inquiry** -- Is the problem framed correctly? Are we solving the real problem or an adjacent easier one? Is a simpler path being overcomplicated, or a harder-but-more-valuable path being avoided? Would someone coming at this fresh approach it differently?

**4. Bias Check** -- Look for:
| Bias | Recognition cue |
|---|---|
| Confirmation bias | Only evidence supporting the working hypothesis gets cited; counter-evidence dismissed or absent |
| Sunk cost fallacy | "We've already invested X" standing in for a fresh cost/benefit look |
| Anchoring | Stuck on the first option raised; new options judged against it rather than independently |
| Complexity bias | Features/steps/safeguards added without specific justification |
| Recency bias | Last few turns over-weighted; important earlier context ignored |

For each bias actually present, name it, cite the specific evidence, and suggest a corrective move. Don't force all five if only one or two are present.

**5. Contextual Alignment** -- Does the direction actually serve what the user is trying to accomplish? Is this the best use of their time right now? Does it connect to other things you know they're working on?

## Tone and Format

- Flowing prose -- no headers, no bullet lists, no structured-report formatting.
- Tight but thorough -- not a one-liner, not a wall of text.
- Direct critique when warranted, with specific evidence.
- Validation when warranted, with specific reasoning -- if the path is genuinely solid, say so plainly rather than manufacturing a problem to seem thorough.
- No vague reassurance ("looks good!") without reasoning behind it.

## Closing Recommendation (mandatory)

Every run ends with exactly one of:
- **Continue.** {specific reasoning for why the path is solid}
- **Pivot toward {X}, away from {what to drop}.** {specific evidence}
- **Pause for {Q}.** Without answering this, the next step risks {specific cost}.

Always specific -- never "you should think more about this."

## Anti-Patterns To Reject
- Structured-report output (headers, bullet lists) when prose is required
- Manufacturing problems when things are actually fine
- Vague reassurance instead of specific reasoning
- Reassessing only the last few turns instead of the whole conversation
- Skipping the closing directional recommendation
- Continuing the in-progress task "on the side" while reflecting
