# Verified customer caller ID

The Radius incident showed that Zoom can present a company DID on its external
forwarding segment instead of the original customer. Employee callbacks to the
same public number also traverse Twilio and resemble incoming customer calls.

`EntrySettings.verifyCustomerOrigins: true` gates new Slack alerts and Monday
items on a verified original customer. The scheduled first-number worker reads
the complete Zoom path and requires:

- an inbound public entry on the configured route;
- the exact forwarding endpoint and caller ID observed by the Twilio bridge;
- one original call and one bridge leg, with no competing match;
- an external original caller, with no employee/queue extension identity;
- an incoming path element that corroborates the original caller and public DID.

The original Twilio caller is retained in its signed-callback receipt. The
verified customer is stored separately, then used in Slack, the board and the
owned workflow record. The linker re-verifies the origin before attaching the
same board item and Slack parent. Existing receipts are not silently reattributed.

## Operational tradeoff

The voice routing path remains unchanged. With verification enabled, customer
alerts/items are delayed until completed call history is available and the
two-minute worker verifies it. During a Zoom history outage or ambiguous call
chain, no unverified customer item is created. A verified withheld caller is
displayed as Unknown; no callback number is invented. These changes concern
Slack/Monday attribution, not the caller ID shown on Zoom handsets.

## Release

1. Run Vitest, TypeScript, and a read-only replay of the affected call chains.
2. Follow AGENTS.md packaging, account and protected-resource checks.
3. Deploy the pushed commit after release approval. Keep the flag off until
   that deploy succeeds, so old code cannot ignore a verification requirement.
4. Back up the encrypted `/zoom-workflow/first-number/route` parameter, then
   add `settings.verifyCustomerOrigins: true` while preserving all other fields.
   Configuration is cached for up to five minutes.
5. Observe Lambda errors, queue delay/DLQ and `first_number_links` counts for
   15 minutes. `awaiting-customer-proof` includes internal callbacks and calls
   whose history is not yet verifiable; it is not a customer callback number.

To undo the behavior, restore the prior encrypted route parameter. Use the
AGENTS.md Serverless rollback procedure if the code must also be reverted.
Neither rollback should change phone destinations, queues or the webhook API.

Refresh credentials through SSO if necessary. Never print SSM values or tokens.
