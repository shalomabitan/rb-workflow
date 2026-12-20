# Isolated receiver — separate test deployment

This is a separate pilot, not a deployment of PR #16 or the existing dev stack.
No production imports, Supabase, LIFX, history lookup, bridge jobs or business
phone routing are used. `core.ts` shares the pure identity check used by PR #16.
It does **not** exercise the entire production processor or its status/action
links; a passing pilot cannot certify those untested paths.

The HTTPS ingress checks a timing-safe Zoom signature and five-minute timestamp
window, signed CRC, Zoom account, original pilot DID, pilot queue, external PSTN
identity and an authorized test-caller allowlist. With `PILOT_DIRECT_DELIVERY=true`,
the isolated ingress claims each eligible original call with a durable DynamoDB
conditional write, then sends Slack and Monday in parallel before acknowledging
the webhook. This avoids a queue handoff, second cold start and second settings
read. The legacy queued adapter remains available for controlled rollback only;
the FIFO mapping stays disabled for direct trials. First payloads, receipts, Zoom ringing timestamp when present and confirmation
times stay in isolated storage. The ringing timestamp is not the original inbound
arrival time and never certifies original-arrival latency. Reconcile arrival and
pickup against completed Zoom history afterward; history must never gate delivery.
Missing or ambiguous original timing is unverified, never a latency pass.

Delivery is deliberately at most once after claim. A timeout can mean an API
accepted a request without returning its ID. It is recorded for manual
reconciliation; retries never blindly create a second item. A crash after claim
also needs reconciliation. Any missing/ambiguous result fails the live test.

## Packaging

From the repo root:

```
npx esbuild pilot/native-routing/receiver/runtime.ts --bundle --minify --platform=node --target=node22 --format=cjs --outfile=/tmp/rb-native-pilot/runtime.js
```

No credentials are required to bundle. Do not import production bootstrap.

## Isolated provisioning

`cloudformation.json` provisions only in stage account 488762301321 / us-west-2.
It creates a separate API, Lambda functions, FIFO/DLQ, retained encrypted evidence
table, restricted roles, logs and alarms. Both `PILOT_ENABLED` switches are false
and the worker mapping is disabled. Never enable them during infrastructure
setup. No production stack is referenced. Use a separate private artifact bucket.
`PILOT_VALIDATION_ONLY=true` allows signed Zoom CRC responses using the dedicated
`/rb-native-pilot/isolated/zoom-secret` SecureString. Other valid signed events
are acknowledged and discarded without persistence or enqueueing, so setup does
not trigger repeated Zoom deliveries. Missing/invalid signatures are rejected.
This mode needs neither notification tokens nor a test-caller profile. It is
separate from `PILOT_ENABLED`, which must stay false until the live test is ready.
Before activation, inspect the template and settings against the private protected
routing baseline and verify credential/destination isolation.

Use only AWS **488762301321 / us-west-2**. Create a new stack with names prefixed
`rb-native-pilot-`: private encrypted DynamoDB table (`pk`, `sk`, 30-day TTL
attribute `expires`), FIFO SQS queue plus DLQ, HTTPS ingress and FIFO worker.
Runtime handlers: `runtime.ingress` and `runtime.worker`; Node 22, worker timeout
20 seconds, FIFO batch size 1, visibility >=120 seconds, maxReceiveCount 2.
Enable point-in-time recovery and block public table access through IAM. Restrict
queue sends to the ingress role and worker reads to its role; no other producers.
Direct ingress needs only table PutItem and the dedicated SSM settings read. Worker needs
only table PutItem, queue consume and that same SSM read. Retain logs for 14 days;
never log raw bodies, credentials or caller numbers in CloudWatch. Alarm on DLQ,
errors and evidence of missing/ambiguous notification results.

Configure `PILOT_TABLE`, `PILOT_QUEUE_URL`, `PILOT_SETTINGS_PATH` (must begin
`/rb-native-pilot/`). Never mount production SSM parameters or Supabase secrets.
Use a dedicated Zoom webhook app/subscription and signing secret; do not modify
the existing production endpoint or expand permissions without review.

Store settings as a separate SecureString, populated privately:

```
{
  "profile": {
    "accountId": "VERIFIED_ZOOM_ACCOUNT_ID",
    "did": "VERIFIED_NEW_TEST_DID",
    "queue": "VERIFIED_NEW_UNUSED_EXTENSION",
    "companyNumbers": ["COMPLETE_PROTECTED_BUSINESS_NUMBER_BASELINE"],
    "callers": ["AUTHORIZED_TEST_PHONE_1", "AUTHORIZED_TEST_PHONE_2"],
    "secret": "DEDICATED_PILOT_ZOOM_SIGNING_SECRET",
    "enabled": false
  },
  "slackToken": "DEDICATED_TEST_CREDENTIAL",
  "slackChannel": "VERIFIED_PRIVATE_TEST_CHANNEL",
  "mondayToken": "DEDICATED_TEST_OAUTH_ACCESS_TOKEN",
  "mondayTokenExpiresAt": 0,
  "mondayBoard": "VERIFIED_PRIVATE_TEST_BOARD_WITHOUT_AUTOMATIONS",
  "phoneColumn": "TEST_BOARD_PHONE_COLUMN_ID",
  "sourceColumn": "TEST_BOARD_TEXT_COLUMN_ID",
  "didColumn": "TEST_BOARD_TEXT_COLUMN_ID",
  "privateTargetsVerified": false
}
```

The template is intentionally invalid until verified real values are supplied.
Retain the pilot DID separately from the protected business-number baseline.
The pilot profile's company-number list must exclude that pilot DID.
Validate targets against that baseline with the parent preflight; independently
verify both targets' privacy and credential isolation. The runtime cannot query
privacy settings, so `privateTargetsVerified` is a required operator attestation.

Keep `enabled:false` until setup review and tester coordination. Nothing here
changes `NATIVE_CUSTOMER_QUEUE_EXTENSIONS` or production assignments. The spare
DID and resource readiness are recorded privately in the operator's setup evidence.
A provisioned disabled stack is not proof of a connected or ready live test.
Run the parent matrix and 15-minute observation after setup, retaining
evidence even on failure. Stop pilot calls and disable only pilot resources on
failure; production stays untouched.

The dedicated Monday app uses OAuth 2.1 with only `items:create`, restricted to
the private pilot workspace. Store its refresh token separately as an encrypted
setup credential, never in source. Before the coordinated test, refresh once,
write the new access token and expiry to settings, and recycle the disabled worker
to clear cached settings. The worker fails before claiming a call if the token
is missing an expiry or expires within one minute. OAuth refresh is never in the
first-alert path. Do not enable the pilot until both callers and its answer device
are confirmed.

## Isolated delay investigation changes

Use 1769 MB (one vCPU) for both separate pilot functions to increase available CPU, and minify
the receiver bundle. These changes reduce avoidable initialization overhead but do
not prove the five-second end-to-end target. Keep the pilot queue greeting disabled
for the next diagnostic trial: Zoom plays it before routing, so it can delay the
ringing event. Do not copy this change to production queues. Reconcile actual
arrival and pickup from Zoom history after every trial.

When call processing is explicitly enabled, signed events matching the pilot DID
or queue emit a small pilot_ingress diagnostic with a hashed call key and an
accept/ignore reason. It never logs phone numbers, raw payloads, signing material,
or other account/route events; diagnostic failures cannot fail delivery. Ingress
receipt time is captured before loading settings. Validation-only mode still
discards events without storing call evidence. The diagnostics distinguish a
rejected delivered webhook from one never observed; they cannot recover a call
missing from Zoom/carrier history or guarantee a ring event for direct voicemail.

Refresh the dedicated Monday credential while the pilot is paused with:
`AWS_PROFILE=roofbuddy-stage npx ts-node scripts/refresh-native-pilot-monday.ts`.
Run as one operator; never run concurrent refreshes. The helper skips a refresh
when the stored token still has more than an hour, accepts an omitted refresh
scope as unchanged, and encrypts each rotating candidate before metadata
validation. Failures do not trigger automatic retries. Restart the paused
worker after replacing cached settings before the next coordinated trial.

The Lambda-only AWS JSON transport uses the existing maintained Smithy SigV4
signer and Node hash implementation, with only SSM GetParameter, SQS SendMessage
and DynamoDB PutItem enabled. Endpoints and region are fixed; runtime account and
resource guards remain mandatory. Session credentials come from the Lambda role.
No new IAM permissions are required, and ambiguous writes are not automatically
retried. Operator scripts continue to use the full AWS SDK/CLI. The minified
runtime shrinks from about 865 KB to 154 KB. Live protocol interoperability must
be checked in stage with notifications disabled before enabling a new trial.

The dedicated pilot Zoom subscription now includes ringing, answered, missed and
ended events with the same existing Phone Read permission. Only a verified
external ringing event may create notifications; other lifecycle events record
privacy-safe diagnostic type/timestamps and hashed call ownership. They cannot
create duplicate customer entries. New evidence separates gateway receipt, handler
receipt, queue send, worker/settings/claim and per-destination request/confirmation
times. Monday returns its own created_at as supporting evidence, whose timestamp
precision must still be respected. None of these changes proves five-second
original-arrival delivery until the next live trial.

## Direct-delivery timing trial

The v6 immediate-redial batch had correct first numbers and one item/alert per
call, but the first Monday confirmation took 5.637 seconds from Zoom history
arrival (second call: 3.275 seconds). Do not count that batch as a strict timing
pass. Original history timestamps have one-second precision.

The next isolated revision removes the SQS handoff from eligible ringing alerts.
Both destinations still start in parallel only after the same durable conditional
claim. Signature, exact account/DID/queue, caller allowlist, company-number and
internal-extension checks remain before any claim. Lifecycle events remain
diagnostic-only. There is no history lookup, OAuth refresh, placeholder number or
new automatic retry in delivery. Receipt metadata labels direct delivery and
leaves worker/SQS timestamps null. Ambiguous sends and crashes after claim still
require manual reconciliation. Webhook retries use the same durable claim and
cannot send a second customer entry, including when the response is delayed.

Default provisioning remains paused. Only the dedicated ingress role gains
PutItem on the existing isolated evidence table, replacing SendMessage. Queue,
API ID, role trust, all production resources and PR activation remain unchanged.
No provisioned concurrency or scheduled warming is added. The stage concurrency
quota is 10, which cannot support provisioned concurrency while retaining AWS
required unreserved capacity. The changed alert path must be live-tested, including
a cold call, redial, unanswered voicemail and internal callbacks; unit tests or a
duplicate replay cannot certify the first-alert five-second target. The existing
direct-to-voicemail-without-ring-event gap remains outside this change.

## Monday connection preparation trial

The first direct cold-start test posted Slack at 4.100 seconds from recorded
arrival. Monday created_at was four whole seconds after arrival, but the API
confirmation returned at 5.134 seconds. Keep creation and confirmation separate;
do not label that a strict confirmation-based pass or claim a late response proves
a late item. The tester clicked Skip, and Zoom recorded a rejected member leg then
voicemail. Unattended ring-to-timeout remains untested.

With PILOT_PRECONNECT_MONDAY=true, a single optional unauthenticated GET to the
fixed public Monday endpoint overlaps the first encrypted settings read. The
subsequent mutation uses the same native Node HTTPS keep-alive agent. GET carries
no credential, caller data or mutation. It has a 500 ms deadline, never gates the
POST, and cannot fail the call; the agent allows a second socket if it is still
busy. No recurring warmer, added dependency, TLS customization or automatic POST
retry is introduced. Standard certificate validation remains enabled. Every POST
still has its four-second deadline, bounded response size, provider-error checks
and durable claim before send. Receipt-only network timestamps and the reused
socket flag distinguish connection setup from provider/response time.

This is a latency reduction candidate, not an end-to-end guarantee: Zoom routing
and Monday service time remain external. Deploy only to the paused isolated
resources, verify CRC and duplicate replay, then recycle only ingress before the
next cold test. Fresh caller timing and untouched voicemail timeout must pass live
before moving on; production and PR activation remain out of scope.

## Fixed-processor private connection

`PILOT_CANDIDATE_MODE=true` connects the existing verified ingress to its own
FIFO queue and invokes the actual `createProcessorHandler` in the worker.
`PILOT_DIRECT_DELIVERY=false`; it must not run the old direct notification adapter
at the same time. Queue groups use original-call hashes. The candidate module is
loaded only inside the guarded worker, alongside private settings retrieval.
Production Lambda entry points initialize clients lazily, so importing pure
normalization/the injected processor cannot bootstrap production Supabase.

The private adapter hard-pins account/region/resource checks, existing private
board/channel and the real test DID/queue. Its call-record adapter stores rows in
the isolated encrypted DynamoDB table under `candidate-call/`; it is not a
connection to production Supabase. The actual fixed native delivery ledger uses
`native-delivery/`, conditional claims/receipts and strongly consistent Query.
Worker IAM adds Query only on that isolated table; ingress sends only to its own
FIFO queue. No production credential variables, Action Call signing capability,
production database or live notification destination is allowed in the adapter.

Only a dependency-injected test route catalog maps the actual unpublished pilot
DID/extension to the selected route name (`radius` initially). The real Zoom body,
caller number, dialed DID, queue and original call ID are never rewritten into
public-business identities. Production uses its default immutable route catalog.
The private company inventory includes both the protected company numbers and
pilot DID, while the caller allowlist remains the two authorized external numbers.

First provider payloads, IDs and delivery phases are retained under
`candidate-evidence/<callId>` (`arrival`, `slack`, `monday`). Call records/evidence
expire after 30 days; native ownership does not auto-expire. Old hash-key pilot
receipts remain historical and must not be used to count new candidate calls.
Verification must count the new namespaces and live private messages/items.

This connection tests classification, first identity/source/Number Called,
independent Slack/Monday delivery, FIFO handling and durable retry receipts in the
actual fixed processor. The minimal private board has no production status,
recording or Action Call automation. Lifecycle events remain diagnostic-only in
this phase, and those broader integrations still require separate guarded setup.
Alerts/items are prefixed ISOLATED CANDIDATE; the first route binding is Radius.

An IAM-only empty-record worker invocation can run `privateProbe` with a fresh UUID
only while worker/profile processing are disabled. It verifies the real native
claim, strongly consistent read, receipts and conditional conflict without any
provider call. Its keys begin `native-delivery/setup-native-`; mark only those
exact setup rows with short expiry after inspection. Never count them as customer
calls or reopen a customer claim to rerun a probe. No HTTP route exposes this check.
Deploy paused, run signed CRC and this probe, inspect empty queues/privacy/credential
expiry, then enable only the isolated FIFO worker and ingress for the coordinated
cellphone/Google Voice checks. Keep production and PR activation unchanged.
