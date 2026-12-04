import type { SQSEvent } from 'aws-lambda';
import { describe } from 'vitest';
import { afterEach, expect, it, vi } from 'vitest';
import type { ProcessorDependencies } from '../src/processor';
import { loadConfig, NormalizedEvent } from '../src/types';
import { deferNotice, mightBeBridged } from '../src/bridge-notices';
import { holdPrivateNotice } from '../src/yard-sign-store';
vi.mock('../src/yard-sign-store', () => ({ holdPrivateNotice: vi.fn() }));
vi.mock('../src/bridge-notices', () => ({ liveMainBridge: vi.fn(), mightBeBridged: vi.fn(), deferNotice: vi.fn() }));
vi.mock('../src/supabase', () => ({ getSupabaseClient: () => ({}) }));
afterEach(() => vi.clearAllMocks());

it('preserves the real Zoom call ID without publishing a second item or parent when overflow is its first event', async () => {
  const { createProcessorHandler } = await import('../src/processor');
  const insert = vi.fn(async () => ({error:null}));
  const database = { from: (table:string) => ({insert,select:()=>({eq:()=>({single:()=>table==='rb_calls' ?
    {data:null,error:{code:'PGRST116'}} : {data:{name:'Office Hours Overflow',route_kind:'OVERFLOW',enabled:true},error:null}})})}) };
  const deps:ProcessorDependencies={config:loadConfig(),supabase:database as unknown as ProcessorDependencies['supabase'],
    mondayCreate:vi.fn(),mondayUpdateStatus:vi.fn(),slackPost:vi.fn(),lifxOff:vi.fn(),now:Date.now};
  vi.mocked(holdPrivateNotice).mockResolvedValueOnce(true);
  const event={call_id:'34001123',event_id:'overflow',event_type:'phone.callee_ringing',event_ts_ms:Date.now(),
    caller_phone_e164:'+18057931506',forwarded_by_extension_type:'callQueue',forwarded_by_extension_number:'8101'};
  const result=await createProcessorHandler(deps)({Records:[{body:JSON.stringify(event),
    attributes:{SentTimestamp:String(event.event_ts_ms),ApproximateReceiveCount:'1'}}]} as SQSEvent);
  expect(result.batchItemFailures).toEqual([]);
  expect(insert).toHaveBeenCalledWith(expect.objectContaining({call_id:event.call_id}));
  expect(deps.mondayCreate).not.toHaveBeenCalled();
  expect(deps.slackPost).not.toHaveBeenCalled();
});

it.each([true, false])('posts one canonical item and checks an answered member webhook for early notice ownership (%s)', async bridge => {
  const { createProcessorHandler } = await import('../src/processor');
  const event: NormalizedEvent = { event_id: 'member-answer', event_type: 'phone.callee_answered',
    event_ts_ms: Date.now(), call_id: '1234567', ringing_start_time_ms: Date.now() - 1500,
    caller_phone_e164: '+12125550101', callee_phone_e164: '+12125550102',
    callee_extension_type: 'user', forwarded_by_extension_type: 'callQueue', forwarded_by_extension_number: '8001' };
  const insert = vi.fn(async () => ({ error: null }));
  const database = { from: (name: string) => ({ insert,
    select: () => ({ eq: () => ({ single: () => name === 'rb_calls' ? { data: null, error: { code: 'PGRST116' } } :
      { data: { name: '111', route_kind: 'MAIN', enabled: true }, error: null } }) }) }) };
  vi.mocked(mightBeBridged).mockImplementation(async (_event, held) => bridge && !held);
  const deps: ProcessorDependencies = { config: loadConfig(), supabase: database as unknown as ProcessorDependencies['supabase'],
    mondayCreate: vi.fn(async () => '123'), mondayUpdateStatus: vi.fn(), slackPost: vi.fn(async () => ({ ok: true, ts: '1.99' })),
    now: Date.now, lifxOff: vi.fn() };
  const message = { Records: [{ body: JSON.stringify(event), attributes: { SentTimestamp: String(event.event_ts_ms),
    ApproximateReceiveCount: '1' } }] } as SQSEvent;
  expect(await createProcessorHandler(deps)(message)).toEqual({ batchItemFailures: [] });
  expect(deps.mondayCreate).toHaveBeenCalledOnce();
  expect(deps.mondayCreate).toHaveBeenCalledWith(expect.objectContaining({ zoomCallId: event.call_id }));
  expect(mightBeBridged).toHaveBeenCalledWith(event);
  expect(deferNotice).toHaveBeenCalledTimes(bridge ? 1 : 0);
  expect(deps.slackPost).toHaveBeenCalledTimes(bridge ? 0 : 1);
  expect(insert).toHaveBeenCalledWith(expect.objectContaining({ call_id: event.call_id, monday_item_id: '123' }));
});

it.each(['YARD_SIGN_LANDING', 'TRUCK_LANDING', 'FIRST_NUMBER_LANDING', 'MENU_LANDING'])('holds the legacy item and Slack post when %s first reports overflow', async env => {
  vi.stubEnv(env, '+12125550130');
  try {
    const { createProcessorHandler } = await import('../src/processor');
    vi.mocked(mightBeBridged).mockResolvedValue(true);
    const insert = vi.fn(async () => ({ error: null }));
    const database = { from: (table: string) => ({ insert, select: () => ({ eq: () => ({ single: () => table === 'rb_calls'
      ? { data: null, error: { code: 'PGRST116' } } : { data: { name: 'Office Hours Overflow', route_kind: 'OVERFLOW', enabled: true } } }) }) }) };
    const deps: ProcessorDependencies = { config: loadConfig(), supabase: database as unknown as ProcessorDependencies['supabase'],
      mondayCreate: vi.fn(), mondayUpdateStatus: vi.fn(), slackPost: vi.fn(), lifxOff: vi.fn(), now: Date.now };
    const event = { call_id: '50123', event_type: 'phone.callee_ringing', event_ts_ms: Date.now(), caller_phone_e164: '+12125550121',
      forwarded_by_extension_type: 'callQueue', forwarded_by_extension_number: '8101' };
    const result = await createProcessorHandler(deps)({ Records: [{ body: JSON.stringify(event),
      attributes: { ApproximateReceiveCount: '1', SentTimestamp: String(event.event_ts_ms) } }] } as SQSEvent);
    expect(result.batchItemFailures).toHaveLength(0);
    expect(deferNotice).toHaveBeenCalledWith(expect.objectContaining({ call_id: event.call_id }), true);
    expect(deps.mondayCreate).not.toHaveBeenCalled();
    expect(deps.slackPost).not.toHaveBeenCalled();
  } finally { vi.unstubAllEnvs(); }
});

describe('whole-call status for Radius and Yard Sign', () => {
  it('recognizes Truck after-hours overflow only on the original call path', async () => {
    const { reachedQueueOverflow } = await import('../src/queue-outcomes');
    const leg = { call_id: '42', callee_ext_type: 'auto_receptionist', callee_ext_number: '9003' };
    const path = { call_id: '42', call_elements: [leg] };
    expect(reachedQueueOverflow('42', path, true)).toBe(true);
    expect(reachedQueueOverflow('99', path, true)).toBe(false);
    expect(reachedQueueOverflow('42', path, false)).toBe(false);
  });
  const now = Date.parse('2026-12-01T22:12:00Z');
  const started = now - 100_000;
  const ended = now - 40_000;
  const origin = (queue: string) => ({
    call_id: '7714461425161764763', monday_item_id: '77', forwarded_by_extension_number: queue, created_at_ms: started,
  });
  function history(queue: string, result: string) {
    return { call_id: origin(queue).call_id, direction: 'inbound', callee_ext_number: queue,
      callee_ext_type: 'call_queue', callee_did_number: ({ '8003': '+18449228339', '8013': '+18668528339' } as Record<string, string>)[queue] ?? '+19093590134',
      start_time: new Date(started).toISOString(), end_time: new Date(ended).toISOString(), call_result: result };
  }

  it.each(['8010', '8003', '8013'])('waits for completed original queue history on %s', async queue => {
    const { completedOutcome } = await import('../src/queue-outcomes');
    const call = origin(queue), row = history(queue, 'abandoned');
    const detail = { ...row, call_elements: [{ call_id: call.call_id, end_time: row.end_time, result: 'rejected', callee_ext_type: 'user' }] };
    expect(completedOutcome(call, row, detail, now)?.status).toBe('MISSED');
    expect(completedOutcome(call, row, { ...detail, call_result: undefined }, now)?.status).toBe('MISSED');
    expect(completedOutcome(call, row, { ...detail, call_elements: [{ ...detail.call_elements[0], end_time: undefined }] }, now)).toBeUndefined();
    expect(completedOutcome(call, row, { ...detail, end_time: undefined }, now)).toBeUndefined();
    expect(completedOutcome(call, row, { ...detail, call_id: 'different' }, now)).toBeUndefined();
    expect(completedOutcome(call, row, { ...detail, callee_ext_number: '8101' }, now)).toBeUndefined();
    expect(completedOutcome(call, row, { ...detail, callee_did_number: '+18778528339' }, now)).toBeUndefined();
    const overflow = history(queue, 'overflowed');
    expect(completedOutcome(call, overflow, { ...detail, ...overflow }, now)).toBeUndefined();
    const answered = { ...detail, call_elements: [...detail.call_elements,
      { call_id: call.call_id, end_time: row.end_time, result: 'answered', callee_ext_type: 'pstn' }] };
    expect(completedOutcome(call, row, answered, now)?.status).toBe('ENDED');
  });

  it.each([['8010', 'MISSED'], ['8003', 'MISSED'], ['8010', 'ENDED'], ['8003', 'ENDED'], ['8013', 'MISSED'], ['8013', 'ENDED']])(
    'keeps one item through member misses and overflow on %s until %s', async (queue, finalStatus) => {
    const { createProcessorHandler } = await import('../src/processor');
    const call = origin(queue);
    const row: Record<string, unknown> = { ...call, slack_parent_ts: '1.99', status: 'RINGING',
      route_kind: 'MAIN', last_event_ts_ms: started, last_event_rank: 10 };
    const table = (name: string) => ({
      select: () => ({ eq: (_field: string, value: string) => ({ single: async () => ({ data:
        name === 'rb_calls' ? row : { name: value, route_kind: value === '8101' ? 'OVERFLOW' : 'MAIN', enabled: true },
        error: null }) }) }),
      update: (values: object) => ({ eq: async () => { Object.assign(row, values); return { error: null }; } }),
    });
    const deps: ProcessorDependencies = { config: loadConfig(), supabase: { from: table } as unknown as ProcessorDependencies['supabase'],
      mondayCreate: vi.fn(), mondayUpdateStatus: vi.fn(), slackPost: vi.fn(async () => ({ ok: true })), lifxOff: vi.fn(async () => {}),
      now: () => now };
    const handle = createProcessorHandler(deps);
    async function deliver(body: object) {
      const event = { Records: [{ body: JSON.stringify(body), attributes: { SentTimestamp: String(now),
        ApproximateReceiveCount: '1' } }] } as SQSEvent;
      return handle(event);
    }
    const member = (event_type: string, time: number, ext: string) => ({ event_type, event_id: 'e-' + time,
      call_id: call.call_id, event_ts_ms: time, callee_extension_type: 'user',
      forwarded_by_extension_number: ext, forwarded_by_extension_type: 'callQueue' });
    await deliver(member('phone.callee_missed', started + 4000, queue));
    await deliver(member('phone.callee_ended', started + 5000, queue));
    await deliver(member('phone.callee_ringing', started + 32_000, '8101'));
    await deliver(member('phone.callee_missed', started + 35_000, '8101'));
    expect(row.status).toBe('RINGING');
    expect(deps.mondayUpdateStatus).toHaveBeenCalledTimes(1);
    expect(deps.mondayUpdateStatus).toHaveBeenCalledWith('77', 'RINGING', 'OVERFLOW');
    expect(deps.slackPost).not.toHaveBeenCalled();
    if (finalStatus === 'ENDED') {
      await deliver(member('phone.callee_answered', started + 36_000, '8101'));
      await deliver(member('phone.callee_missed', started + 37_000, '8101'));
      expect(row.status).toBe('ANSWERED');
    }
    const messagesBeforeFinal = vi.mocked(deps.slackPost).mock.calls.length;
    const outcome = { kind: 'verified-queue-outcome', call_id: call.call_id, queue, item: '77', ended, status: 'MISSED' };
    vi.mocked(deps.mondayUpdateStatus).mockRejectedValueOnce(Error('temporary Monday error'));
    expect((await deliver(outcome)).batchItemFailures).toHaveLength(1);
    expect(row.status).toBe(finalStatus === 'ENDED' ? 'ANSWERED' : 'RINGING');
    expect((await deliver(outcome)).batchItemFailures).toEqual([]);
    await deliver(outcome);
    await deliver(member('phone.callee_ringing', now + 100, '8101'));
    expect(row.status).toBe(finalStatus);
    expect(deps.mondayCreate).not.toHaveBeenCalled();
    expect(deps.slackPost).toHaveBeenCalledTimes(messagesBeforeFinal + 1);
    expect(deps.mondayUpdateStatus).toHaveBeenLastCalledWith('77', finalStatus);
  });
});
