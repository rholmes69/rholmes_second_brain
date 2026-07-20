# Caliper's Nightly Batch Sync Forces Intake-Triage Eligibility Checks to Run on Stale Data

The intake-triage tool checks payer eligibility against data supplied by Caliper. Caliper updates on a nightly batch cycle, not in real time. Any eligibility change that happens intra-day — new enrollment, termination, plan switch — is invisible to the triage tool until the next sync completes, up to 24 hours later.

This means every eligibility check the tool performs carries an unstated assumption: the data is current. It is not. The tool is making routing decisions against a snapshot that can be a full day stale, and nothing in the current design surfaces that staleness to the person relying on the output.

Three ways to close the gap, in order of effort:

1. Add a `data_as_of` timestamp to every eligibility response so downstream users can see how stale the answer is, without changing the sync itself.
2. Route eligibility checks flagged as "changed recently elsewhere" (e.g., a same-day registration) to human review instead of automated triage.
3. Replace nightly batch with a webhook or near-real-time push from Caliper, if that is a technical option and not a contractual one.

Open question: is the nightly cadence a Caliper platform limitation, or a configuration/contract choice on the DHC side? That determines whether option 3 is available at all.

Related: [[NextGen Intake-Triage Tool Architecture]] (not yet written — the tool this staleness affects).
