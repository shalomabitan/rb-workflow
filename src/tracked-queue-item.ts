import { DynamoDBClient, GetItemCommand, PutItemCommand, QueryCommand } from '@aws-sdk/client-dynamodb';
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { actionCallState, createMondayItem, labelRingingPostcard } from './monday';
import { identifyPostcard } from './live-postcards';
import { isPostcardNumber } from './postcards';
import { itemRoutes, ItemRoute, isMainItemRoute, MainItemRoute } from './tracked-queues';
import { incomingMessage } from './incoming-alerts';
import { updateSlackMessage } from './slack';
import { nativeCustomerRoutes } from './native-customer';

export interface TrackedItemJob {
  kind: typeof itemRoutes[ItemRoute]['job']; parent: string; channel: string; ts: string; caller: string; name?: string; started: number;
  prepare?: boolean; postedItem?: string; postedPostcard?: string; awaitingPostcard?: boolean;
}
export interface TrackedItemReceipt { item: string; channel: string; ts: string; caller: string }
const db = new DynamoDBClient({});
const sqs = new SQSClient({});
const jobRoutes = {
  'open-yard-sign-item': 'yardSign',
  'open-truck-item': 'truck',
  'open-radius-item': 'radius',
  'open-queue111-item': 'queue111',
  'open-receptionist-item': 'receptionist',
} as const satisfies Record<TrackedItemJob['kind'], ItemRoute>;

export function isTrackedItemJob(event: { kind?: unknown }): event is TrackedItemJob {
  return typeof event.kind === 'string' && Object.hasOwn(jobRoutes, event.kind);
}
const routeFor = (job: TrackedItemJob) => jobRoutes[job.kind];
const parentKey = (id: string, route: ItemRoute) => itemRoutes[route].key + '/public/' + id;

export async function enqueueTrackedItem(job: TrackedItemJob) {
  await sqs.send(new SendMessageCommand({ QueueUrl: process.env.EVENTS_QUEUE_URL!,
    MessageGroupId: job.parent, MessageDeduplicationId: (job.prepare ? 'prepare-' : 'open-') + itemRoutes[routeFor(job)].key + '-' + job.parent,
    MessageBody: JSON.stringify(job) }));
}

// Give the first Slack post a real board link without letting a slow board delay the early warning.
export async function preparedBeforeAlert(parent: string, route: MainItemRoute, caller: string, channel: string) {
  const deadline = Date.now() + 2500;
  let item: string | undefined, postcard: string | undefined;
  const read = (sk: string, remaining: number) => db.send(new GetItemCommand({ TableName: process.env.BRIDGE_NOTICE_TABLE, ConsistentRead: true,
    Key: { pk: { S: parentKey(parent, route) }, sk: { S: sk } } }), { abortSignal: AbortSignal.timeout(remaining) }).then(r => r.Item);
  do {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const [prepared, origin] = await Promise.allSettled([item ? undefined : read('prepared', remaining),
      route === 'queue111' && !postcard ? read('postcard', remaining) : undefined]);
    const row = prepared.status === 'fulfilled' && prepared.value;
    if (row && row.caller.S === caller && row.channel.S === channel && /^\d+$/.test(row.item.S || '')) item = row.item.S;
    const proof = origin.status === 'fulfilled' && origin.value;
    if (proof && proof.caller.S === caller && isPostcardNumber(proof.public_did.S)) postcard = proof.public_did.S;
    if (item && (route !== 'queue111' || postcard)) break;
    await new Promise(resolve => setTimeout(resolve, Math.min(200, Math.max(0, deadline - Date.now()))));
  } while (Date.now() < deadline);
  return { item, postcard };
}

async function ledger(parent: string, route: ItemRoute) {
  const result = await db.send(new QueryCommand({ TableName: process.env.BRIDGE_NOTICE_TABLE,
    ConsistentRead: true, KeyConditionExpression: 'pk = :key', ExpressionAttributeValues: { ':key': { S: parentKey(parent, route) } } }));
  return result.Items ?? [];
}

export async function trackedItemReceipt(parent: string, route: ItemRoute, requireLink = true): Promise<TrackedItemReceipt | undefined> {
  const rows = await ledger(parent, route);
  if (requireLink && isMainItemRoute(route) && !rows.some(r => r.sk.S === 'linked')) return;
  const row = rows.find(r => r.sk.S === 'item');
  if (row) return { item: row.item.S!, channel: row.channel.S!, ts: row.ts.S!, caller: row.caller.S! };
}

async function put(job: TrackedItemJob, kind: string, item?: string, creationNumber?: string) {
  try {
    await db.send(new PutItemCommand({ TableName: process.env.BRIDGE_NOTICE_TABLE, ConditionExpression: 'attribute_not_exists(pk)',
      Item: { pk: { S: parentKey(job.parent, routeFor(job)) }, sk: { S: kind }, channel: { S: job.channel }, ts: { S: job.ts },
        caller: { S: job.caller }, started: { N: String(Date.now()) }, expires: { N: String(Math.floor(Date.now()/1000) + 7*86400) },
        ...(job.name ? { caller_name: { S: job.name } } : {}), ...(job.postedPostcard ? { posted_postcard: { S: job.postedPostcard } } : {}),
        ...(creationNumber ? { creation_postcard: { S: creationNumber } } : {}),
        ...(item ? { item: { S: item } } : {}) } }));
    return true;
  } catch (error) {
    if ((error as Error).name === 'ConditionalCheckFailedException') return false;
    throw error;
  }
}

// Either provider can arrive first. The worker checks again after linking, and a late Zoom
// ring checks the same receipt. Both paths edit the original Slack parent and board item.
export async function applyEarlyPostcard(parent: string) {
  const rows = await ledger(parent, 'queue111');
  const proof = rows.find(r => r.sk.S === 'postcard'), link = rows.find(r => r.sk.S === 'linked');
  if (!proof || !link || !isPostcardNumber(proof.public_did.S) || rows.some(r => r.sk.S === 'postcard-linked') ||
      link.caller.S !== proof.caller.S || link.channel.S !== process.env.SLACK_CHANNEL_ID) return;
  const item = link.item.S!, ts = link.ts.S!, caller = link.caller.S!, channel = link.channel.S!;
  if (!await labelRingingPostcard(process.env.MONDAY_API_TOKEN!, item)) return;
  if (link.posted_postcard?.S !== proof.public_did.S) {
    const message = incomingMessage({ route: 'queue111', callerNumber: caller, callerName: link.caller_name?.S,
      verifiedNumberCalled: proof.public_did.S, mondayItemId: item, earlyItem: true });
    const edited = await updateSlackMessage(process.env.SLACK_BOT_TOKEN!, channel, ts, message);
    if (!edited.ok || edited.ts !== ts) throw Error('Could not confirm the early postcard label');
  }
  await put({ kind: 'open-queue111-item', parent, ts, caller, channel, started: Number(link.started.N) }, 'postcard-linked', item);
}

export async function openTrackedItem(job: TrackedItemJob) {
  const route = routeFor(job);
  const queue = itemRoutes[route];
  const main = isMainItemRoute(route);
  if (!process.env[queue.landingEnv] || job.channel !== process.env.SLACK_CHANNEL_ID ||
      !/^CA[0-9a-f]{32}$/i.test(job.parent) || (job.prepare ? !main || job.ts !== '' : !/^\d+\.\d+$/.test(job.ts)) ||
      !job.caller || !Number.isFinite(job.started)) throw Error('Invalid tracked queue board request');
  if (route === 'queue111' && job.prepare) await identifyPostcard(job.caller, job.started, { parent: job.parent });
  let receipt = await trackedItemReceipt(job.parent, route, false);
  if (!receipt && nativeCustomerRoutes().some(native => native === route)) return;
  if (!receipt) {
    const age = Date.now() - job.started;
    if (age < -300_000 || age > 86_400_000) throw Error('Review stale tracked queue item request');
    const state = main ? await ledger(job.parent, route) : [];
    const prior = state.find(row => row.sk.S === 'prepared');
    let item: string;
    if (prior) {
      if (prior.channel.S !== job.channel || prior.caller.S !== job.caller || !/^\d+$/.test(prior.item.S || '')) throw Error('Prepared item mismatch');
      item = prior.item.S!;
    } else {
      const proof = route === 'queue111' && state.find(row => row.sk.S === 'postcard' && row.caller.S === job.caller);
      let creationNumber = proof && isPostcardNumber(proof.public_did.S) ? proof.public_did.S : undefined;
      if (!await put(job, 'claim', undefined, creationNumber)) {
        const claim = (await ledger(job.parent, route)).find(row => row.sk.S === 'claim');
        if (!claim || (!main && claim.ts.S !== job.ts) || claim.channel.S !== job.channel || claim.caller.S !== job.caller ||
          Date.now() - Number(claim.started.N) > 20 * 60_000) throw Error('Review uncertain ' + queue.name + ' item creation');
        // Monday requires the identical create payload when retrying the same key.
        creationNumber = claim.creation_postcard?.S;
      }
      item = await createMondayItem(process.env.MONDAY_API_TOKEN!, { callerPhone: job.caller, callerName: job.name,
        zoomCallId: '', source: creationNumber ? '111' : queue.name, callStatus: 'RINGING', callQueue: creationNumber ? 'POSTCARD' : 'MAIN',
        incomingDateIso: new Date(job.started).toISOString() }, job.parent);
      if (main) await put(job, 'prepared', item);
    }
    if (job.prepare) return;
    await put(job, 'item', item);
    receipt = await trackedItemReceipt(job.parent, route, false);
    if (receipt?.item !== item) throw Error('Conflicting tracked queue board receipt');
  }
  if (job.prepare) return;
  if (receipt.channel !== job.channel || receipt.ts !== job.ts || receipt.caller !== job.caller) throw Error('tracked queue receipt mismatch');
  const rows = main ? await ledger(job.parent, route) : [];
  if (job.postedItem !== receipt.item && !rows.some(row => row.sk.S === 'linked')) {
    const text = incomingMessage({ route, callerName: job.name, callerNumber: job.caller, mondayItemId: receipt.item, earlyItem: main,
      verifiedNumberCalled: route === 'queue111' ? job.postedPostcard : undefined, awaitingPostcard: job.awaitingPostcard });
    const edit = await updateSlackMessage(process.env.SLACK_BOT_TOKEN!, job.channel, job.ts, text);
    if (!edit.ok || edit.ts !== job.ts) throw Error('Could not link the original tracked queue alert');
  }
  if (main && !rows.some(row => row.sk.S === 'linked')) await put(job, 'linked', receipt.item);
  if (route === 'queue111') await applyEarlyPostcard(job.parent);
  if (main && !rows.some(row => row.sk.S === 'form-ready')) {
    // Verify after delivering Slack. Retrying this read must never create a form or change an agent's entry.
    let state = await actionCallState(process.env.MONDAY_API_TOKEN!, receipt.item);
    if (state === 'pending') {
      await new Promise(resolve => setTimeout(resolve, 1800));
      state = await actionCallState(process.env.MONDAY_API_TOKEN!, receipt.item);
    }
    if (state === 'archived') return;
    if (state === 'pending') throw Error('Waiting for SuperForm Action Call on item ' + receipt.item);
    await put(job, 'form-ready', receipt.item);
    console.log(JSON.stringify({ metric: 'early_action_call_ready', route, item: receipt.item, elapsed_ms: Date.now() - job.started }));
  }
}
