# Isolated pilot delay trial

Production stays unchanged; PR #16 stays draft and inactive.

Completed call history places inbound arrival four to five seconds before the
ringing timestamp on two failing trials. The pilot had the default queue greeting
enabled. Zoom documents that this greeting plays before routing; it is now disabled
on the isolated queue only. This is a testable contributor, not proof of the sole
cause. The next trial must include a cold start and measure original arrival.

The receiver bundle is minified; both separate stage functions are configured for
512 MB to reduce CPU/initialization overhead. No provisioned concurrency or
background warmer is added. Slack and Monday remain parallel, with no history wait
or token refresh in first delivery. Ingress receipt is captured before settings
load. Signed pilot-only webhook diagnostics record hashed call keys and decisions
without phone numbers or raw payloads. New tests cover diagnostic isolation and
failure tolerance. All default processing switches and the worker mapping remain
disabled.

The reported third voicemail call is still absent from every page of completed
Zoom history for the trial window, across all account destinations involving the
tester phone or pilot queue. Only two answered external calls and two internal
legs are present. The user's cellphone Recents entry (number, time, duration) is
needed before attributing a cause. Do not call this an alert drop without a matching
Zoom call/webhook. Direct-to-voicemail without a ringing event is a separate
coverage risk of a ringing-only subscription and remains unverified.

Next trial, once the separate stage artifact and refreshed test credentials are
ready: one cold external answered call, an immediate redial, and an unanswered
call with both cellphone Recents and Zoom history reconciled. Stop on any wrong
first number, missing call, >5-second original-arrival delay, or internal entry.
