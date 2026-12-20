# Blocking release checks

These invoke the actual candidate production processor, with mocked/in-memory
storage and notification adapters and external fetch forbidden. They send no
notifications and do not deploy anything.

Run explicitly from the repository root:

```
npx vitest run --config pilot/native-routing/release-checks/vitest.config.ts
```

They are release requirements, not intentionally inverted expectations. They
currently fail because the candidate does not satisfy them. Do not skip, invert
or weaken them to label a release ready. The default 241-test suite remains a
separate regression check. A normal `npm test` pass does not clear these gates.

The nine current failures are grouped into independent Slack delivery, durable
receipt ownership through retry, and rejection of all verified company caller
IDs, each checked across Radius, Yard Sign and Truck. Runtime fixes are not part
of this preparation. Rerun this suite after those fixes and retain both failed
and passing evidence. See `docs/native-release-readiness.md` for the live matrix,
private environment prerequisites and production cutover/rollback requirements.
