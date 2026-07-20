# An AI Helpdesk Agent Resolves DHC IT Issues Without Waiting on Human Ticket Triage

Most IT helpdesk delay is not repair time, it is queue time: an employee logs an issue, waits for a human to triage it, waits again for the right technician to pick it up. For a narrow but common class of issues — password resets, VPN access, M365 permissions, printer/device connectivity — the fix is well-known enough that an AI agent taking the call directly, diagnosing, and resolving it removes both waits at once.

The scope has to be explicit, not implicit. The agent should own a defined set of resolvable issue types and escalate everything else to a human immediately, not after a failed attempt. A vague "try to help with IT stuff" mandate produces an agent that either overreaches into things it cannot safely fix (account permissions with security implications) or underperforms on things it clearly could (routine password resets).

The agent's diagnostic accuracy depends on having real-time visibility into what device and account state it is dealing with — it cannot resolve "my laptop won't connect" without knowing which laptop, its patch state, and its last-known network config. That visibility does not exist yet.

Related: [[IT Asset Tracking and Management]] (not yet written — the missing prerequisite: the helpdesk agent needs real-time asset/device state to diagnose correctly, not just a ticket description).
Related: [[JARVIS Voice Agent Architecture]] (not yet written — open question of whether this is the same underlying agent as JARVIS on a different channel, or a separate system).
