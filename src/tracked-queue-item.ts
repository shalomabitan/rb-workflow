import { DynamoDBClient, PutItemCommand, QueryCommand } from '@aws-sdk/client-dynamodb';
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { createMondayItem } from './monday';
import { trackedQueues, TrackedRoute } from './tracked-queues';
import { incomingMessage } from './incoming-alerts';
import { updateSlackMessage } from './slack';

export interface TrackedItemJob {
  kind: typeof trackedQueues[TrackedRoute]['job']; parent: string; channel: string; ts: string; caller: string; name?: string; started: number;
}
export interface TrackedItemReceipt { item: string; channel: string; ts: string; caller: string }
const db = new DynamoDBClient({});
const sqs = new SQSClient({});
const jobRoutes = {
  'open-yard-sign-item': 'yardSign',
  'open-truck-item': 'truck',
  'open-radius-item': 'radius',
} as const satisfies Record<TrackedItemJob['kind'], TrackedRoute>;

export function isTrackedItemJob(event: { kind?: unknown }): event is TrackedItemJob {
  return typeof event.kind === 'string' && Object.hasOwn(jobRoutes, event.kind);
}
const routeFor = (job: TrackedItemJob) => jobRoutes[job.kind];
const parentKey = (id: string, route: TrackedRoute) => trackedQueues[route].key + '/public/' + id;

export async function enqueueTrackedItem(job: TrackedItemJob) {
  await sqs.send(new SendMessageCommand({ QueueUrl: process.env.EVENTS_QUEUE_URL!,
    MessageGroupId: job.parent, MessageDeduplicationId: 'open-' + trackedQueues[routeFor(job)].key + '-' + job.parent, MessageBody: JSON.stringify(job) }));
}

async function ledger(parent: string, route: TrackedRoute) {
  const result = await db.send(new QueryCommand({ TableName: process.env.BRIDGE_NOTICE_TABLE,
    ConsistentRead: true, KeyConditionExpression: 'pk = :key', ExpressionAttributeValues: { ':key': { S: parentKey(parent, route) } } }));
  return result.Items ?? [];
}

export async function trackedItemReceipt(parent: string, route: TrackedRoute): Promise<TrackedItemReceipt | undefined> {
  const row = (await ledger(parent, route)).find(r => r.sk.S === 'item');
  if (row) return { item: row.item.S!, channel: row.channel.S!, ts: row.ts.S!, caller: row.caller.S! };
}

async function put(job: TrackedItemJob, kind: string, item?: string) {
  try {
    await db.send(new PutItemCommand({ TableName: process.env.BRIDGE_NOTICE_TABLE, ConditionExpression: 'attribute_not_exists(pk)',
      Item: { pk: { S: parentKey(job.parent, routeFor(job)) }, sk: { S: kind }, channel: { S: job.channel }, ts: { S: job.ts },
        caller: { S: job.caller }, started: { N: String(Date.now()) }, expires: { N: String(Math.floor(Date.now()/1000) + 7*86400) },
        ...(item ? { item: { S: item } } : {}) } }));
    return true;
  } catch (error) {
    if ((error as Error).name === 'ConditionalCheckFailedException') return false;
    throw error;
  }
}

export async function openTrackedItem(job: TrackedItemJob) {
  const route = routeFor(job);
  const queue = trackedQueues[route];
  if (!process.env[queue.landingEnv] || job.channel !== process.env.SLACK_CHANNEL_ID ||
      !/^CA[0-9a-f]{32}$/i.test(job.parent) || !/^\d+\.\d+$/.test(job.ts) ||
      !job.caller || !Number.isFinite(job.started)) throw Error('Invalid tracked queue board request');
  let receipt = await trackedItemReceipt(job.parent, route);
  if (!receipt) {
    const age = Date.now() - job.started;
    if (age < -300_000 || age > 86_400_000) throw Error('Review stale tracked queue item request');
    if (!await put(job, 'claim')) {
      const claim = (await ledger(job.parent, route)).find(row => row.sk.S === 'claim');
      if (claim?.ts.S !== job.ts || claim.channel.S !== job.channel || claim.caller.S !== job.caller ||
          Date.now() - Number(claim.started.N) > 20 * 60_000) throw Error('Review uncertain ' + queue.name + ' item creation');
    }
    // A retry within Monday’s idempotency window repeats the same original request.
    const item = await createMondayItem(process.env.MONDAY_API_TOKEN!, { callerPhone: job.caller, callerName: job.name,
      zoomCallId: '', source: queue.name, callStatus: 'RINGING', callQueue: 'MAIN',
      incomingDateIso: new Date(job.started).toISOString() }, job.parent);
    await put(job, 'item', item);
    receipt = await trackedItemReceipt(job.parent, route);
    if (receipt?.item !== item) throw Error('Conflicting tracked queue board receipt');
  }
  if (receipt.channel !== job.channel || receipt.ts !== job.ts || receipt.caller !== job.caller) throw Error('tracked queue receipt mismatch');
  const text = incomingMessage({ route, callerName: job.name, callerNumber: job.caller, mondayItemId: receipt.item });
  const edit = await updateSlackMessage(process.env.SLACK_BOT_TOKEN!, job.channel, job.ts, text);
  if (!edit.ok || edit.ts !== job.ts) throw Error('Could not link the original tracked queue alert');
}
