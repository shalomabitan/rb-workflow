import { afterEach, expect, it, vi } from 'vitest';
import { DynamoDBClient, PutItemCommand, QueryCommand } from '@aws-sdk/client-dynamodb';
import type { NormalizedEvent } from '../src/types';
import { liveMainBridge } from '../src/bridge-notices';
import { completedOutcome } from '../src/queue-outcomes';
import { finishTrackedQueueItem, MONDAY_BOARD_ID, MONDAY_COLUMNS as c, updateLiveMainItem } from '../src/monday';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
const route = 'receptionist', landing = '+12125550102', parent = 'CA' + 'b'.repeat(32);
const event = { event_type: 'phone.callee_ringing', call_id: '123', caller_phone_e164: '+12125550101',
  callee_phone_e164: landing, event_ts_ms: Date.now(), event_id: 'one' } satisfies NormalizedEvent;

it('requires the private landing and one parent, then follows the same Zoom ID into shared overflow', async () => {
  vi.stubEnv('BRIDGE_NOTICE_TABLE', 'test');
  vi.stubEnv('MENU_LANDING', landing);
  let count = 1;
  const rows = new Map<string, Record<string, { S?: string }>>();
  vi.spyOn(DynamoDBClient.prototype, 'send').mockImplementation(async cmd => {
    if (cmd instanceof QueryCommand) {
      const key = cmd.input.ExpressionAttributeValues![':pk'].S!;
      return { Items: key.startsWith('caller/') ? Array.from({ length: count }, () => ({ sk: { S: parent } })) : rows.has(key) ? [rows.get(key)] : [] };
    }
    if (!(cmd instanceof PutItemCommand)) throw Error('Unexpected command');
    rows.set(cmd.input.Item!.pk.S!, cmd.input.Item!);
    return {};
  });
  expect(await liveMainBridge({ ...event, callee_phone_e164: '+12125550103' })).toBeUndefined();
  count = 2;
  expect(await liveMainBridge(event)).toBeUndefined();
  count = 1;
  expect(await liveMainBridge(event)).toEqual({ parent, route });
  expect(await liveMainBridge({ ...event, callee_phone_e164: undefined })).toEqual({ parent, route });
  expect(await liveMainBridge({ ...event, call_id: '321', callee_phone_e164: undefined })).toBeUndefined();
});

it('distinguishes the receptionist greeting, an answered member and a completed external overflow leg', () => {
  const row = { call_id: '123', start_time: '2026-12-03T10:00:00Z', end_time: '2026-12-03T10:01:00Z',
    callee_ext_type: 'auto_receptionist', callee_ext_number: '100004', direction: 'inbound',
    callee_did_number: landing, call_result: 'answered' };
  const arrival = { call_id: row.call_id, result: 'accepted', callee_ext_type: 'auto_receptionist', end_time: row.end_time };
  const overflow = { call_id: row.call_id, event: 'overflow', result: 'answered', callee_did_number: '+12125550109', end_time: row.end_time };
  const run = (legs: object[]) => completedOutcome({ call_id: row.call_id, forwarded_by_extension_number: row.callee_ext_number,
    monday_item_id: '77', created_at_ms: Date.parse(row.start_time) }, row, { ...row, call_path: legs }, Date.parse(row.end_time),
    { extension: row.callee_ext_number, number: landing, entryType: 'auto_receptionist' });
  expect(run([arrival])?.status).toBe('MISSED');
  expect(run([arrival, { ...arrival, callee_ext_type: 'user', result: 'answered' }])?.status).toBe('ENDED');
  expect(run([arrival, overflow])?.status).toBe('ENDED');
  expect(run([arrival, { ...overflow, call_id: '456' }])?.status).toBe('MISSED');
  expect(run([arrival, { ...overflow, end_time: undefined }])).toBeUndefined();
});

it('shows live overflow and protects the existing form, item and staff-entered status on reconciliation', async () => {
  const changes: Record<string, unknown>[] = [];
  const values = { [c.SOURCE]: 'Main', [c.CALL_QUEUE]: 'MAIN', [c.CALL_STATUS]: 'IN PROGRESS', [c.ZOOM_CALL_ID]: '', [c.NUMBER_CALLED]: '' };
  vi.stubGlobal('fetch', vi.fn(async (_url, opts) => {
    const body = JSON.parse(opts.body);
    if (body.query.includes('change_multiple_column_values')) changes.push(JSON.parse(body.variables.columnValues));
    return Response.json({ data: { items: [{ id: '77', state: 'active', board: { id: MONDAY_BOARD_ID },
      column_values: Object.entries(values).map(([id, text]) => ({ id, text })) }] } });
  }));
  await updateLiveMainItem('token', '77', 'Main', true, true);
  await finishTrackedQueueItem('token', '77', '123', '+18553028339', '111', 'ENDED', true, 'Main');
  expect(changes[0]).toEqual({ [c.CALL_QUEUE]: { label: 'OVERFLOW' } });
  expect(changes[1]).toEqual({ [c.CALL_QUEUE]: { label: '111' }, [c.SOURCE]: '111', [c.ZOOM_CALL_ID]: '123',
    [c.NUMBER_CALLED]: { phone: '+18553028339', countryShortName: 'US' } });
});
