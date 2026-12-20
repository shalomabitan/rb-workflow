# Controlled native caller-ID experiment — preparation only

No production activation, public-number reassignment, test call or notification
has been authorized by this packet. The user requested preparation without
disrupting incoming calls. PR #16 stays draft and both live feature gates stay off.

## Isolated topology

Authorized external tester → unpublished spare Zoom DID → new test-only Zoom
queue → dedicated test endpoint. Its signed ringing webhooks feed a **separate
pilot receiver** in AWS account 488762301321, then private Slack and Monday test
destinations with isolated call state. Internal test callbacks use that same
unpublished DID. No production members, overflow services, queue, API, SQS queue,
database, channel, board or credentials may be used by the receiver.

Do not reuse `sls-zoom-workflow-dev`: it writes to the production database.
Do not reuse `rb-805-private-voice-pilot`: it invokes the production Yard Sign
workflow and deliberately rewrites caller ID. Do not touch the stray stack named
`sls-zoom-workflow-prod` in the stage account.

The pilot receiver is **implemented and tested, with disabled infrastructure prepared separately**. See
`receiver/README.md` for packaging, setup requirements and delivery limitations.
It shares the pure caller identity check with production and uses test-only
notification adapters; it does not exercise the complete production processor.
The production route allowlist remains unchanged. The receiver preserves the
actual pilot DID, caller and call ID; captured events never masquerade as business
numbers. No production bootstrap or credentials are imported.

## Read-only Zoom admin export required

1. Export all number assignments; verify an existing unassigned, unpublished DID
   and a free queue extension. Do not purchase numbers/licenses or reassign an
   occupied number as part of preparation.
2. Export Radius, Yard Sign and Truck queue settings: direct numbers, members,
   ring strategy, greeting/IVR, business and closed hours, holiday overrides,
   overflow targets/timeouts, voicemail and recording. Export forwarding auto
   receptionists and their number ownership too. Hash and retain exports privately.
3. Inspect current event subscriptions and actual live ringing-payload fields.
   Never change the existing production webhook endpoint or remove subscriptions.
4. Select a dedicated test endpoint that is not a working production-queue agent.
   Clone only the relevant behavior into the test queue; overflow/after-hours
   targets must be test endpoints, never the live answering service or staff.
5. Fill manifest.example.json privately using verified IDs. Create neither test
   resources nor calls until the isolated setup is reviewable. If no spare DID,
   endpoint or suitable access exists, stop that dependent work and report it.

The current Zoom investigation OAuth credential lacks number inventory and
call-handling scopes. Use the admin portal; do not broaden credentials silently.

## Receiver and evidence requirements

- Validate Zoom signature, timestamp and account before processing. Ignore all
  non-pilot DIDs/queues before storing or forwarding payloads. The production
  account-wide receiver may still observe real test calls; an unconfigured test
  extension must never be added to production rb_call_queues.
- Invoke the same candidate customer-classification/notification logic with
  test-only adapters. Use durable isolated ownership/idempotency state and only
  the selected private notification destinations. No production Supabase client
  or module-level production bootstrap may be initialized.
- Capture original inbound start T0, webhook receipt, first Slack message ts,
  first Monday item created_at, pickup, original customer number, public test DID,
  queue, Zoom call ID, item ID and parent Slack ts. Retain the **first** payloads;
  an eventual corrected value is not evidence that the initial value was right.
- Measure from original inbound start, not worker start. Completed history may
  establish T0 afterward, but must not gate the first alert/item. Record clock
  precision/skew; do not count an indeterminate timing result as passed.

## Live matrix (run only after setup and tester coordination)

| Case | Minimum | Required first result |
|---|---:|---|
| External customer, two authorized phones | 6 calls | Slack and Monday each within 5 seconds of T0, correct caller/DID/source, before pickup |
| Same customer immediate redial | 2 calls | New original call has one separate item/thread with the same correct customer number |
| Two simultaneous external calls | 2 calls | Two distinct original-call owners; no swapped caller numbers |
| Employee internal call with direct DID | 2 calls | Zero customer items and zero incoming Slack parents |
| Employee internal call selecting queue/company caller ID | 2 calls | Zero customer items and zero incoming Slack parents |
| Internal extension-to-test-queue call | 2 calls | Zero customer items and zero incoming Slack parents |
| Signed callback redelivery | 1 replay of a pilot call | No duplicate item/thread |
| Answer, miss, cloned office-hours overflow and after-hours | Coverage across external cases | Original identity retained; route/status behavior and Action Call reviewed |

Keep each external call ringing long enough to observe both first notifications
before pickup. Any wrong first number, placeholder, later correction, delayed or
missing normal-customer alert, new internal customer entry, cross-call ownership,
or effect on a business destination is a failed test. Stop new test calls on a
failure. Observe for 15 minutes after the final call for delayed duplicates,
errors and queue delay. Do not delete failure evidence or turn the production
feature on to make a pilot pass.

## Stop and rollback

Only private pilot resources can be disabled. Preserve captured evidence. Do not
change business DID assignments, production flags, queues or existing calls. A
passing pilot is evidence for a later reviewed per-queue production cutover, not
authorization to perform it. That later change needs saved exact routing exports,
a coordinated routing/config rollback and the AGENTS.md release checks.

## Preparation check

`node pilot/native-routing/check-manifest.cjs PRIVATE_MANIFEST.json PRIVATE_BASELINE.json`

The check is read-only. The example intentionally fails until real isolated
resources have been verified. A successful preflight only means the setup may
be reviewed; it neither executes a test nor certifies Zoom routing or latency.

## Current remaining production gates

The selected one-cellphone pilot and active 15-minute observation have passed.
Full production readiness remains blocked by the explicit processor release
checks and the remaining multi-origin/routing/status/failure matrix. See
[release readiness](../../docs/native-release-readiness.md) and
[executable release checks](release-checks/README.md). Current user authorization
permits preparation and the private pilot only; production and PR #16 remain
inactive. Earlier preparation-only wording above describes the original packet,
not evidence that all later authorized pilot work is unperformed.
