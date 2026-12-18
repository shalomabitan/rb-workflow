import { AttributeValue, DynamoDBClient, PutItemCommand, QueryCommand } from '@aws-sdk/client-dynamodb';
import { afterEach, expect, it, vi } from 'vitest';
import { openTrackedItem, TrackedItemJob } from '../src/tracked-queue-item';
import { actionCallState, createMondayItem, labelRingingPostcard } from '../src/monday';
import { updateSlackMessage } from '../src/slack';

vi.mock('../src/monday', async importOriginal => ({
  ...await importOriginal<typeof import('../src/monday')>(), createMondayItem: vi.fn(), actionCallState: vi.fn(), labelRingingPostcard: vi.fn(),
}));
vi.mock('../src/slack', async importOriginal => ({
  ...await importOriginal<typeof import('../src/slack')>(), updateSlackMessage: vi.fn(),
}));
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); vi.unstubAllEnvs(); });

function fixture() {
  vi.stubEnv('BRIDGE_NOTICE_TABLE', 'test');
  vi.stubEnv('MONDAY_API_TOKEN', 'test');
  vi.stubEnv('SLACK_BOT_TOKEN', 'test');
  vi.stubEnv('SLACK_CHANNEL_ID', 'inbound');
  vi.stubEnv('YARD_SIGN_LANDING', '+12125550111');
  const rows = new Map<string, Record<string, AttributeValue>>();
  vi.spyOn(DynamoDBClient.prototype, 'send').mockImplementation(async command => {
    if (command instanceof QueryCommand) return { Items: [...rows.values()] };
    if (!(command instanceof PutItemCommand)) throw Error('unexpected call');
    const row = command.input.Item!, key = row.sk.S!;
    if (rows.has(key)) throw Object.assign(Error('already exists'), { name: 'ConditionalCheckFailedException' });
    rows.set(key, row);
    return {};
  });
  const job: TrackedItemJob = { kind: 'open-yard-sign-item', parent: 'CA' + 'b'.repeat(32),
    channel: 'inbound', ts: '123.4567', caller: '+12125550123', started: Date.now() };
  vi.mocked(createMondayItem).mockResolvedValue('42');
  vi.mocked(actionCallState).mockResolvedValue('ready');
  vi.mocked(updateSlackMessage).mockResolvedValue({ ok: true, ts: job.ts });
  return { rows, job };
}
it('cannot create a new private-bridge item for a queue after native cutover', async () => {
  const { job } = fixture();
  vi.stubEnv('NATIVE_CUSTOMER_QUEUE_EXTENSIONS', '8003');
  await openTrackedItem(job);
  expect(createMondayItem).not.toHaveBeenCalled();
  expect(updateSlackMessage).not.toHaveBeenCalled();
});
it.each([['open-yard-sign-item', 'Yard Sign'], ['open-truck-item', 'Truck'], ['open-radius-item', 'Radius']] as const)(
  'opens one ringing item and links the same Slack message on retries for %s', async (kind, source) => {
  vi.stubEnv('RADIUS_LANDING', '+12125550113');
  vi.stubEnv('TRUCK_LANDING', '+12125550112');
  const { job } = fixture();
  job.kind = kind;
  vi.mocked(updateSlackMessage).mockRejectedValueOnce(Error('connection lost'));
  await expect(openTrackedItem(job)).rejects.toThrow('connection lost');
  await openTrackedItem(job);
  expect(createMondayItem).toHaveBeenCalledTimes(1);
  expect(createMondayItem).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
    source, callStatus: 'RINGING', callQueue: 'MAIN', callerPhone: job.caller, zoomCallId: '',
  }), job.parent);
  expect(updateSlackMessage).toHaveBeenLastCalledWith(expect.anything(), job.channel, job.ts,
    expect.stringContaining(source + ' (MAIN)'));
  expect(vi.mocked(updateSlackMessage).mock.lastCall![3]).toContain('/pulses/42');
});
it.each([['open-queue111-item', 'FIRST_NUMBER_LANDING', 'Main'], ['open-receptionist-item', 'MENU_LANDING', 'Main Auto Receptionist']] as const)(
  'prepares a single %s board item before posting and preserves its link on redelivery', async (kind, env, source) => {
  const { job, rows } = fixture();
  vi.stubEnv(env, '+12125550120');
  const prepare = { ...job, kind, ts: '', prepare: true };
  await openTrackedItem(prepare);
  await openTrackedItem(prepare);
  expect(rows.get('prepared')?.item.S).toBe('42');
  expect(createMondayItem).toHaveBeenCalledOnce();
  expect(createMondayItem).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ source,
    callStatus: 'RINGING', callQueue: 'MAIN' }), job.parent);
  await openTrackedItem({ ...job, kind, postedItem: '42' });
  expect(rows.get('item')?.item.S).toBe('42');
  expect(rows.get('form-ready')?.item.S).toBe('42');
  expect(updateSlackMessage).not.toHaveBeenCalled();
  // Redelivery cannot replace the verified queue label on an already-linked post.
  await openTrackedItem({ ...job, kind });
  expect(updateSlackMessage).not.toHaveBeenCalled();
  rows.delete('linked');
  // If the initial post beat Monday, patch that exact post once.
  await openTrackedItem({ ...job, kind });
  await openTrackedItem({ ...job, kind });
  expect(updateSlackMessage).toHaveBeenCalledTimes(1);
});
it('stops before creating again after an old uncertain creation or when a different alert claims the item', async () => {
  const { rows, job } = fixture();
  vi.mocked(createMondayItem).mockRejectedValueOnce(Error('uncertain'));
  await expect(openTrackedItem(job)).rejects.toThrow('uncertain');
  rows.get('claim')!.started = { N: String(Date.now() - 21 * 60000) };
  await expect(openTrackedItem(job)).rejects.toThrow('uncertain Yard Sign');
  await expect(openTrackedItem({ ...job, ts: '987.6543' })).rejects.toThrow('uncertain Yard Sign');
  expect(createMondayItem).toHaveBeenCalledTimes(1);
});

it.each([true, false])('keeps the same Slack post and board form if postcard evidence arrives early or late (%s)', async early => {
  const { job, rows } = fixture();
  vi.stubEnv('FIRST_NUMBER_LANDING', '+12125550120');
  const call = { ...job, kind: 'open-queue111-item' as const, name: 'Caller' }, number = '+18553028339';
  const proof = { sk: { S: 'postcard' }, caller: { S: job.caller }, public_did: { S: number } };
  const { applyEarlyPostcard } = await import('../src/tracked-queue-item');
  vi.mocked(labelRingingPostcard).mockResolvedValue(true);
  if (early) rows.set('postcard', proof);
  await openTrackedItem({ ...call, prepare: true, ts: '' });
  expect(createMondayItem).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ callQueue: early ? 'POSTCARD' : 'MAIN' }), job.parent);
  await openTrackedItem({ ...call, postedItem: '42', postedPostcard: early ? number : undefined });
  rows.set('postcard', proof);
  await applyEarlyPostcard(job.parent);
  await applyEarlyPostcard(job.parent);
  expect(labelRingingPostcard).toHaveBeenCalledWith(expect.anything(), '42');
  expect(updateSlackMessage).toHaveBeenCalledTimes(early ? 0 : 1);
  if (!early) expect(updateSlackMessage).toHaveBeenCalledWith(expect.anything(), call.channel, call.ts, expect.stringContaining('111 (MAIN)'));
  expect(createMondayItem).toHaveBeenCalledTimes(1);
  expect(rows.get('form-ready')?.item.S).toBe('42');
});
