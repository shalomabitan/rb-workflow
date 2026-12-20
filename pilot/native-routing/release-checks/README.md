# Blocking release checks

These invoke the actual candidate production processor, with mocked/in-memory
storage and notification adapters and external fetch forbidden. They send no
notifications and do not deploy anything.

Run explicitly from the repository root:

```
npx vitest run --config pilot/native-routing/release-checks/vitest.config.ts
```

They are release requirements, not intentionally inverted expectations. They
now pass after the candidate corrections; the original failed evidence is retained
separately. Do not skip, invert or weaken them to label a release ready. The
default 270-test suite remains a
separate regression check. A normal `npm test` pass does not clear these gates.

The nine release requirements cover independent Slack delivery, durable
receipt ownership through retry, and rejection of all verified company caller
IDs, each checked across Radius, Yard Sign and Truck. The candidate fixes are implemented but not
deployed. Rerun this suite after changes and retain failed and passing evidence. See `docs/native-release-readiness.md` for the live matrix,
private environment prerequisites and production cutover/rollback requirements.
