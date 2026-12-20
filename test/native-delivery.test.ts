import { afterEach, expect, it, vi } from 'vitest';
import { DynamoDBClient, PutItemCommand, QueryCommand } from '@aws-sdk/client-dynamodb';
import { deliverNativeOnce, nativeDeliveryStore, type NativeDeliveryStore, type NativeOwner } from '../src/native-delivery';
import { memoryNativeDeliveryStore } from './helpers/native-delivery';
const owner: NativeOwner = { callId: '7721000000000000000', caller: '+12125550123', did: '+18449228339', route: '8003' };
const sends = () => ({ monday: vi.fn(async () => '71'), slack: vi.fn(async () => '123.456') });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
it('starts both destinations after ownership and recovers receipts with a fresh dispatcher', async () => {
  const store = memoryNativeDeliveryStore(), send = sends(); let release!: (id: string) => void;
  send.monday.mockImplementation(() => new Promise(r => { release = r; }));
  const pending = deliverNativeOnce(store, owner, send);
  await vi.waitFor(() => expect(send.slack).toHaveBeenCalledOnce());
  release('71'); await pending;
  expect(await deliverNativeOnce(store, owner, send)).toEqual({ monday: '71', slack: '123.456' });
  expect(send.monday).toHaveBeenCalledOnce(); expect(send.slack).toHaveBeenCalledOnce();
});
it('never sends without durable ownership', async () => {
  const store = memoryNativeDeliveryStore(), send = sends();
  store.claim = async () => { throw Error('storage unavailable'); };
  await expect(deliverNativeOnce(store, owner, send)).rejects.toThrow('storage unavailable');
  expect(send.monday).not.toHaveBeenCalled(); expect(send.slack).not.toHaveBeenCalled();
});
it('retains an uncertain send and the other receipt without resending either on retry', async () => {
  const store = memoryNativeDeliveryStore(), send = sends();
  send.monday.mockRejectedValueOnce(Error('provider may have accepted'));
  await expect(deliverNativeOnce(store, owner, send)).rejects.toThrow('reconciliation');
  expect((await store.read(owner.callId))?.monday).toEqual({ state: 'uncertain' });
  expect((await store.read(owner.callId))?.slack).toEqual({ state: 'sent', id: '123.456' });
  await expect(deliverNativeOnce(store, owner, send)).rejects.toThrow('reconciliation');
  expect(send.monday).toHaveBeenCalledOnce(); expect(send.slack).toHaveBeenCalledOnce();
});
it('requires reconciliation after a receipt write was lost before commit', async () => {
  const base = memoryNativeDeliveryStore(), send = sends();
  const store: NativeDeliveryStore = { ...base, record: async (id, dest, receipt) => {
    if (dest === 'monday') throw Error('receipt unavailable');
    await base.record(id, dest, receipt);
  } };
  await expect(deliverNativeOnce(store, owner, send)).rejects.toThrow('reconciliation');
  await expect(deliverNativeOnce(base, owner, send)).rejects.toThrow('reconciliation');
  expect(send.monday).toHaveBeenCalledOnce(); expect(send.slack).toHaveBeenCalledOnce();
});
it('recovers committed receipts after their acknowledgement was lost without repeating sends', async () => {
  const base = memoryNativeDeliveryStore(), send = sends();
  const store: NativeDeliveryStore = { ...base, record: async (id, dest, receipt) => {
    await base.record(id, dest, receipt);
    if (dest === 'monday') throw Error('receipt committed, response lost');
  } };
  await expect(deliverNativeOnce(store, owner, send)).rejects.toThrow('reconciliation');
  expect(await deliverNativeOnce(base, owner, send)).toEqual({ monday: '71', slack: '123.456' });
  expect(send.monday).toHaveBeenCalledOnce(); expect(send.slack).toHaveBeenCalledOnce();
});
it('does not create a new owner for a different caller or route with the same original call ID', async () => {
  const store = memoryNativeDeliveryStore(), send = sends(); await deliverNativeOnce(store, owner, send);
  await expect(deliverNativeOnce(store, { ...owner, caller: '+12125550124' }, send)).rejects.toThrow('reconciliation');
  await expect(deliverNativeOnce(store, { ...owner, route: '8013' }, send)).rejects.toThrow('reconciliation');
  expect(send.monday).toHaveBeenCalledOnce();
});
it('never resends after a crash between ownership and the first provider call', async () => {
  const store = memoryNativeDeliveryStore(), send = sends(); await store.claim(owner);
  await expect(deliverNativeOnce(store, owner, send)).rejects.toThrow('reconciliation');
  expect(send.monday).not.toHaveBeenCalled(); expect(send.slack).not.toHaveBeenCalled();
});
it('prevents concurrent owners and allows the owning attempt to finish', async () => {
  const store = memoryNativeDeliveryStore(), send = sends(); let release!: (id: string) => void;
  send.monday.mockImplementation(() => new Promise(r => { release = r; }));
  const first = deliverNativeOnce(store, owner, send);
  await vi.waitFor(() => expect(send.slack).toHaveBeenCalledOnce());
  await expect(deliverNativeOnce(store, owner, send)).rejects.toThrow('reconciliation');
  release('71'); await first; expect(send.monday).toHaveBeenCalledOnce();
});
it('keeps two original calls from the same customer separate', async () => {
  const store = memoryNativeDeliveryStore(), send = sends();
  await Promise.all([deliverNativeOnce(store, owner, send), deliverNativeOnce(store, { ...owner, callId: '7721000000000000001' }, send)]);
  expect(send.monday).toHaveBeenCalledTimes(2); expect(send.slack).toHaveBeenCalledTimes(2);
});
it('uses conditional durable claims/receipts and strongly consistent reads with no automatic ownership expiry', async () => {
  vi.stubEnv('BRIDGE_NOTICE_TABLE', 'offline-table');
  const records: any[] = [];
  const spy = vi.spyOn(DynamoDBClient.prototype, 'send').mockImplementation(async command => {
    if (command instanceof PutItemCommand) { records.push(command.input.Item); return {}; }
    if (command instanceof QueryCommand) {
      expect(command.input.ConsistentRead).toBe(true); return { Items: records };
    }
    throw Error('Unexpected command');
  });
  expect(await nativeDeliveryStore.claim(owner)).toBe(true);
  await nativeDeliveryStore.record(owner.callId, 'monday', { state: 'sent', id: '71' });
  await nativeDeliveryStore.record(owner.callId, 'slack', { state: 'sent', id: '123.456' });
  expect((await nativeDeliveryStore.read(owner.callId))?.monday).toEqual({ state: 'sent', id: '71' });
  for (const [command] of spy.mock.calls) if (command instanceof PutItemCommand) {
    expect(command.input.ConditionExpression).toBe('attribute_not_exists(pk)');
    expect(command.input.Item?.expires).toBeUndefined();
    expect(JSON.stringify(command.input.Item)).not.toContain(owner.caller);
  }
});
it('only treats conditional-claim conflicts as existing ownership', async () => {
  vi.stubEnv('BRIDGE_NOTICE_TABLE', 'offline-table');
  const spy = vi.spyOn(DynamoDBClient.prototype, 'send');
  spy.mockRejectedValueOnce(Object.assign(Error('conflict'), { name: 'ConditionalCheckFailedException' }));
  expect(await nativeDeliveryStore.claim(owner)).toBe(false);
  spy.mockRejectedValueOnce(Error('connection lost'));
  await expect(nativeDeliveryStore.claim(owner)).rejects.toThrow('connection lost');
});
it('fails before network activity without a configured ownership table', async () => {
  vi.stubEnv('BRIDGE_NOTICE_TABLE', ''); const spy = vi.spyOn(DynamoDBClient.prototype, 'send');
  await expect(nativeDeliveryStore.claim(owner)).rejects.toThrow('ownership table');
  expect(spy).not.toHaveBeenCalled();
});
