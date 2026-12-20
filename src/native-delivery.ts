import { createHash } from 'node:crypto';
import { DynamoDBClient, PutItemCommand, QueryCommand } from '@aws-sdk/client-dynamodb';
import type { AttributeValue } from '@aws-sdk/client-dynamodb';

export type NativeDestination = 'monday' | 'slack';
export interface NativeOwner { callId: string; route: string; caller: string; did: string }
export type NativeReceipt = { state: 'sent'; id: string } | { state: 'uncertain' };
export interface NativeSnapshot { fingerprint: string; monday?: NativeReceipt; slack?: NativeReceipt }
export interface NativeDeliveryStore {
  claim(owner: NativeOwner): Promise<boolean>;
  read(callId: string): Promise<NativeSnapshot | undefined>;
  record(callId: string, destination: NativeDestination, receipt: NativeReceipt): Promise<void>;
}
export const nativeOwnerFingerprint = (owner: NativeOwner) => createHash('sha256')
  .update(JSON.stringify([owner.callId, owner.route, owner.caller, owner.did])).digest('hex');
const reconcile = () => new Error('Native delivery requires reconciliation; do not resend blindly');

export async function deliverNativeOnce(store: NativeDeliveryStore, owner: NativeOwner,
  send: Record<NativeDestination, () => Promise<string>>): Promise<{ monday: string; slack: string }> {
  if (!await store.claim(owner)) {
    const saved = await store.read(owner.callId);
    if (saved?.fingerprint !== nativeOwnerFingerprint(owner) || saved.monday?.state !== 'sent' || saved.slack?.state !== 'sent') throw reconcile();
    return { monday: saved.monday.id, slack: saved.slack.id };
  }
  const deliver = async (destination: NativeDestination) => {
    let id: string;
    try {
      id = await send[destination]();
      if (typeof id !== 'string' || !id.trim() || id.length > 512) throw reconcile();
    } catch {
      // A provider may have accepted an ambiguous send. Never automatically resend it.
      await store.record(owner.callId, destination, { state: 'uncertain' });
      throw reconcile();
    }
    // A failed/ambiguous receipt write must not be replaced with another send.
    await store.record(owner.callId, destination, { state: 'sent', id });
    return id;
  };
  const results = await Promise.allSettled([deliver('monday'), deliver('slack')]);
  if (results[0].status !== 'fulfilled' || results[1].status !== 'fulfilled') throw reconcile();
  return { monday: results[0].value, slack: results[1].value };
}

const db = new DynamoDBClient({ maxAttempts: 1 });
const pk = (id: string) => 'native-delivery/' + id;
function table() {
  const name = process.env.BRIDGE_NOTICE_TABLE;
  if (!name) throw Error('Native delivery ownership table is required');
  return name;
}
async function put(callId: string, sk: string, fields: Record<string, AttributeValue>) {
  await db.send(new PutItemCommand({ TableName: table(), Item: {
    pk: { S: pk(callId) }, sk: { S: sk }, ...fields,
  }, ConditionExpression: 'attribute_not_exists(pk)' }));
}
function receipt(row: Record<string, AttributeValue>): NativeReceipt {
  if (row.state?.S === 'sent' && row.id?.S) return { state: 'sent', id: row.id.S };
  return { state: 'uncertain' };
}
export const nativeDeliveryStore: NativeDeliveryStore = {
  async claim(owner) {
    try { await put(owner.callId, 'claim', { fingerprint: { S: nativeOwnerFingerprint(owner) } }); return true; }
    catch (error) { if ((error as Error).name === 'ConditionalCheckFailedException') return false; throw error; }
  },
  async read(callId) {
    const result = await db.send(new QueryCommand({ TableName: table(), ConsistentRead: true,
      KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': { S: pk(callId) } } }));
    if (result.LastEvaluatedKey) throw reconcile();
    const rows = result.Items || [], claim = rows.find(row => row.sk?.S === 'claim');
    if (!claim?.fingerprint?.S) return;
    const monday = rows.find(row => row.sk?.S === 'monday'), slack = rows.find(row => row.sk?.S === 'slack');
    return { fingerprint: claim.fingerprint.S, monday: monday && receipt(monday), slack: slack && receipt(slack) };
  },
  async record(callId, destination, result) {
    await put(callId, destination, { state: { S: result.state }, ...(result.state === 'sent' ? { id: { S: result.id } } : {}) });
  },
};
// Ownership has no automatic TTL: expiry must never turn an old retry into a new send.
// Rows retain a fingerprint and provider IDs, not raw caller numbers or payloads.
