import { AttributeValue, DynamoDBClient, PutItemCommand, QueryCommand } from '@aws-sdk/client-dynamodb';
import { callerKey } from './bridge-notices';
import { isPostcardNumber } from './postcards';
import type { NormalizedEvent } from './types';

const db = new DynamoDBClient({ maxAttempts: 2 });
type Row = Record<string, AttributeValue>;
type Origin = { zoom: string; number: string; ring: number };
type Bridge = { parent: string; started: number };
export type PostcardMatch = Origin & Bridge;
const parentId = /^CA[0-9a-f]{32}$/i;
const expires = () => ({ N: String(Math.floor(Date.now() / 1000) + 86400) });

// The two providers use separate call IDs. Require a unique match in both directions
// between a public Zoom ring and a signed Twilio arrival on the dedicated postcard route.
export function matchPostcard(rows: Row[], target: { parent?: string; zoom?: string }): PostcardMatch | undefined {
  const rings: Origin[] = [];
  const bridges: Bridge[] = [];
  for (const row of rows) {
    if (row.zoom?.S && isPostcardNumber(row.public_did?.S)) {
      rings.push({ zoom: row.zoom.S, number: row.public_did.S!, ring: Number(row.public_ring?.N) });
    } else if (row.entry_route?.S === 'queue111' && row.early_item?.BOOL && parentId.test(row.sk?.S || '')) {
      bridges.push({ parent: row.sk.S!, started: Number(row.started?.N) });
    }
  }
  const overlaps = (bridge: Bridge, ring: Origin) => bridge.started >= ring.ring - 1000 && bridge.started <= ring.ring + 8000;
  const pairs = bridges.flatMap(b => rings.filter(r => overlaps(b, r)).map(r => ({ ...b, ...r })));
  const candidates = pairs.filter(p => target.parent ? p.parent === target.parent : p.zoom === target.zoom);
  if (candidates.length !== 1) return;
  const match = candidates[0];
  if (pairs.some(p => p !== match && (p.parent === match.parent || p.zoom === match.zoom))) return;
  return match;
}

export async function identifyPostcard(phone: string, stamp: number, target: { parent?: string; zoom?: string }) {
  const pk = callerKey(phone), table = process.env.BRIDGE_NOTICE_TABLE;
  if (!pk || !table || !Number.isFinite(stamp) || Math.abs(Date.now() - stamp) > 120_000) return;
  const result = await db.send(new QueryCommand({ TableName: table, ConsistentRead: true, KeyConditionExpression: 'pk = :k',
    FilterExpression: '(started BETWEEN :lo AND :hi) OR (public_ring BETWEEN :lo AND :hi)',
    ExpressionAttributeValues: { ':k': { S: pk }, ':lo': { N: String(stamp - 20000) }, ':hi': { N: String(stamp + 20000) } } }));
  if (result.LastEvaluatedKey) return;
  const match = matchPostcard(result.Items || [], target);
  if (!match) return;
  try {
    await db.send(new PutItemCommand({ TableName: table, Item: { pk: { S: 'queue111/public/' + match.parent }, sk: { S: 'postcard' },
      caller: { S: phone }, public_did: { S: match.number }, zoom: { S: match.zoom }, expires: expires() },
      ConditionExpression: 'attribute_not_exists(pk) OR (zoom = :z AND public_did = :n AND caller = :c)',
      ExpressionAttributeValues: { ':z': { S: match.zoom }, ':n': { S: match.number }, ':c': { S: phone } } }));
  } catch (error) { if ((error as Error).name === 'ConditionalCheckFailedException') return; throw error; }
  return match;
}

export async function observePostcardRing(event: NormalizedEvent) {
  const phone = event.caller_phone_e164, number = event.callee_phone_e164;
  const ring = event.ringing_start_time_ms || event.event_ts_ms, table = process.env.BRIDGE_NOTICE_TABLE;
  if (!table || !phone || !number || event.event_type !== 'phone.callee_ringing' ||
      event.caller_extension_type !== 'pstn' || event.callee_extension_type !== 'pstn' || !isPostcardNumber(number) ||
      !/^\d+$/.test(event.call_id) || !Number.isFinite(ring) || Math.abs(Date.now() - ring) > 120_000) return;
  const pk = callerKey(phone);
  if (!pk) return;
  await db.send(new PutItemCommand({ TableName: table, Item: { pk: { S: pk }, sk: { S: 'postcard/' + event.call_id + '/' + number },
    public_ring: { N: String(ring) }, public_did: { S: number }, zoom: { S: event.call_id }, expires: expires() } }));
  return identifyPostcard(phone, ring, { zoom: event.call_id });
}
