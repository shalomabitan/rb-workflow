import { AttributeValue, DynamoDBClient, PutItemCommand, QueryCommand } from '@aws-sdk/client-dynamodb';
import { afterEach, expect, it, vi } from 'vitest';
import { openYardItem, YardItemJob } from '../src/public-yard-item';
import { createMondayItem } from '../src/monday';
import { updateSlackMessage } from '../src/slack';

vi.mock('../src/monday', async importOriginal => ({
  ...await importOriginal<typeof import('../src/monday')>(), createMondayItem: vi.fn(),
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
  const job: YardItemJob = { kind: 'open-yard-sign-item', parent: 'CA' + 'b'.repeat(32),
    channel: 'inbound', ts: '123.4567', caller: '+12125550123', started: Date.now() };
  vi.mocked(createMondayItem).mockResolvedValue('42');
  vi.mocked(updateSlackMessage).mockResolvedValue({ ok: true, ts: job.ts });
  return { rows, job };
}
it('opens one ringing Yard Sign item and links the same Slack message even after a retry', async () => {
  const { job } = fixture();
  vi.mocked(updateSlackMessage).mockRejectedValueOnce(Error('connection lost'));
  await expect(openYardItem(job)).rejects.toThrow('connection lost');
  await openYardItem(job);
  expect(createMondayItem).toHaveBeenCalledTimes(1);
  expect(createMondayItem).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
    source: 'Yard Sign', callStatus: 'RINGING', callQueue: 'MAIN', callerPhone: job.caller, zoomCallId: '',
  }), job.parent);
  expect(updateSlackMessage).toHaveBeenLastCalledWith(expect.anything(), job.channel, job.ts,
    expect.stringContaining('Yard Sign (MAIN)'));
  expect(vi.mocked(updateSlackMessage).mock.lastCall![3]).toContain('/pulses/42');
});
it('stops before creating again after an old uncertain creation or when a different alert claims the item', async () => {
  const { rows, job } = fixture();
  vi.mocked(createMondayItem).mockRejectedValueOnce(Error('uncertain'));
  await expect(openYardItem(job)).rejects.toThrow('uncertain');
  rows.get('claim')!.started = { N: String(Date.now() - 21 * 60000) };
  await expect(openYardItem(job)).rejects.toThrow('uncertain Yard Sign');
  await expect(openYardItem({ ...job, ts: '987.6543' })).rejects.toThrow('uncertain Yard Sign');
  expect(createMondayItem).toHaveBeenCalledTimes(1);
});
