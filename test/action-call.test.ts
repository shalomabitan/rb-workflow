import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { actionLink, ActionKind } from '../src/action-call-link';
import { openAction } from '../src/action-call';
import { incomingMessage, entryRoutes } from '../src/incoming-alerts';
import { MONDAY_BOARD_ID, readActionCall } from '../src/monday';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';

const parent = 'CA' + 'a'.repeat(32);
const formUrl = 'https://superform.spot-nik.com/instance/example-form';
beforeEach(() => {
  vi.stubEnv('ACTION_CALL_BASE_URL', 'https://test.invalid');
  vi.stubEnv('ACTION_CALL_SIGNING_KEY', 'test-key-for-this-environment');
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function path(kind: ActionKind, id: string) {
  const [k, i, token] = new URL(actionLink({ kind, id })!).pathname.split('/').slice(2);
  return { pathParameters: { kind: k, id: i, token } };
}

it.each(entryRoutes)('puts one working Action Call link on the first %s alert and the linked update', async route => {
  const call = { route, callerNumber: '+12125550100', parentSid: parent, verifiedNumberCalled: '+18553028339' };
  for (const item of [undefined, '721']) {
    const text = incomingMessage({ ...call, mondayItemId: item });
    expect(text).not.toContain('Open in Monday');
    expect(text.match(/\|Action Call>/g)).toHaveLength(1);
    const link = text.match(/<(https:[^|]+)\|Action Call>/)![1];
    const [, , kind, id, token] = new URL(link).pathname.split('/');
    const find = vi.fn(async () => '721');
    const read = vi.fn(async () => ({ state: 'ready' as const, url: formUrl }));
    const result = await openAction({ pathParameters: { kind, id, token } }, find, read);
    expect(find).toHaveBeenCalledWith({ kind: item ? 'item' : route, id: item ?? parent });
    expect(read).toHaveBeenCalledWith(process.env.MONDAY_API_TOKEN!, '721');
    expect(result).toMatchObject({ statusCode: 303, headers: { Location: formUrl, 'Referrer-Policy': 'no-referrer' } });
  }
  expect(incomingMessage({ ...call, mondayItemId: '721', legacyLink: true })).toContain('Open in Monday');
});

it('rejects a changed item, route, signature or missing signature before reading records', async () => {
  const event = path('item','123');
  const find = vi.fn();
  for (const patch of [{ id: '124' }, { kind: 'zoom' }, { token: 'x' }, { token: '' }, { kind: '__proto__' }]) {
    expect((await openAction({ pathParameters: { ...event.pathParameters, ...patch } }, find)).statusCode).toBe(404);
  }
  expect(find).not.toHaveBeenCalled();
});

it('automatically retries an early tap, opens the same form when ready and stops for an archived call', async () => {
  const event = path('item', '721');
  const read = vi.fn().mockResolvedValueOnce({ state: 'pending' }).mockResolvedValueOnce({ state: 'ready', url: formUrl })
    .mockResolvedValueOnce({ state: 'archived' });
  const find = async () => '721';
  expect((await openAction(event, find, read)).body).toContain('url=?wait=1');
  expect((await openAction({ ...event, queryStringParameters: { wait: '1' } }, find, read)).headers).toHaveProperty('Location', formUrl);
  expect((await openAction(event, find, read)).statusCode).toBe(410);
  expect((await openAction({ ...event, queryStringParameters: { wait: '10' } }, async () => undefined, read)).body).toContain('Try again');
});

it('binds a tap on the first marketing alert to the receipt of that exact queue and parent', async () => {
  const send = vi.spyOn(DynamoDBClient.prototype, 'send').mockResolvedValue({ Item: { item: { S: '721' } } } as never);
  const read = vi.fn().mockResolvedValue({ state: 'ready', url: formUrl });
  expect((await openAction(path('truck', parent), undefined, read)).statusCode).toBe(303);
  expect((send.mock.calls[0][0] as any).input.Key).toEqual({ pk: { S: 'truck/public/' + parent }, sk: { S: 'item' } });
  expect(read).toHaveBeenCalledWith(process.env.MONDAY_API_TOKEN!, '721');
});

it('takes the actual instance URL only from the correct item and board', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  for (const [id, board, url, ok] of [
    ['721', MONDAY_BOARD_ID, formUrl, true], ['721', '99', formUrl, false], ['72', MONDAY_BOARD_ID, formUrl, false],
    ['721', MONDAY_BOARD_ID, 'https://superform.spot-nik.com.evil.invalid/instance/x', false],
    ['721', MONDAY_BOARD_ID, 'https://name@superform.spot-nik.com/instance/x', false],
  ] as const) {
    fetch.mockResolvedValueOnce(Response.json({ data: { items: [{ id, state: 'active', board: { id: board }, column_values: [{ url }] }] } }));
    const result = readActionCall('token','721');
    if (ok) await expect(result).resolves.toEqual({ state: 'ready', url });
    else await expect(result).rejects.toThrow();
  }
});
