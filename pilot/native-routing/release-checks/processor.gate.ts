import { memoryNativeDeliveryStore, testNativeCompanyNumbers } from '../../../test/helpers/native-delivery';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SQSEvent } from 'aws-lambda';
import { createProcessorHandler, type ProcessorDependencies } from '../../../src/processor';
import { normalizePayload } from '../../../src/ingress';
import { loadConfig } from '../../../src/types';
import { trackedQueues } from '../../../src/tracked-queues';

vi.mock('../../../src/supabase', () => ({ getSupabaseClient: () => ({}) }));
vi.mock('../../../src/live-postcards', () => ({ observePostcardRing: vi.fn(async () => undefined) }));
vi.mock('../../../src/yard-sign-store', () => ({ holdPrivateNotice: vi.fn(async () => false) }));
vi.mock('../../../src/bridge-notices', () => ({ liveMainBridge: vi.fn(async () => undefined),
  mightBeBridged: vi.fn(async () => false), deferNotice: vi.fn() }));
vi.mock('../../../src/tracked-queue-item', () => ({ applyEarlyPostcard: vi.fn(),
  isTrackedItemJob: () => false, openTrackedItem: vi.fn(), trackedItemReceipt: vi.fn() }));
beforeEach(() => {
  vi.stubEnv('NATIVE_COMPANY_NUMBERS', testNativeCompanyNumbers);
  vi.stubEnv('NATIVE_CUSTOMER_QUEUE_EXTENSIONS', '8010,8003,8013');
  vi.stubEnv('BRIDGE_NOTICE_TABLE', '');
  vi.stubGlobal('fetch', vi.fn(() => { throw Error('Network forbidden in offline release gates'); }));
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.clearAllMocks(); });
function harness(route: keyof typeof trackedQueues, failFirstSave = false, callerPhone = '+12125550123') {
  const queue = trackedQueues[route];
  const rows = new Map<string, Record<string, unknown>>(); let saves = 0;
  const database = { from: (table: string) => ({
    insert: async (row: Record<string, unknown>) => {
      if (failFirstSave && saves++ === 0) return { error: new Error('Injected save failure after destination writes') };
      rows.set(String(row.call_id), { ...row }); return { error: null };
    },
    update: (row: Record<string, unknown>) => ({ eq: async (_key: string, id: string) => {
      Object.assign(rows.get(id)!, row); return { error: null };
    } }),
    select: () => ({ eq: (_key: string, id: string) => ({ single: async () => table === 'rb_calls'
      ? rows.has(id) ? { data: rows.get(id), error: null } : { data: null, error: { code: 'PGRST116' } }
      : { data: { name: queue.name, route_kind: 'MAIN', enabled: true }, error: null } }) }),
  }) };
  const deps: ProcessorDependencies = { config: { ...loadConfig(), slackChannelId: 'OFFLINE_ONLY' },
    supabase: database as unknown as ProcessorDependencies['supabase'], mondayCreate: vi.fn(async () => 'offline-item'),
    mondayUpdateStatus: vi.fn(), slackPost: vi.fn(async () => ({ ok: true, ts: 'offline-parent' })),
    lifxOff: vi.fn(async () => {}), nativeDelivery: memoryNativeDeliveryStore(), now: Date.now };
  const e = normalizePayload({ event: 'phone.callee_ringing', event_ts: Date.now(), payload: { object: {
    call_id: 'offline-release-gate-' + route, caller: { extension_type: 'pstn', phone_number: callerPhone },
    callee: { extension_type: 'user', extension_number: '1001', phone_number: queue.publicNumbers[0] },
    forwarded_by: { extension_type: 'callQueue', extension_number: queue.extension, name: queue.name },
  } } });
  const message = { Records: [{ messageId: 'offline-message', body: JSON.stringify(e),
    attributes: { SentTimestamp: String(e.event_ts_ms), ApproximateReceiveCount: '1' } }] } as SQSEvent;
  const handler = createProcessorHandler(deps);
  return { deps, deliver: () => handler(message) };
}
it.each(['radius', 'yardSign', 'truck'] as const)('%s: a pending Monday write must not delay first Slack', async route => {
  const { deps, deliver } = harness(route);
  let release!: (id: string) => void;
  vi.mocked(deps.mondayCreate).mockImplementation(() => new Promise(r => { release = r; }));
  const pending = deliver();
  await vi.waitFor(() => expect(deps.mondayCreate).toHaveBeenCalledOnce());
  const slackStartedWhileMondayPending = vi.mocked(deps.slackPost).mock.calls.length;
  release('offline-item'); await pending;
  expect(slackStartedWhileMondayPending, 'First Slack is still behind the Monday await').toBe(1);
});
it.each(['radius', 'yardSign', 'truck'] as const)('%s: receipt-save failure and FIFO retry must not duplicate destinations', async route => {
  const { deps, deliver } = harness(route, true);
  expect((await deliver()).batchItemFailures).toHaveLength(1);
  await deliver();
  expect(deps.mondayCreate, 'A destination result must remain owned when later persistence fails').toHaveBeenCalledTimes(1);
  expect(deps.slackPost).toHaveBeenCalledTimes(1);
});

it.each(['radius', 'yardSign', 'truck'] as const)('%s: a known company DID presented as PSTN must not become a customer', async route => {
  // Primary Roof Buddy DID in the protected routing inventory, outside the three marketing DID lists.
  const { deps, deliver } = harness(route, false, '+18553028339');
  await deliver();
  expect(deps.mondayCreate).not.toHaveBeenCalled();
  expect(deps.slackPost).not.toHaveBeenCalled();
});
