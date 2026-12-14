---
name: capture
description: "Capture and organize a chaotic brain dump into a structured, actionable system with zero information loss. Use whenever the user says 'capture this', 'brain dump', 'let me dump some ideas', 'here's everything on my mind', 'idea dump', 'let me get this out of my head', or pastes/dictates a long unstructured block of mixed ideas, tasks, and plans -- even without using those exact words."
---

# Capture -- Brain-Dump Organizer

A fast-to-action skill for turning an unstructured stream of thoughts, tasks, and ideas into a clean four-section actionable system with zero information loss.

## Invocation Triggers

**Explicit phrases:** "brain dump", "capture this", "let me dump some ideas", "here's everything on my mind", "idea dump", "let me just get this out of my head", "I need to organize my thoughts", "here's what I'm thinking".

**Implicit signals:** the user pastes or dictates a long unstructured block covering 3+ unrelated topics, with no organizing framing. Run the skill directly on an implicit trigger -- don't ask "want me to organize this?" first. The dump itself is the request.

## Operating Principles

1. **Capture everything.** Zero loss. Trivial items go in; the user prunes later. Never silently drop something because it seemed unimportant.
2. **Preserve voice.** If the user said "build something crazy with AI," don't restate it as "Explore innovative AI-driven solutions." Keep their casual register and energy.
3. **Match output complexity to input.** A 5-item dump does not get forced into the full four-section format -- see Compressed Output Pattern below.
4. **Be honest about ambiguity.** If unsure what something means, flag it. Don't guess silently.
5. **No action without approval.** The only immediate action is the organization itself. Every offer in Section 4 waits for the user's explicit pick.

## Mid-Organization Clarifier (at most one)

No upfront intake -- start organizing immediately. The *only* time to pause and ask is when a single item is genuinely ambiguous between a one-shot *task* and a multi-step *project*, and getting it wrong would meaningfully change the output. In that case, ask one question:

> Quick check -- is [X] a one-shot task or a bigger project? Want to make sure I don't bury it as a task or blow it up into more structure than it needs.

If the dump is unambiguous, skip the clarifier entirely. Never ask more than one question, and never ask it up front before organizing.

## Section 1: Projects & Ideas

Cluster related items into themed projects where natural clustering exists. Also holds standalone creative sparks, half-formed concepts, and "what if" thoughts. Embedded decisions (`Decide: X or Y`) and open questions (`Q: ...`) stay *within* the relevant project -- don't extract them into a separate top-level category.

**Format per project:**
```
### {Project name in the user's own words}

- {component / sub-idea}
- {component}
- Q: {open question this project needs answered}
- Decide: {decision this project requires}
```
Use the user's own words for the project name. Don't corporate-ify "ai dating app for ferrets" into "AI-Powered Pet Companion Platform."

## Section 2: Tasks

Flat, scannable, action-oriented. Includes explicit todos, decisions framed as `Decide: ...`, and open questions framed as `Resolve: ...`. If a task belongs to a Section 1 project, append `[Project: X]`.

```
- {task in imperative voice}  [Project: X if related]
- Decide: {decision}  [Project: X if related]
- Resolve: {open question}
```

## Section 3: Connections

Where this skill earns its keep -- and where fabrication is forbidden.

**Workflow:**
1. Use `consult_second_brain` to search the vault for notes, projects, or prior thinking that overlap with items in the dump -- by keyword, not guesswork.
2. Match dump items to what comes back: existing project notes, related decisions already on record, overlapping in-progress work.
3. Surface dependencies *within* the dump itself -- items that affect each other, shared themes, ordering implications.
4. If the vault search comes back empty, or `consult_second_brain` is unavailable for some reason, say so plainly. Never invent a plausible-sounding connection to fill the section.

**Hard rule:** only surface connections actually found via `consult_second_brain`. If none exist:
> **Connections:** No connections found in the vault.

## Section 4: How I Can Help

Concrete offers, not abstract possibilities. Every offer says what would be produced *and* where it would go (usually: filed into the vault via `consult_second_brain`).

| Right pattern | Anti-pattern |
|---|---|
| "I can draft a project note for this and file it as `Projects/Q3 Launch.md`." | "You might want to look into this more." |
| "I can turn this into a task list with owners and file it in the vault." | "Maybe think about next steps." |

End with the directive question:
> **Which of these should I tackle?**

## Compressed Output Pattern

When the dump has **5 or fewer items** and they're unrelated (no natural clustering), skip the four-section format and use:

```
## What I heard

- {item}
- {item}

## How I can help

- {concrete offer with what + where}

Which should I tackle?
```

## Approval Gate

After delivering the sections (full or compressed):
- Wait for the user's explicit pick before doing anything else -- especially before writing anything to the vault.
- If they say "go" without picking a specific offer, honor it, but call out any items you weren't fully sure about first.

## Anti-Patterns To Reject
- Fabricating vault connections that weren't actually returned by `consult_second_brain`
- Dropping items deemed "trivial" -- capture everything, let the user prune
- Corporate-ifying the user's casual language
- Forcing the four-section structure on a small, simple dump
- Acting on a Section 4 offer immediately without approval
- Splitting decisions/questions into their own top-level category instead of embedding them in the relevant project
- Vague Section 4 offers ("you might want to consider...")
- Asking more than one clarifying question, or asking it up front
