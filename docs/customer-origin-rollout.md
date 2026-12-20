# Immediate customer alerts: native Zoom queue cutover

Status: DRAFT / INACTIVE. This PR is not a production-ready routing change by
itself. Do not deploy, assign public DIDs, or set the activation parameter until
the routing plan and end-to-end validation below have been reviewed.

Current remaining checks and executable blockers: [native release readiness](native-release-readiness.md). The isolated one-cellphone pass does not clear the full processor release gates.

## Required behavior

The first Slack notification and first Monday item must use the customer's
callback number while the call is ringing. No wait for call completion, history
publication or the two-minute worker; no forwarding number, provisional item or
later number correction. Internal extension callbacks create neither item nor
customer alert. A caller who withholds their number cannot be assigned an
invented callback number; missing/unsupported identities are logged for review.

## Why the former implementation was removed

Zoom's external-forwarding leg can replace the customer caller ID. Twilio then
receives only the replacement. PR #16 previously waited for completed history to
recover the original customer. That global gate has been removed, including its
verifyCustomerOrigins flag. Waiting for history does not meet the requirement.

The revised plan removes the external Zoom → Twilio → Zoom loop for these
marketing queues. Public numbers must terminate directly on their intended Zoom
queues. The signed phone.callee_ringing event is the notification source.
The processor creates the board item and Slack alert in the same handler pass,
using the external caller and public DID already in that event. Completed
history remains responsible only for the eventual call outcome.

| Route | Public DIDs | Direct Zoom queue |
|---|---|---|
| Radius | +19093590134, +18442028339 | 8010 |
| Yard Sign | +18449228339 | 8003 |
| Truck | +18668528339 | 8013 |

Queue members, overflow and after-hours behavior must be exported and compared
before any reassignment; this document is not authorization to change them.
The queue111/postcard and main-menu routing is outside this cutover.

## Inactive code and activation contract

NATIVE_CUSTOMER_QUEUE_EXTENSIONS defaults to empty. Serverless resolves it from
/zoom-workflow/first-number/native-customer-queues, with an empty fallback when
the parameter does not exist. Only 8010, 8003 and 8013 are accepted; activate
only the queues whose public-DID cutover has been validated.

For an active native queue:

- New customer alerts require a signed normalized event reporting an external
  pstn caller and that route's public DID. User/queue/receptionist callers,
  company IDs, missing callback numbers and private bridge arrivals are rejected.
- The processor bypasses old bridge/deferred-notice lookups for a verified
  native arrival; stale bridge records cannot delay a new direct customer call.
- Caller Phone, Number Called and Source are populated on the first board item.
  Retries and later events update the exact existing call/item/thread.
- Its retired Twilio private bridge cannot open a new alert or board item.
  Existing receipts can still finish; do not terminate in-flight calls.

## Mandatory pre-activation validation

1. Export current Zoom number assignments and queue/overflow/after-hours settings.
   The investigation credential has call-history access but lacks number
   inventory/call-handling scopes; an authorized Zoom Phone admin must inspect
   and perform the reviewed cutover. Do not silently broaden OAuth scopes.
2. Confirm subscription and actual live payloads for public queue ringing, member
   ringing and internal callbacks. Tests simulate the documented event shape;
   they do not prove the account delivers it with sufficient latency.
3. Use an isolated representative route or approved controlled cutover. Verify
   the actual first Slack alert and first Monday item have the real external test
   caller number, correct Number Called and Source before pickup. Capture latency
   from the original inbound ring; require a few seconds, not minutes. No history
   API or scheduled job may be needed before those first notifications.
4. Call back from an employee extension using their direct DID and a queue/company
   caller ID. Require zero new customer items and zero new incoming Slack parents.
5. Exercise simultaneous calls, redelivery, answer, missed call, office-hours
   overflow and after-hours routing. Require one item/thread per original call,
   the correct caller on each, preserved recording/Action Call and final outcome.
6. Before production, follow AGENTS.md packaging/account/protected-resource checks
   and obtain release approval. Coordinate number reassignment and per-queue
   activation; a partial cutover can suppress notifications. Let old calls/jobs
   drain and reconcile them before retiring each private bridge.
7. Monitor errors, DLQ, wait and native_customer_skipped for 15 minutes. A normal
   customer classified as skipped fails acceptance. Keep the PR draft/inactive
   until these tests and upstream prerequisites are satisfied.

Rollback must restore both the saved Zoom number assignments and the matching
activation setting. Code-only rollback does not reverse phone routing. Preserve
all public numbers, queue resources, existing call records and the webhook API.

## References

- [Zoom caller ID behavior for external forwarding](https://support.zoom.com/hc/en/article?id=zm_kb&sysparm_article=KB0063187)
- [Zoom direct number assignment to call queues](https://support.zoom.com/hc/en/article?id=zm_kb&sysparm_article=KB0065370)
- [Zoom live phone webhook events](https://developers.zoom.us/docs/api/phone/events/)

## Candidate correction contract

The native path now claims each original call in a durable delivery ledger before
parallel first notifications. Destination receipts survive a failure to save the
ordinary call record. An ambiguous send/receipt is reconciled manually, without
blind retries. The first Slack Action Call link targets the original Zoom call
while Monday creates the item. Existing non-native behavior is unchanged.

Before any native activation, populate and review the complete E.164 inventory
in `/zoom-workflow/first-number/company-numbers`; it resolves to
`NATIVE_COMPANY_NUMBERS`. Missing/malformed/incomplete known-number configuration
fails closed. This branch does not write that production parameter or enable the
native routes. Nine explicit offline release gates and 270 regression tests pass;
the fixed initial-notification processor is now connected to a guarded private
FIFO test setup. Live customer timing and the full status/action/recording path
remain unverified.
