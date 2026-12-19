import { createHmac } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { ingress, worker } from '../pilot/native-routing/receiver/runtime';
import type { APIGatewayProxyEventV2, Context, SQSEvent } from 'aws-lambda';
import { checkProfile, createReceiver, createValidationReceiver, createWorker, Evidence, Profile } from '../pilot/native-routing/receiver/core';
const now = 1800000000000;
afterEach(() => vi.unstubAllEnvs());
it('keeps the provisioned receiver disabled before any secret read or notification', async () => {
  vi.stubEnv('AWS_REGION', 'us-west-2'); vi.stubEnv('PILOT_TABLE', 'rb-native-pilot-isolated');
  vi.stubEnv('PILOT_QUEUE_URL', 'https://sqs.us-west-2.amazonaws.com/488762301321/rb-native-pilot-isolated.fifo');
  vi.stubEnv('PILOT_SETTINGS_PATH', '/rb-native-pilot/isolated/settings'); vi.stubEnv('PILOT_ENABLED', 'false');
  const context = { invokedFunctionArn: 'arn:aws:lambda:us-west-2:488762301321:function:rb-native-pilot-isolated-ingress' } as Context;
  expect(await ingress({} as APIGatewayProxyEventV2, context)).toEqual({ statusCode: 503, body: 'Pilot disabled' });
  await expect(worker({} as SQSEvent, context)).rejects.toThrow('Pilot disabled');
  await expect(ingress({} as APIGatewayProxyEventV2, { ...context, invokedFunctionArn: 'arn:aws:lambda:us-west-2:928621976240:function:wrong' })).rejects.toThrow('Isolated runtime guard failed');
});
const profile: Profile = { accountId: 'isolated-account', did: '+12125550999', queue: '7899',
  companyNumbers: ['+19093590134'], callers: ['+12125550123', '+12125550124'], secret: 'unit-test-only', enabled: true };
function payload() { return { event: 'phone.callee_ringing', event_ts: now,
  payload: { account_id: profile.accountId, object: { call_id: 'real-original-call',
    caller: { extension_type: 'pstn', phone_number: profile.callers[0] },
    callee: { extension_type: 'callQueue', extension_number: profile.queue, phone_number: profile.did },
    ringing_start_time: new Date(now - 100).toISOString() } } }; }
function signed(data: unknown, timestamp = String(now / 1000)) {
  const body = JSON.stringify(data);
  return { body, headers: { 'x-zm-request-timestamp': timestamp,
    'x-zm-signature': `v0=${createHmac('sha256', profile.secret).update(`v0:${timestamp}:${body}`).digest('hex')}` } };
}
it('validates the real Zoom connection without a caller profile or notification credentials', async () => {
  const validate = createValidationReceiver(profile.secret, () => now);
  expect((await validate(signed({ event: 'endpoint.url_validation', payload: { plainToken: 'setup' } }))).statusCode).toBe(200);
  expect(await validate(signed(payload()))).toEqual({ statusCode: 200, body: 'ignored: pilot processing disabled' });
  const forged = signed(payload()); forged.headers['x-zm-signature'] = 'invalid';
  expect((await validate(forged)).statusCode).toBe(401);
  expect((await validate(signed({ event: 'endpoint.url_validation', payload: { plainToken: 'setup' } }, String(now / 1000 - 301)))).statusCode).toBe(401);
});
it('keeps actual pilot identities and signed raw evidence without a production bootstrap', async () => {
  const enqueue = vi.fn();
  const request = signed(payload());
  expect((await createReceiver({ profile, now: () => now, enqueue })(request)).statusCode).toBe(200);
  expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ caller: profile.callers[0], did: profile.did,
    queue: profile.queue, callId: 'real-original-call', rawBody: request.body, startAt: now - 100 }));
});
it.each(['signature', 'expired', 'account', 'business-did', 'wrong-queue', 'internal', 'company-id', 'unapproved', 'disabled', 'non-ring'])('never enqueues %s', async kind => {
  const data = payload(); const p = structuredClone(profile);
  if (kind === 'account') data.payload.account_id = 'other';
  if (kind === 'business-did') data.payload.object.callee.phone_number = profile.companyNumbers[0];
  if (kind === 'wrong-queue') data.payload.object.callee.extension_number = '8010';
  if (kind === 'internal') data.payload.object.caller.extension_type = 'user';
  if (kind === 'company-id') data.payload.object.caller.phone_number = profile.companyNumbers[0];
  if (kind === 'unapproved') data.payload.object.caller.phone_number = '+12125550125';
  if (kind === 'disabled') p.enabled = false;
  if (kind === 'non-ring') data.event = 'phone.callee_answered';
  const request = signed(data, kind === 'expired' ? String(now / 1000 - 301) : undefined);
  if (kind === 'signature') request.body += ' ';
  const enqueue = vi.fn(); await createReceiver({ profile: p, now: () => now, enqueue })(request);
  expect(enqueue).not.toHaveBeenCalled();
});
it('rejects an incomplete profile and answers only a signed CRC', async () => {
  expect(() => checkProfile({ ...profile, did: profile.companyNumbers[0] })).toThrow();
  const enqueue = vi.fn(); const plainToken = 'crc-test';
  const r = await createReceiver({ profile, now: () => now, enqueue })(signed({ event: 'endpoint.url_validation', payload: { plainToken } }));
  expect(JSON.parse(r.body)).toEqual({ plainToken, encryptedToken: createHmac('sha256', profile.secret).update(plainToken).digest('hex') });
  expect(enqueue).not.toHaveBeenCalled();
});
const evidence: Evidence = { callId: 'call', receivedAt: now, eventAt: now, caller: profile.callers[0],
  did: profile.did, queue: profile.queue, rawBody: '{}' };
it('starts both destinations immediately and suppresses durable-claim redeliveries', async () => {
  let claimed = false; let finish!: () => void;
  const slack = vi.fn(async () => { await new Promise<void>(r => { finish = r; }); return { id: 's', firstPayload: 'first slack' }; });
  const monday = vi.fn(async () => ({ id: 'm', firstPayload: 'first monday' })); const record = vi.fn();
  const run = createWorker({ now: () => now, claim: async () => { if (claimed) return false; claimed = true; return true; }, slack, monday, record });
  const pending = run(evidence); await vi.waitFor(() => expect(monday).toHaveBeenCalledOnce());
  expect(slack).toHaveBeenCalledOnce(); finish(); await pending; await run(evidence);
  expect(slack).toHaveBeenCalledOnce(); expect(monday).toHaveBeenCalledOnce();
  expect(record).toHaveBeenCalledWith('call', expect.objectContaining({ originTimingVerified: false, originAt: null }));
});
it('records ambiguous destination failure without retrying or blocking the other destination', async () => {
  const record = vi.fn(); const monday = vi.fn(async () => ({ id: 'm', firstPayload: 'first' }));
  await createWorker({ now: () => now, claim: async () => true, record, monday, slack: async () => { throw Error('timeout'); } })(evidence);
  expect(monday).toHaveBeenCalledOnce();
  expect(record).toHaveBeenCalledWith('call', expect.objectContaining({ destination: 'slack', manualReconciliationRequired: true }));
});

it('allows an authorized one-phone smoke test but never an empty caller allowlist', () => {
  expect(() => checkProfile({ ...profile, callers: [profile.callers[0]] })).not.toThrow();
  expect(() => checkProfile({ ...profile, callers: [] })).toThrow();
});

it('does not certify original-arrival latency from a later ringing timestamp', async () => {
  const record = vi.fn();
  await createWorker({ now: () => now + 3000, claim: async () => true, record,
    slack: async () => ({ id: 's', firstPayload: 'first' }),
    monday: async () => ({ id: 'm', firstPayload: 'first' }) })({ ...evidence, startAt: now });
  expect(record).toHaveBeenCalledWith('call', expect.objectContaining({
    ringingAt: now, originAt: null, originTimingVerified: false }));
});

it.each(['accepted', 'internal', 'unapproved', 'wrong-queue', 'other-account', 'invalid-signature'])('records safe pilot diagnostics for %s', async kind => {
  const data = payload();
  if (kind === 'internal') data.payload.object.caller.extension_type = 'user';
  if (kind === 'unapproved') data.payload.object.caller.phone_number = '+12125550125';
  if (kind === 'wrong-queue') data.payload.object.callee.extension_number = '8001';
  if (kind === 'other-account') data.payload.account_id = 'other';
  const request = signed(data);
  if (kind === 'invalid-signature') request.body += ' ';
  const observe = vi.fn(); const enqueue = vi.fn();
  await createReceiver({ profile, now: () => now, enqueue, observe })(request);
  if (kind === 'other-account' || kind === 'invalid-signature') { expect(observe).not.toHaveBeenCalled(); return; }
  const decision = { accepted: 'accepted', internal: 'not-external-caller', unapproved: 'caller-not-allowlisted', 'wrong-queue': 'incomplete-pilot-route' }[kind];
  expect(observe).toHaveBeenCalledWith({ metric: 'pilot_ingress', at: now, eventType: 'ringing', eventAt: now, decision, callKey: expect.stringMatching(/^[a-f0-9]{64}$/) });
  const logged = JSON.stringify(observe.mock.calls);
  expect(logged).not.toContain(data.payload.object.caller.phone_number);
  expect(logged).not.toContain(profile.did);
  expect(logged).not.toContain(data.payload.object.call_id);
  expect(enqueue).toHaveBeenCalledTimes(kind === 'accepted' ? 1 : 0);
});
it('keeps diagnostics failures out of alert delivery', async () => {
  const enqueue = vi.fn();
  const r = await createReceiver({ profile, now: () => now, enqueue, observe: () => { throw Error('diagnostics failed'); } })(signed(payload()));
  expect(r.body).toBe('accepted'); expect(enqueue).toHaveBeenCalledOnce();
});

it('audits answered events without creating a second customer notification', async () => {
  const data = payload() as any; data.event = 'phone.callee_answered';
  data.payload.object.answer_start_time = new Date(now + 15000).toISOString();
  const enqueue = vi.fn(); const observe = vi.fn();
  await createReceiver({ profile, now: () => now, enqueue, observe })(signed(data));
  expect(enqueue).not.toHaveBeenCalled();
  expect(observe).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'answered',
    answeredAt: now + 15000, decision: 'not-ringing' }));
});
