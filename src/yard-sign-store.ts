import { DynamoDBClient, PutItemCommand, QueryCommand, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import type { AttributeValue, QueryCommandOutput } from '@aws-sdk/client-dynamodb';
import type { NormalizedEvent } from './types';

export const privateLine = '+18057931506';
export const yardSignNumber = '+18449228339';
export const incomingChannel = 'C068DPNNNP2';
export const parentPattern = /^CA[0-9a-f]{32}$/i;
const db = new DynamoDBClient({ maxAttempts: 3 });
const table = () => process.env.BRIDGE_NOTICE_TABLE;
const key = (kind: string, id: string) => ({ pk: { S: 'yard-sign/' + kind }, sk: { S: id } });
type Fields = Record<string, AttributeValue>;
export interface PilotRun {
  id: string; caller: string; start: number; child?: string; initiated?: number; finished?: boolean;
  ts?: string; item?: string; messageClaim?: string; itemClaim?: string; edited?: string; zoom?: string;
}
export interface HeldCall { id: string; runId: string; event: NormalizedEvent; done?: string;
  ts?: string; item?: string; messageClaim?: string; itemClaim?: string; edited?: string }

function parseRun(row: Fields): PilotRun {
  return { id: row.sk.S!, caller: row.caller.S!, start: Number(row.started.N), child: row.child?.S,
    initiated: row.initiated && Number(row.initiated.N), ts: row.ts?.S, item: row.item?.S,
    messageClaim: row.messageClaim?.S, itemClaim: row.itemClaim?.S, edited: row.edited?.S,
    finished: row.done?.S === 'yes', zoom: row.zoom?.S };
}
async function list(kind: string) {
  const rows: Fields[] = [];
  let cursor;
  do {
    const page: QueryCommandOutput = await db.send(new QueryCommand({ TableName: table(), ConsistentRead: true,
      ExclusiveStartKey: cursor, KeyConditionExpression: 'pk = :pk',
      ExpressionAttributeValues: { ':pk': { S: 'yard-sign/' + kind } } }));
    rows.push(...(page.Items || []));
    cursor = page.LastEvaluatedKey;
  } while (cursor);
  return rows;
}
export async function runs() { return (await list('run')).map(parseRun); }
export async function held(): Promise<HeldCall[]> {
  return (await list('held')).map(row => ({ id: row.sk.S!, runId: row.parent.S!,
    event: JSON.parse(row.original.S!), done: row.done?.S, ts: row.ts?.S, item: row.item?.S,
    messageClaim: row.messageClaim?.S, itemClaim: row.itemClaim?.S, edited: row.edited?.S }));
}
const conditional = (e: unknown) => (e as Error).name === 'ConditionalCheckFailedException';
async function putOnce(item: Fields) {
  try {
    await db.send(new PutItemCommand({ TableName: table(), Item: item, ConditionExpression: 'attribute_not_exists(pk)' }));
    return true;
  } catch (e) { if (!conditional(e)) throw e; return false; }
}
const ttl = () => ({ N: String(Math.floor(Date.now() / 1000) + 7 * 86400) });
export async function openRun(id: string, caller: string) {
  const created = await putOnce({ ...key('run', id), caller: { S: caller }, started: { N: String(Date.now()) }, expires: ttl() });
  if (!created && !(await runs()).some(r => r.id === id && r.caller === caller)) throw Error('Conflicting private call');
}
export async function recordLeg(id: string, child: string, at: number) {
  await db.send(new UpdateItemCommand({ TableName: table(), Key: key('run', id),
    ConditionExpression: 'attribute_exists(pk) AND (attribute_not_exists(#child) OR #child = :child)',
    UpdateExpression: 'SET #child = :child, #initiated = if_not_exists(#initiated, :at)',
    ExpressionAttributeNames: { '#child': 'child', '#initiated': 'initiated' },
    ExpressionAttributeValues: { ':child': { S: child }, ':at': { N: String(at) } } }));
}
export async function setReceipt(kind: 'run' | 'held', id: string, field: string, value: string, claim = false) {
  try {
    await db.send(new UpdateItemCommand({ TableName: table(), Key: key(kind, id),
      ConditionExpression: 'attribute_exists(pk) AND ' + (claim ? 'attribute_not_exists(#field)' : '(attribute_not_exists(#field) OR #field = :v)'),
      UpdateExpression: 'SET #field = :v', ExpressionAttributeNames: { '#field': field },
      ExpressionAttributeValues: { ':v': { S: value } } }));
    return true;
  } catch (e) { if (claim && conditional(e)) return false; throw e; }
}
export function candidates(event: NormalizedEvent, attempts: PilotRun[]): PilotRun[] {
  if (event.caller_phone_e164 !== privateLine) return [];
  // This private outbound leg is limited to 90 seconds after Zoom picks up.
  // Include the PSTN setup timeout and delayed member events by their Zoom event time.
  const time = event.ringing_start_time_ms || event.event_ts_ms;
  return attempts.filter(r => time >= r.start - 3000 && time <= r.start + 165000);
}
export async function holdPrivateNotice(event: NormalizedEvent) {
  if (process.env.YARD_SIGN_PILOT !== 'prod' || !table() || event.caller_phone_e164 !== privateLine) return false;
  const matches = candidates(event, await runs());
  if (!matches.length) return false;
  if (matches.length !== 1) throw Error('Overlapping private Yard Sign sessions');
  await putOnce({ ...key('held', event.call_id), parent: { S: matches[0].id },
    original: { S: JSON.stringify(event) }, expires: ttl() });
  return true;
}
