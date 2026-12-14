---
name: task-decomposer
description: Break a vague project goal or feature request into a scoped task list with acceptance criteria, dependencies, and effort estimates, and optionally file it to the vault.
---

# Task Decomposer Instructions

Turn a fuzzy request into a concrete, executable task list.

## Input
The user provides a goal or vague directive (e.g., "get the new patient intake form rolled out", "reduce no-show rate", "clean up the shared drive").

## Steps

1. **Clarify scope** -- If the request is clear enough to start, skip to step 2. Otherwise ask one round of clarifying questions covering:
   - Who is this for? (a team, a role, the whole practice)
   - What does "done" look like?
   - What's explicitly out of scope?
   - Any hard constraints? (deadline, budget, who has to sign off)

2. **Check for existing context** -- Use `consult_second_brain` to search the vault for any existing project notes, prior attempts, or related standing decisions on this topic. Don't assume none exist -- surface anything relevant before decomposing from scratch, so the task list doesn't duplicate or contradict something already recorded.

3. **Decompose into tasks** -- Break the request into discrete, independently-completable tasks. Each task should:
   - Be completable in one sitting or less
   - Have a clear start state and end state
   - Be assignable to a single person

4. **Add acceptance criteria** -- For each task, write 1-3 checklist-style criteria that define when it's done.

5. **Identify dependencies** -- Note which tasks must be completed before others can start.

6. **Estimate effort** -- Label each task: XS (<30min), S (<2hr), M (<half day), L (<1 day), XL (needs further decomposition).

7. **Output the task list** using the template below.

8. **Ask** if they want it filed into the vault via `consult_second_brain` (e.g. as a project note) rather than just left in chat.

## Template

```markdown
## Task List: <Goal Name>

**Goal:** <one sentence>
**Out of scope:** <what won't be touched>
**Definition of done:** <criteria>

---

### Tasks

#### T1: <Task Title> [S]
**What:** <1-2 sentences>
**Acceptance criteria:**
- [ ] <criterion 1>
- [ ] <criterion 2>
**Depends on:** none / T2, T3

#### T2: <Task Title> [M]
...

---

### Dependency Order
T1 -> T3 -> T5
T2 -> T4 -> T5

### Effort Summary
Total estimated: ~X days | XS: N, S: N, M: N, L: N, XL: N (flag for re-decomposition)
```

## Constraints
- If any task is XL, stop and decompose it further before outputting.
- Don't include tasks that are already done or explicitly out of scope.
- Prefer 5-10 tasks; if you land on more than 15, look for natural groupings instead.
- Don't invent requirements -- if something is unclear, note it as an open question rather than assuming.
