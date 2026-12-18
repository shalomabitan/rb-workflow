import { describe, expect, it, vi } from 'vitest';
import { verifiedCustomerOrigin, OriginPath } from '../src/customer-origin';
import { deliverProgress } from '../src/twilio-progress';
import { linkFirstNumber } from '../src/first-number-link';
import { incomingMessage } from '../src/incoming-alerts';

const publicNumber = '+18442028339', entry = '+12125550101', landing = '+12125550102';
const customer = '+12125550103', rewritten = '+19093590134';
const now = Date.now();
const stamp = (n: number) => new Date(now + n).toISOString();
const parent = 'CA' + 'a'.repeat(32), child = 'CA' + 'b'.repeat(32);
const settings = { verifyCustomerOrigins: true, ingress: { [entry]: 'radius' as const },
  destinations: { radius: landing }, advertised: { [publicNumber]: 'radius' as const }, publicNumbers: { radius: [publicNumber] } };
const leg = { parentSid: parent, childSid: child, caller: rewritten, landing, initiated: now };
const path: OriginPath = { call_id: '1000', direction: 'inbound', connect_type: 'external', start_time: stamp(-2000),
  caller_did_number: customer, callee_did_number: publicNumber, call_elements: [
    { call_id: '1000', event: 'incoming', caller_did_number: customer, callee_did_number: publicNumber },
    { call_id: '1000', event: 'forward', caller_did_number: rewritten, callee_did_number: entry, answer_time: stamp(1000) },
  ] };
const verify = (p = path, legs = [leg], history = [p]) => verifiedCustomerOrigin(leg, legs, history, settings, 'radius', async r =>
  history.find(p => p.call_id === r.call_id));

describe('customer identity across the forwarding boundary', () => {
  it('recovers the customer from a complete external origin even when Zoom rewrites caller ID', async () => {
    expect(await verify()).toEqual({ caller: customer, callId: '1000', numberCalled: publicNumber, name: undefined });
  });
  it.each(['internal', 'external'])('rejects employee/queue callbacks (%s)', async connect_type => {
    expect(await verify({ ...path, connect_type, caller_ext_type: 'user', caller_ext_number: '1001' })).toBeUndefined();
  });
  it('rejects internal origin even when its outgoing PSTN segment looks external', async () => {
    expect(await verify({ ...path, connect_type: 'internal' })).toBeUndefined();
  });
  it('requires the exact forwarding caller ID, endpoint and original incoming leg', async () => {
    for (const call_elements of [[], path.call_elements!.slice(0, 1), path.call_elements!.slice(1),
      [path.call_elements![0], { ...path.call_elements![1], caller_did_number: customer }],
      [path.call_elements![0], { ...path.call_elements![1], callee_did_number: landing }]]) {
      expect(await verify({ ...path, call_elements })).toBeUndefined();
    }
  });
  it('rejects simultaneous candidate origins and competing Twilio legs', async () => {
    const other = { ...path, call_id: '1001', call_elements: path.call_elements!.map(e => ({ ...e, call_id: '1001' })) };
    expect(await verify(path, [leg], [path, other])).toBeUndefined();
    expect(await verify(path, [leg, { ...leg, parentSid: 'CA' + 'c'.repeat(32), childSid: 'CA' + 'd'.repeat(32) }])).toBeUndefined();
  });
  it('does not identify company numbers as customer callback numbers', async () => {
    expect(await verify({ ...path, caller_did_number: publicNumber })).toBeUndefined();
    expect(await verify({ ...path, caller_did_number: undefined })).toBeUndefined();
  });
  it('keeps an externally verified withheld call as Unknown instead of inventing a callback number', async () => {
    const p = { ...path, caller_did_number: undefined, call_elements: [
      { ...path.call_elements![0], caller_did_number: undefined }, path.call_elements![1] ] };
    expect(await verify(p)).toEqual({ caller: 'Unknown', callId: path.call_id, numberCalled: publicNumber, name: undefined });
  });
});

it('publishes no customer alert or item while identity is unverified, then uses the verified customer on retry', async () => {
  const documents: any = Object.assign(vi.fn(() => ({ update: vi.fn() })), { create: vi.fn() });
  const enqueueTrackedItem = vi.fn(), post = vi.fn(async () => ({ ok: true, ts: '12345.6789', channel: 'test-channel' }));
  const context = { ACCOUNT_SID: 'AC-test', ENTRY_SETTINGS: JSON.stringify(settings), SYNC_SERVICE_SID: 'IS-test',
    SLACK_BOT_TOKEN: 'test', SLACK_CHANNEL_ID: 'test-channel', enqueueTrackedItem,
    getTwilioClient: () => ({ calls: () => ({ fetch: async () => ({ to: entry, from: rewritten, direction: 'inbound' }) }),
      sync: { v1: { services: () => ({ documents }) } } }) };
  const event = { route: 'radius' as const, AccountSid: 'AC-test', CallSid: child, ParentCallSid: parent,
    CallStatus: 'initiated', Timestamp: stamp(0), To: landing };
  await deliverProgress(context, event, post);
  expect(post).not.toHaveBeenCalled();
  expect(documents.create).not.toHaveBeenCalled();
  expect(enqueueTrackedItem).not.toHaveBeenCalled();
  const customerOrigin = { caller: customer, callId: '1000', numberCalled: publicNumber };
  await deliverProgress({ ...context, customerOrigin }, event, post);
  expect(post).toHaveBeenCalledWith('test', expect.objectContaining({ text: expect.stringContaining(customer) }));
  expect(post.mock.calls[0][1].text).not.toContain(rewritten);
  expect(enqueueTrackedItem).toHaveBeenCalledWith(expect.objectContaining({ caller: customer }));
  expect(documents.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ caller: rewritten, customerOrigin }) }));
});

it('links the same customer item and Slack parent after independently rechecking the rewritten identity', async () => {
  const customerOrigin = { caller: customer, callId: path.call_id, numberCalled: publicNumber };
  const ts = '12345.6789';
  const text = incomingMessage({ route: 'radius', callerNumber: customer });
  const alert = { state: 'posted', route: 'radius', channel: 'test', ts, entry, landing,
    caller: rewritten, childSid: child, initiated: now, customerOrigin,
    receipt: { parentSid: parent, channel: 'test', ts, text } };
  const arrival = { call_id: '2000', direction: 'inbound', callee_ext_type: 'call_queue', callee_ext_number: '8010',
    caller_did_number: rewritten, callee_did_number: landing, start_time: stamp(1000), end_time: stamp(60000) };
  const reserve = vi.fn(), edit = vi.fn(async () => ({ ok: true, ts })), createOnce = vi.fn();
  const services = { verifiedCustomer: vi.fn(async () => customerOrigin), forwardedTo: vi.fn(async () => true),
    itemForZoomCall: vi.fn(async () => undefined), workflowOwner: vi.fn(async () => null),
    originalMessage: vi.fn(async () => undefined), permalinkMatches: vi.fn(async () => true),
    editRecorded: vi.fn(async () => false), recordEdit: vi.fn(), reserve, createOnce, bindItem: vi.fn(), edit,
    trackedQueueOutcome: vi.fn(async () => ({ status: 'ENDED' as const, overflow: false })),
    finishTrackedQueue: vi.fn(), earlyTrackedItem: vi.fn(async () => ({ item: '77', caller: customer, channel: 'test', ts })),
    isTrackedItemArchived: vi.fn(async () => false) };
  expect(await linkFirstNumber(leg, [leg], [path, arrival], alert, settings, 'test', '8010', services, true)).toBe('linked');
  expect(reserve.mock.calls[0][5]).toBe(customer);
  expect(edit).toHaveBeenCalledWith('test', ts, expect.stringContaining(customer));
  expect(createOnce).not.toHaveBeenCalled();
  services.verifiedCustomer.mockResolvedValue({ ...customerOrigin, caller: '+12125550199' });
  expect(await linkFirstNumber(leg, [leg], [path, arrival], alert, settings, 'test', '8010', services, true)).toBe('unverified-origin');
  expect(reserve).toHaveBeenCalledTimes(1);
});
