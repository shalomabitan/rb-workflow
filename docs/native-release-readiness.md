# Native caller-ID release gates — prepared, production blocked

Production routing, runtime, feature flags and data destinations stay unchanged.
PR #16 stays OPEN/DRAFT/inactive. The separate pilot remains paused. This packet
prepares checks; it does not authorize a cutover or place a test call.

## What has passed

The isolated receiver passed the selected one-cellphone checks, including two
separate manually dialed answered calls with correct first identity, separate
original-call ownership and no duplicates. Slack posted at 1.781/3.281 seconds;
Monday confirmations returned at 2.452/3.918 seconds from recorded Zoom arrival,
before pickup. Its active 15-minute observation had 21 successful samples, stable
counts, empty queues and zero errors. Unattended voicemail and internal direct-DID
and extension-call outcomes were also checked. These results belong to the
isolated receiver, not the full candidate production processor.

## Executable offline blockers

Run from the repository root, without credentials or network access:

```
npx vitest run --config pilot/native-routing/release-checks/vitest.config.ts
```

The suite invokes the actual candidate processor through in-memory database and
notification adapters. No AWS deployment, production API call or notification is
performed. Its `.gate.ts` extension and explicit config keep blocking release
requirements separate from the existing default regression suite. It must be run
explicitly before release; a green `npm test` alone is insufficient.

All nine checks now PASS across Radius, Yard Sign and Truck. See
`pilot/native-routing/release-checks/latest-results.json`; the original failures
are retained in `previous-failed-results.json`. These are offline code gates, not
proof of a deployed full candidate workflow.

| Blocker | Observed failure | Required correction before live validation |
|---|---|---|
| Slack independence | Pending Monday creation prevents first Slack from starting | Start independent destination delivery in parallel; keep a working original-call Action Call link when no Monday receipt exists yet; persist both results before completion |
| Retry ownership | A receipt-save failure after destination writes, followed by FIFO retry, creates a second item/alert | Establish durable ownership before send; preserve per-destination results across persistence failure; reconcile ambiguous sends instead of blind recreation; test crash/timeout boundaries |
| Company caller IDs | A known Roof Buddy primary DID outside the three marketing lists is accepted as a PSTN customer | Use a verified complete business-number inventory (including public numbers and internal landings), fail closed on company/missing identities, and test all caller-ID choices |

Candidate runtime corrections are now implemented on the inactive branch. The
three requirements above pass, alongside 270 default regression tests, TypeScript
and a processor bundle. No runtime deployment is included.
Do not copy the isolated adapter's timing or durable-claim guarantees onto the
production handler merely because it shares the identity helper.

## Remaining checks, in dependency order

| Gate | Prepared procedure | Passing evidence / prerequisite |
|---|---|---|
| Fresh routing inventory | Export every DID assignment, reception/forwarding leg, queue member, schedule, holiday override, prompt, recording/voicemail policy and overflow target; retain exact export and SHA-256 privately | Current exports for Radius 8010, Yard Sign 8003, Truck 8013 and every affected forwarder; old inspection notes are not a fresh export |
| Full-path isolated environment | Exercise actual normalization, FIFO event groups, candidate processor, isolated database, private Monday schema and Slack adapters; prohibit ordinary dev/shared Supabase | Explicit isolated account/resource guard, no hardcoded live board/channel/database writes, verified dedicated credentials and a private schema with status, Source, Number Called, Zoom ID, Action Call and recording fields |
| Two distinct external origins | Use cellphone A plus a distinct Google Voice number B from a browser. Verify one B call first against Zoom before counting concurrency | B appears as external PSTN with its real number; it differs from A and every company number. Preparation of the allowlist is not proof of delivered caller ID |
| External matrix | Six calls across A/B (three each), then two consecutive A calls, then two overlapping calls A+B | At least ten original calls; correct FIRST caller/DID/route Source in both destinations within five seconds of original arrival and before pickup. Preserve first payloads and per-call ownership; no history lookup gates first delivery |
| Concurrency/busy queue | Start B while A remains connected; repeat around queue wait/overflow without changing staff routing | Both callers retain separate IDs/numbers/items/threads and timely first notifications. Pilot currently has one answering endpoint; prove queue-arrival coverage independently of agent availability, or prepare a second isolated endpoint before claiming this passes |
| Internal/company callback matrix | Two direct-DID calls, two company/queue outgoing-caller-ID calls, two extension calls; include known company IDs presented as PSTN in offline fault tests | No new customer Slack parent/item. Record actual Zoom call IDs and whether a relevant webhook was delivered; immediate overflow without an event is not proof of runtime rejection |
| Missed, busy, office/closed/holiday overflow | Apply representative schedules/targets ONLY to the private pilot; save/restore its settings, and use private voicemail/overflow targets | Original identity retained, correct final status, no duplicate re-ring entry. A direct-to-voicemail path that emits no ringing event is a known gap: select and verify an upstream arrival signal or keep that scenario blocked; never substitute a late/history-created alert |
| Route attribution | Test both Radius public DIDs and Yard Sign/Truck mappings in the actual candidate adapter using isolated route identities | Caller Phone is the customer; Number Called is the dialed public DID; Source is exactly Radius, Yard Sign or Truck. Never masquerade the private pilot DID as a business DID in live payloads |
| Status / recording / Action Call | Answer, miss, overflow, end; open early and final action links on the same private item; inspect recording association and callback target | Correct customer's existing item/thread updated; early taps remain bound to that call; no cross-caller link, wrong callback number or duplicate item. Dedicated pilot OAuth currently only grants item creation, so status/action integration needs separately reviewed isolated permissions/adapters |
| Failure and redelivery | Delay/fail each destination independently; retry a signed event, simulate receipt/database failure, expired token, worker crash, queue retry and DLQ reconciliation | Slack is independent of Monday, no blind duplicate creation, failures observable/reconcilable and no unrelated call blocked. Every failure remains recorded |
| Timing/observation | Capture original arrival, gateway, claim, first provider payload/timestamp, API confirmation and pickup, including cold and warm calls; observe the final candidate configuration for 15 minutes after final calls | Do not time from member ring or equate API acknowledgement with board creation. Keep one-second timestamp uncertainty explicit. Zero late/missing normal-customer entries, duplicates, errors, DLQ/backlog, unexpected skips or test-to-production writes |

The two origins can be one normal cellphone call and one Google Voice browser
call. No second physical handset is required if both calls can coexist. The
Google Voice number is held only in the private run sheet/paused SSM allowlist.
No calls should start while the offline blockers remain open.

## Per-route cutover and rollback packet (prepare now, execute only later)

| Route | Public DID(s) to verify in current export | Native queue |
|---|---|---|
| Radius | +19093590134, +18442028339 | 8010 |
| Yard Sign | +18449228339 | 8003 |
| Truck | +18668528339 | 8013 |

For each route, save the exact old DID assignment/forwarding configuration,
activation parameter value, existing webhook/API identifiers and deployed code
version. Prepare a one-route change with before/after routing and expected Source,
including in-flight calls/jobs and the old bridge's drain/reconciliation. Do not
set activation before its routing is correct, or change routing before notification
ownership is ready. Define an immediate rollback of BOTH the exact routing and
matching activation parameter; code rollback alone cannot restore phone routing.
Preserve existing calls, queues, DID resources, database records and webhook URL.

Immediately before any approved release: use a clean pushed commit; package for
prod account 928621976240/us-west-2 and compare the generated template against the
live stack. Stop if EventsQueue, EventsDLQ or HttpApi would be replaced. Inspect
all other IAM, function, flag and resource changes too. Packaging must not print
resolved credentials. The final artifact/hash and routing diff need a coordinated
release decision; this preparation grants no production deployment permission.
After an eventual approved cutover, monitor production for another 15 minutes;
this is distinct from the already passed isolated observation.

## Current preparation status

- Regression suite: 270 passing; TypeScript and processor bundle pass.
- Explicit release gates: nine passing; original failed evidence retained.
- Google Voice is a prepared second-origin option; delivered identity still unverified.
- Fresh full Zoom inventory export/hash is outstanding. Admin portal export is
  required with current credentials; do not silently broaden investigation scopes.
- Production board column metadata was inspected read-only; private schema mapping
  is prepared separately. No live board item, column or automation was changed.
- No test calls, production writes, resource purchases, deployments or activation
  occur as part of this packet. Keep production and PR #16 inactive while blocked.

## Fixed candidate delivery and remaining test handoff

Native first notifications now use an independent durable ownership ledger in the
existing configured BridgeNoticeTable. The processor claims the original call
before sending, starts Monday and Slack in parallel, then stores immutable
per-destination receipts before saving the normal call record. A retry after a
call-record failure restores both provider IDs from strongly consistent ledger
reads rather than posting again. Claim or receipt ambiguity, a crash after claim,
or a provider timeout fails for manual reconciliation; it never blindly resends.
The first Slack Action Call target uses the original Zoom call ID while the item
is being created. Non-native delivery retains its existing behavior.

Ledger claims retain an identity fingerprint and provider IDs, not raw customer
numbers/payloads. They have no automatic expiry: expiry must not turn an old retry
into another send. A retention/archival decision and an audited reconciliation
procedure are required before rollout. Existing Query/PutItem permissions are
used; no production IAM change is proposed. Never delete/reopen a claim to retry
an ambiguous customer notification. First inspect the matching provider item or
message, verify original call ownership, and backfill/reconcile through an audited
operator action.

NATIVE_COMPANY_NUMBERS is a new inactive configuration input resolved from
/zoom-workflow/first-number/company-numbers with an empty fallback. Native calls
fail closed if the reviewed inventory is missing, malformed or omits known
marketing/configured landing numbers. Known postcard business numbers are also
rejected. Supply the complete current exported company-number inventory only
after review; no production parameter was written by these changes.

The private pilot now runs receiver-candidate-v9.zip through its own FIFO worker,
using the actual fixed processor and guarded test-only call-record/provider
adapters. The real pilot DID/queue are bound to Radius through an injected catalog;
production keeps its default catalog. A paused IAM-only live probe verified native
claims/receipts, consistent reads and conditional duplicate rejection without
provider calls; signed CRC also passed. Only then was the private path armed for
the two authorized callers. Customer timing is not yet verified on this deployed
path. Its minimal board supports initial identity/source/Number Called only;
status, recording, Action Call and representative production database integration
remain separate checks. Do not activate public queues or use the ordinary dev
stack for these tests. See receiver/README.md for evidence namespaces and scope.
