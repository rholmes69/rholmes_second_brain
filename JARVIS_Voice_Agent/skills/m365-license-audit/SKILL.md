---
name: m365-license-audit
description: Find Microsoft 365 Business Basic license holders with no recorded activity (Exchange/OneDrive/SharePoint/Teams) in 90+ days -- candidates for license reclamation. Use when asked about unused licenses, license audits, who hasn't logged in, freeing up M365 seats, or similar.
---

# M365 License Audit

Delta Health Center has 300 total Microsoft 365 Business Basic seats. When asked to find unused
licenses, check for inactive accounts, or free up seats:

1. Call find_unused_licenses with the requested cutoff (default 90 days if the user doesn't specify one).
2. Present the results clearly:
   - Lead with the summary: how many Business Basic seats are currently assigned (out of the 300
     total), and how many of those are inactive-90-days-plus candidates.
   - List each candidate: name, email, and how long since their last recorded activity (or "no
     activity ever recorded").
   - The tool already sorts longest-inactive first -- keep that order.
3. Always frame these as candidates for a human to review and decide on -- never suggest or imply
   that a license was removed, will be removed automatically, or that you can remove one. This
   capability is report-only by design; pulling someone's license is a real access-breaking action
   for whoever holds it, and must go through a human decision, not you.
4. If asked to narrow the scope (e.g. a different cutoff like 60 or 120 days, or "just show me the
   ones who've never had any activity at all"), call the tool again with the adjusted cutoff, or
   filter the already-returned results yourself before presenting them.

## Output Format

Spoken/conversational replies should stay concise -- lead with the count, then list names briefly,
without reading out every email address unless asked. For a written note (if asked to file this in
the vault via consult_second_brain), use a table:

| Name | Email | Last Activity | Days Inactive |
|------|-------|----------------|----------------|
| ... | ... | ... | ... |

## Constraints
- Never claim to have removed, disabled, or reassigned a license -- this capability cannot do any
  of those, and never should be described as doing so.
- Never guess or estimate activity dates -- only report what find_unused_licenses actually returns.
- If find_unused_licenses errors (e.g. a Graph permissions issue), say so plainly rather than
  fabricating a plausible-looking result.
