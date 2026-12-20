import { memoryNativeDeliveryStore, testNativeCompanyNumbers } from './helpers/native-delivery';
import type { SQSEvent } from 'aws-lambda';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { nativeCustomer, nativeCustomerRoutes } from '../src/native-customer';
import { createProcessorHandler, ProcessorDependencies } from '../src/processor';
import { normalizePayload } from '../src/ingress';
import { loadConfig, NormalizedEvent } from '../src/types';
import { deferNotice, mightBeBridged } from '../src/bridge-notices';
import { holdPrivateNotice } from '../src/yard-sign-store';
import { trackedQueues } from '../src/tracked-queues';

vi.mock('../src/yard-sign-store', () => ({ holdPrivateNotice: vi.fn() }));
vi.mock('../src/bridge-notices', () => ({ liveMainBridge: vi.fn(), mightBeBridged: vi.fn(), deferNotice: vi.fn() }));
vi.mock('../src/supabase', () => ({ getSupabaseClient: () => ({}) }));
afterEach(() => { vi.clearAllMocks(); vi.unstubAllEnvs(); });

const caller = '+12125550123';
beforeEach(() => vi.stubEnv('NATIVE_COMPANY_NUMBERS', testNativeCompanyNumbers));
function ring(route: keyof typeof trackedQueues = 'radius'): NormalizedEvent {
  const queue = trackedQueues[route];
  return normalizePayload({ event: 'phone.callee_ringing', event_ts: Date.now(), payload: { object: {
    call_id: '1234567890', caller: { extension_type: 'pstn', phone_number: caller, name: 'Customer' },
    callee: { extension_type: 'user', phone_number: queue.publicNumbers[0], extension_number: '1001' },
    forwarded_by: { extension_type: 'callQueue', extension_number: queue.extension, name: queue.name },
  } } });
}
function harness() {
  const rows = new Map<string, Record<string, unknown>>();
  const insert = vi.fn(async (r: Record<string, unknown>) => { rows.set(String(r.call_id), { ...r }); return { error: null }; });
  const update = vi.fn((r: Record<string, unknown>) => ({ eq: async (_key: string, id: string) => {
    Object.assign(rows.get(id)!, r); return { error: null };
  } }));
  const database = { from: (table: string) => ({ insert, update,
    select: () => ({ eq: (_key: string, id: string) => ({ single: async () => {
      if (table === 'rb_calls') return rows.has(id) ? { data: rows.get(id), error: null } : { data: null, error: { code: 'PGRST116' } };
      const queue = Object.values(trackedQueues).find(q => q.extension === id)!;
      return { data: { name: queue.name, route_kind: 'MAIN', enabled: true }, error: null };
    } }) }) }) };
  const deps: ProcessorDependencies = { config: { ...loadConfig(), slackChannelId: 'test-incoming' }, supabase: database as unknown as ProcessorDependencies['supabase'],
    mondayCreate: vi.fn(async () => '77'), mondayUpdateStatus: vi.fn(),
    slackPost: vi.fn(async () => ({ ok: true, ts: '123.456' })), lifxOff: vi.fn(async () => {}), nativeDelivery: memoryNativeDeliveryStore(), now: Date.now };
  const process = createProcessorHandler(deps);
  const deliver = (event: NormalizedEvent) => process({ Records: [{ body: JSON.stringify(event),
    attributes: { SentTimestamp: String(event.event_ts_ms), ApproximateReceiveCount: '1' } }] } as SQSEvent);
  return { deps, deliver, insert, update, rows };
}

it('is inactive by default and rejects unknown activation values', () => {
  vi.stubEnv('NATIVE_CUSTOMER_QUEUE_EXTENSIONS', '');
  expect(nativeCustomerRoutes()).toEqual([]);
  expect(nativeCustomer(ring())).toBeUndefined();
  vi.stubEnv('NATIVE_CUSTOMER_QUEUE_EXTENSIONS', '8101');
  expect(() => nativeCustomerRoutes()).toThrow();
});

it.each(['yardSign', 'truck', 'radius'] as const)('creates the first %s Slack alert and board item from the live customer ring', async route => {
  const queue = trackedQueues[route];
  vi.stubEnv('NATIVE_CUSTOMER_QUEUE_EXTENSIONS', queue.extension);
  // Stale bridge records must not hold a new direct public call after cutover.
  vi.mocked(mightBeBridged).mockResolvedValue(true);
  vi.mocked(holdPrivateNotice).mockResolvedValue(true);
  const fetch = vi.fn(() => { throw Error('No history API may run before the alert'); });
  vi.stubGlobal('fetch', fetch);
  try {
    const { deps, deliver, insert } = harness();
    const event = ring(route);
    expect(await deliver(event)).toEqual({ batchItemFailures: [] });
    expect(deps.mondayCreate).toHaveBeenCalledWith(expect.objectContaining({ callerPhone: caller,
      numberCalled: queue.publicNumbers[0], source: queue.name, callStatus: 'RINGING', zoomCallId: event.call_id }));
    expect(deps.slackPost).toHaveBeenCalledWith(expect.anything(), expect.stringContaining(caller));
    expect(deps.slackPost).toHaveBeenCalledTimes(1);
    expect(insert).toHaveBeenCalledWith(expect.objectContaining({ monday_item_id: '77', slack_parent_ts: '123.456' }));
    expect(mightBeBridged).not.toHaveBeenCalled();
    expect(holdPrivateNotice).not.toHaveBeenCalled();
    expect(deferNotice).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    await deliver({ ...event, event_id: 'later-answer', event_type: 'phone.callee_answered', event_ts_ms: event.event_ts_ms + 1000 });
    expect(deps.mondayCreate).toHaveBeenCalledTimes(1);
    expect(deps.mondayUpdateStatus).toHaveBeenCalled();
  } finally { vi.unstubAllGlobals(); }
});

it.each(['user', 'callQueue', 'autoReceptionist', undefined])('creates no customer entry for an internal/unknown caller type %s', async caller_extension_type => {
  vi.stubEnv('NATIVE_CUSTOMER_QUEUE_EXTENSIONS', '8010');
  const { deps, deliver, insert } = harness();
  expect(await deliver({ ...ring(), caller_extension_type })).toEqual({ batchItemFailures: [] });
  expect(deps.mondayCreate).not.toHaveBeenCalled();
  expect(deps.slackPost).not.toHaveBeenCalled();
  expect(insert).not.toHaveBeenCalled();
});

it('rejects a forwarded company ID and a private landing even when they look like external PSTN calls', async () => {
  vi.stubEnv('NATIVE_CUSTOMER_QUEUE_EXTENSIONS', '8010');
  const { deps, deliver } = harness();
  await deliver({ ...ring(), caller_phone_e164: '+19093590134' });
  await deliver({ ...ring(), callee_phone_e164: '+12125550999' });
  expect(deps.mondayCreate).not.toHaveBeenCalled();
  expect(deps.slackPost).not.toHaveBeenCalled();
});

it('handles the public queue ring itself, before the first member rings', async () => {
  vi.stubEnv('NATIVE_CUSTOMER_QUEUE_EXTENSIONS', '8010');
  const { deps, deliver } = harness();
  await deliver({ ...ring(), callee_extension_type: 'callQueue', forwarded_by_extension_type: undefined,
    forwarded_by_extension_number: undefined });
  expect(deps.mondayCreate).toHaveBeenCalledWith(expect.objectContaining({ callerPhone: caller, source: 'Radius' }));
  expect(deps.slackPost).toHaveBeenCalledTimes(1);
});

it('keeps status updates on the owned call when a later member event omits the public DID', async () => {
  vi.stubEnv('NATIVE_CUSTOMER_QUEUE_EXTENSIONS', '8010');
  const { deps, deliver } = harness();
  const event = ring();
  await deliver(event);
  await deliver({ ...event, event_id: 'answer', event_type: 'phone.callee_answered', event_ts_ms: event.event_ts_ms + 1000,
    callee_phone_e164: undefined });
  expect(deps.mondayCreate).toHaveBeenCalledTimes(1);
  expect(deps.mondayUpdateStatus).toHaveBeenCalled();
});

it('keeps simultaneous callers separate and does not create again on redelivery', async () => {
  vi.stubEnv('NATIVE_CUSTOMER_QUEUE_EXTENSIONS', '8010');
  const { deps, deliver, rows } = harness();
  let item = 100, ts = 100;
  vi.mocked(deps.mondayCreate).mockImplementation(async () => String(++item));
  vi.mocked(deps.slackPost).mockImplementation(async () => ({ ok: true, ts: String(++ts) + '.123' }));
  const first = ring(), second = { ...first, call_id: '9876543210', event_id: 'other', caller_phone_e164: '+12125550124' };
  await Promise.all([deliver(first), deliver(second)]);
  expect(deps.mondayCreate).toHaveBeenCalledTimes(2);
  expect(rows.get(first.call_id)?.caller_phone_e164).toBe(first.caller_phone_e164);
  expect(rows.get(second.call_id)?.caller_phone_e164).toBe(second.caller_phone_e164);
  expect(rows.get(first.call_id)?.monday_item_id).not.toBe(rows.get(second.call_id)?.monday_item_id);
  await deliver(first);
  await deliver(second);
  expect(deps.mondayCreate).toHaveBeenCalledTimes(2);
  expect(deps.slackPost).toHaveBeenCalledTimes(2);
});

it('requires a reviewed inventory before accepting any native customer', async () => {
  vi.stubEnv('NATIVE_CUSTOMER_QUEUE_EXTENSIONS', '8010');
  vi.stubEnv('NATIVE_COMPANY_NUMBERS', '');
  const { deps, deliver } = harness();
  expect((await deliver(ring())).batchItemFailures).toHaveLength(1);
  expect(deps.mondayCreate).not.toHaveBeenCalled(); expect(deps.slackPost).not.toHaveBeenCalled();
});
it('rejects malformed inventory and an inventory omitting a known marketing DID', () => {
  vi.stubEnv('NATIVE_CUSTOMER_QUEUE_EXTENSIONS', '8010');
  for (const value of ['not-a-number', '+18553028339']) {
    vi.stubEnv('NATIVE_COMPANY_NUMBERS', value);
    expect(() => nativeCustomer(ring())).toThrow('inventory');
  }
});
it('uses every number in the reviewed inventory, not just the marketing lists', async () => {
  vi.stubEnv('NATIVE_CUSTOMER_QUEUE_EXTENSIONS', '8010');
  vi.stubEnv('NATIVE_COMPANY_NUMBERS', testNativeCompanyNumbers + ',+12125550987');
  const { deps, deliver } = harness();
  await deliver({ ...ring(), caller_phone_e164: '+12125550987' });
  expect(deps.mondayCreate).not.toHaveBeenCalled(); expect(deps.slackPost).not.toHaveBeenCalled();
});
it('keeps the first Action Call bound to the original Zoom call while Monday is pending', async () => {
  vi.stubEnv('NATIVE_CUSTOMER_QUEUE_EXTENSIONS', '8010');
  vi.stubEnv('ACTION_CALL_BASE_URL', 'https://offline.invalid');
  vi.stubEnv('ACTION_CALL_SIGNING_KEY', 'offline-test-key');
  const { deps, deliver } = harness(); let release!: (id: string) => void;
  vi.mocked(deps.mondayCreate).mockImplementation(() => new Promise(r => { release = r; }));
  const pending = deliver(ring());
  await vi.waitFor(() => expect(deps.slackPost).toHaveBeenCalledOnce());
  const text = vi.mocked(deps.slackPost).mock.calls[0][1];
  expect(text).toContain('/action-call/zoom/1234567890/');
  expect(text).toContain(caller); release('77'); await pending;
});
it('also rejects known postcard business numbers when omitted from a supplied inventory', async () => {
  vi.stubEnv('NATIVE_CUSTOMER_QUEUE_EXTENSIONS', '8010');
  vi.stubEnv('NATIVE_COMPANY_NUMBERS', testNativeCompanyNumbers.replace('+18553028339,', ''));
  const { deps, deliver } = harness();
  await deliver({ ...ring(), caller_phone_e164: '+18553028339' });
  expect(deps.mondayCreate).not.toHaveBeenCalled(); expect(deps.slackPost).not.toHaveBeenCalled();
});
it('recovers destination receipts after a database-save failure with a fresh processor instance', async () => {
  vi.stubEnv('NATIVE_CUSTOMER_QUEUE_EXTENSIONS', '8010');
  const { deps, deliver, insert, rows } = harness();
  insert.mockImplementationOnce(async () => ({ error: new Error('Injected database failure') } as never));
  const event = ring();
  expect((await deliver(event)).batchItemFailures).toHaveLength(1);
  const restarted = createProcessorHandler(deps);
  expect(await restarted({ Records: [{ messageId: 'retry', body: JSON.stringify(event),
    attributes: { SentTimestamp: String(event.event_ts_ms), ApproximateReceiveCount: '2' } }] } as SQSEvent)).toEqual({ batchItemFailures: [] });
  expect(deps.mondayCreate).toHaveBeenCalledOnce(); expect(deps.slackPost).toHaveBeenCalledOnce();
  expect(rows.get(event.call_id)).toMatchObject({ monday_item_id: '77', slack_parent_ts: '123.456' });
});
