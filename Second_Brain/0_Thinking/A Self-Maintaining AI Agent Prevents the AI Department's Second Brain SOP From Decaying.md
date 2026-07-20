# A Self-Maintaining AI Agent Prevents the AI Department's Second Brain SOP From Decaying

Every SOP decays the same way: it gets written once, gets used for a while, and then quietly stops matching how the work actually happens. Nobody owns the job of noticing the drift, so the document sits there being wrong until someone hits a costly enough mistake to justify a rewrite.

The Second Brain SOP for the AI Department does not have to follow that pattern, because the system already produces the signal needed to catch drift: every time an employee's output in `1_Doing/Employee/` gets reused, approved, or corrected, that is evidence about whether the current SOP is still accurate. An agent watching that signal — not a person doing a quarterly audit — can flag when employee-layer practice has diverged from the company-layer SOP and propose the update.

Concretely, this means defining promotion triggers now rather than leaving "update the SOP" as a vague future task:

- An Employee-layer output gets used unmodified three or more times → flag as a candidate for promotion to `1_Doing/Company/`.
- An Employee-layer output is explicitly approved by the Director of AI → promote directly.
- A Company-layer SOP is contradicted by employee practice twice in a row → flag the SOP itself as stale, not the employee's deviation.

Open question: who is the approval gate for promotion — does every promotion need Director of AI sign-off, or only ones that touch banned vocabulary / formatting constraints, with the rest auto-promoting on the trigger rules above?

Related: [[Module 4 Ingestion Workflow]] (the claude.md mechanism this note operationalizes).
