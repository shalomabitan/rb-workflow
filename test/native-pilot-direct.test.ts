import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import type { APIGatewayProxyEventV2, Context } from 'aws-lambda';
const mocks = vi.hoisted(() => ({ aws: vi.fn(), prepare: vi.fn(), monday: vi.fn() }));
vi.mock('../pilot/native-routing/receiver/aws-json', () => ({ awsJson: mocks.aws }));
vi.mock('../pilot/native-routing/receiver/monday-transport', () => ({ prepareMondayConnection: mocks.prepare, postMonday: mocks.monday }));
const now = 1800000000000;
const profile = { accountId: 'test-account', did: '+12125550999', queue: '7899',
  companyNumbers: ['+19093590134'], callers: ['+12125550123'], secret: 'test-only', enabled: true };
const settings = { profile, slackToken: 'test-slack', slackChannel: 'CTEST', mondayToken: 'test-monday',
  mondayTokenExpiresAt: now + 3600000, mondayBoard: '123', phoneColumn: 'phone', sourceColumn: 'source',
  didColumn: 'did', privateTargetsVerified: true };
const context = { invokedFunctionArn: 'arn:aws:lambda:us-west-2:488762301321:function:rb-native-pilot-isolated-ingress' } as Context;
function event(kind = 'phone.callee_ringing', callerType = 'pstn', caller = profile.callers[0]) {
  const body = JSON.stringify({ event: kind, event_ts: now, payload: { account_id: profile.accountId,
    object: { call_id: 'original-pilot-call', caller: { extension_type: callerType, phone_number: caller },
      callee: { extension_type: 'callQueue', extension_number: profile.queue, phone_number: profile.did } } } });
  const ts = String(now / 1000);
  return { body, headers: { 'x-zm-request-timestamp': ts,
    'x-zm-signature': 'v0=' + createHmac('sha256', profile.secret).update(`v0:${ts}:${body}`).digest('hex') },
    requestContext: { timeEpoch: now - 10 } } as unknown as APIGatewayProxyEventV2;
}
beforeEach(() => {
  vi.resetModules(); vi.useFakeTimers(); vi.setSystemTime(now); mocks.aws.mockReset(); mocks.prepare.mockReset(); mocks.monday.mockReset();
  for (const [key, value] of Object.entries({ AWS_REGION: 'us-west-2', PILOT_TABLE: 'rb-native-pilot-isolated',
    PILOT_QUEUE_URL: 'https://sqs.us-west-2.amazonaws.com/488762301321/rb-native-pilot-isolated.fifo',
    PILOT_SETTINGS_PATH: '/rb-native-pilot/isolated/settings', PILOT_ENABLED: 'true',
    PILOT_VALIDATION_ONLY: 'false', PILOT_DIRECT_DELIVERY: 'true', PILOT_PRECONNECT_MONDAY: 'false' })) vi.stubEnv(key, value);
  mocks.aws.mockImplementation(async op => op === 'getParameter'
    ? { Parameter: { Value: JSON.stringify(settings) } } : {});
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
it('delivers correct first numbers in parallel after a durable claim without a queue or worker invocation', async () => {
  let release!: () => void;
  const pendingSlack = new Promise<void>(r => { release = r; });
  const fetchMock = vi.fn(async (url: string) => {
    if (url.includes('slack.com')) { await pendingSlack; return new Response('{"ok":true,"ts":"1800000000.1"}'); }
    return new Response('{"data":{"create_item":{"id":"item","created_at":"2027-01-15T08:00:00Z"}}}');
  });
  vi.stubGlobal('fetch', fetchMock);
  const { ingress } = await import('../pilot/native-routing/receiver/runtime');
  const pending = ingress(event(), context);
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  const calls = mocks.aws.mock.calls;
  expect(calls.some(([op]) => op === 'sendMessage')).toBe(false);
  const claim = calls.find(([op, body]) => op === 'putItem' && body.Item.sk.S === 'claim');
  expect(claim?.[1].ConditionExpression).toBe('attribute_not_exists(pk)');
  const firstPayloads = fetchMock.mock.calls.map(args => JSON.parse((args as unknown as [string, RequestInit])[1].body as string));
  expect(JSON.stringify(firstPayloads[0])).toContain(profile.callers[0]);
  expect(JSON.stringify(firstPayloads[1])).toContain(profile.callers[0]);
  release(); expect((await pending).statusCode).toBe(200);
  const receipts = mocks.aws.mock.calls.filter(([op, body]) => op === 'putItem' && body.Item.sk.S !== 'claim');
  expect(receipts).toHaveLength(2);
  expect(JSON.parse(receipts[0][1].Item.evidence.S)).toMatchObject({ deliveryMode: 'direct', workerStartedAt: null, sqsSentAt: null });
  mocks.aws.mockImplementation(async op => {
    if (op === 'putItem') throw Object.assign(new Error('duplicate'), { name: 'ConditionalCheckFailedException' });
    throw Error('unexpected');
  });
  expect((await ingress(event(), context)).statusCode).toBe(200);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});
it.each([
  ['phone.callee_ringing', 'user', profile.callers[0]],
  ['phone.callee_ringing', 'pstn', profile.companyNumbers[0]],
  ['phone.callee_ringing', 'pstn', '+12125550124'],
  ['phone.callee_answered', 'pstn', profile.callers[0]],
  ['phone.callee_missed', 'pstn', profile.callers[0]],
  ['phone.callee_ended', 'pstn', profile.callers[0]],
])('does not claim or notify a rejected direct event: %s/%s/%s', async (kind, type, caller) => {
  const send = vi.fn(); vi.stubGlobal('fetch', send);
  const { ingress } = await import('../pilot/native-routing/receiver/runtime');
  expect((await ingress(event(kind, type, caller), context)).statusCode).toBe(200);
  expect(mocks.aws.mock.calls.map(x => x[0])).toEqual(['getParameter']);
  expect(send).not.toHaveBeenCalled();
});
it('rejects an expired Monday credential before claiming or sending either alert', async () => {
  mocks.aws.mockResolvedValue({ Parameter: { Value: JSON.stringify({ ...settings, mondayTokenExpiresAt: now }) } });
  const send = vi.fn(); vi.stubGlobal('fetch', send);
  const { ingress } = await import('../pilot/native-routing/receiver/runtime');
  await expect(ingress(event(), context)).rejects.toThrow('needs refresh');
  expect(mocks.aws).toHaveBeenCalledOnce(); expect(send).not.toHaveBeenCalled();
});

it('prepares Monday alongside settings and records actual network evidence without gating Slack', async () => {
  vi.stubEnv('PILOT_PRECONNECT_MONDAY', 'true');
  let release!: () => void;
  mocks.monday.mockImplementation(async () => { await new Promise<void>(r => { release = r; }); return {
    result: { data: { create_item: { id: 'new-item', created_at: '2026-12-20T00:00:00Z' } } },
    network: { connectionReused: true, responseEndedAt: now } }; });
  const slack = vi.fn(async () => new Response('{"ok":true,"ts":"1800000000.2"}'));
  vi.stubGlobal('fetch', slack);
  const { ingress } = await import('../pilot/native-routing/receiver/runtime');
  const pending = ingress(event(), context);
  await vi.waitFor(() => expect(mocks.monday).toHaveBeenCalledOnce());
  expect(mocks.prepare).toHaveBeenCalledOnce(); expect(slack).toHaveBeenCalledOnce();
  expect(JSON.stringify(mocks.monday.mock.calls[0][1])).toContain(profile.callers[0]);
  release(); await pending;
  const receipt = mocks.aws.mock.calls.find(([op, body]) => op === 'putItem' && body.Item.sk.S === 'monday');
  expect(JSON.parse(receipt![1].Item.evidence.S).network).toEqual({ connectionReused: true, responseEndedAt: now });
});
it('never prepares connections while pilot processing is disabled', async () => {
  vi.stubEnv('PILOT_PRECONNECT_MONDAY', 'true'); vi.stubEnv('PILOT_ENABLED', 'false');
  const { ingress } = await import('../pilot/native-routing/receiver/runtime');
  expect((await ingress(event(), context)).statusCode).toBe(503);
  expect(mocks.prepare).not.toHaveBeenCalled(); expect(mocks.aws).not.toHaveBeenCalled();
});
