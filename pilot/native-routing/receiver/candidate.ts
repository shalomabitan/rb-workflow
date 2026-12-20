import { DynamoDBClient, PutItemCommand, QueryCommand } from '@aws-sdk/client-dynamodb';
import { createProcessorHandler, type ProcessorDependencies } from '../../../src/processor';
import { normalizePayload } from '../../../src/ingress';
import { trackedQueues, type TrackedRoute } from '../../../src/tracked-queues';
import { nativeDeliveryStore } from '../../../src/native-delivery';
import type { Evidence, Profile } from './core';

export interface CandidateSettings {
  profile: Profile; slackToken: string; slackChannel: string; mondayToken: string;
  mondayTokenExpiresAt: number; mondayBoard: string; phoneColumn: string; sourceColumn: string; didColumn: string;
  privateTargetsVerified: boolean;
}
const db = new DynamoDBClient({ maxAttempts: 1 });
const table = () => process.env.PILOT_TABLE!;
// A real persistent test adapter, not a connection to the production Supabase service.
function privateDatabase(s: CandidateSettings, route: TrackedRoute) {
  const read = async (id: string) => {
    const r = await db.send(new QueryCommand({ TableName: table(), ConsistentRead: true,
      KeyConditionExpression: 'pk = :p AND sk = :s', ExpressionAttributeValues: {
        ':p': { S: 'candidate-call/' + id }, ':s': { S: 'call' } } }));
    if (r.LastEvaluatedKey) throw Error('Incomplete private call read');
    return r.Items?.[0]?.data?.S ? JSON.parse(r.Items[0].data.S) : undefined;
  };
  const write = async (id: string, data: Record<string, unknown>, insert: boolean) => {
    await db.send(new PutItemCommand({ TableName: table(), Item: { pk: { S: 'candidate-call/' + id }, sk: { S: 'call' },
      data: { S: JSON.stringify(data) }, expires: { N: String(Math.floor(Date.now() / 1000) + 30 * 86400) } },
      ConditionExpression: insert ? 'attribute_not_exists(pk)' : 'attribute_exists(pk)' }));
  };
  return { from: (name: string) => {
    if (!['rb_calls', 'rb_call_queues', 'rb_special_numbers'].includes(name)) throw Error('Private table not allowed');
    return {
      select: () => ({ eq: (_column: string, id: string) => ({ single: async () => {
        const data = name === 'rb_calls' ? await read(id) : name === 'rb_call_queues' && id === s.profile.queue
          ? { name: trackedQueues[route].name, route_kind: 'MAIN', enabled: true } : undefined;
        return { data: data || null, error: data ? null : { code: 'PGRST116' } };
      } }) }),
      insert: async (data: Record<string, unknown>) => {
        if (name !== 'rb_calls') throw Error('Private metadata is read only');
        await write(String(data.call_id), data, true); return { error: null };
      },
      update: (data: Record<string, unknown>) => ({ eq: async (_column: string, id: string) => {
        if (name !== 'rb_calls') throw Error('Private metadata is read only');
        const existing = await read(id); if (!existing) throw Error('Missing private call');
        await write(id, { ...existing, ...data }, false); return { error: null };
      } }),
    };
  } } as unknown as ProcessorDependencies['supabase'];
}
export function assertCandidateIsolation(s: CandidateSettings) {
  if (process.env.AWS_REGION !== 'us-west-2' || process.env.PILOT_TABLE !== 'rb-native-pilot-isolated' ||
      process.env.BRIDGE_NOTICE_TABLE !== process.env.PILOT_TABLE ||
      s.profile.did !== '+12092080807' || s.profile.queue !== '100008' ||
      s.slackChannel !== 'C0CTXAW51FF' || s.mondayBoard !== '18444857901' || !s.privateTargetsVerified ||
      process.env.SUPABASE_URL || process.env.SUPABASE_SERVICE_KEY || process.env.MONDAY_API_TOKEN || process.env.SLACK_BOT_TOKEN ||
      process.env.ACTION_CALL_BASE_URL || process.env.ACTION_CALL_SIGNING_KEY || process.env.ZOOM_WEBHOOK_SECRET ||
      process.env.LIFX_TOKEN || process.env.TWILIO_ACCOUNT_SID || process.env.TWILIO_AUTH_TOKEN) throw Error('Private candidate isolation failed');
}
export function createPrivateCandidate(s: CandidateSettings, post: (url: string, token: string, body: unknown) => Promise<any>) {
  assertCandidateIsolation(s);
  const route = process.env.PILOT_CANDIDATE_ROUTE || 'radius';
  if (!Object.hasOwn(trackedQueues, route)) throw Error('Invalid private route binding');
  const selected = route as TrackedRoute;
  // Test bindings preserve the REAL pilot DID/queue; no fabricated public payloads.
  const catalog = { ...trackedQueues, [selected]: { ...trackedQueues[selected], extension: s.profile.queue, publicNumbers: [s.profile.did] } };
  process.env.NATIVE_CUSTOMER_QUEUE_EXTENSIONS = s.profile.queue;
  process.env.NATIVE_COMPANY_NUMBERS = [...s.profile.companyNumbers, s.profile.did].join(',');
  const evidence = async (id: string, destination: string, value: unknown) => {
    await db.send(new PutItemCommand({ TableName: table(), Item: { pk: { S: 'candidate-evidence/' + id }, sk: { S: destination },
      data: { S: JSON.stringify(value) }, expires: { N: String(Math.floor(Date.now() / 1000) + 30 * 86400) } },
      ConditionExpression: 'attribute_not_exists(pk)' }));
  };
  return async (e: Evidence) => {
    assertCandidateIsolation(s);
    if (!s.profile.enabled || !Number.isFinite(s.mondayTokenExpiresAt) || s.mondayTokenExpiresAt <= Date.now() + 60_000) throw Error('Private candidate not ready');
    const raw = JSON.parse(e.rawBody), normalized = normalizePayload(raw);
    if (raw.payload?.account_id !== s.profile.accountId || normalized.event_type !== 'phone.callee_ringing' ||
        normalized.call_id !== e.callId || normalized.caller_phone_e164 !== e.caller || normalized.callee_phone_e164 !== s.profile.did ||
        !((normalized.forwarded_by_extension_number === s.profile.queue && normalized.forwarded_by_extension_type === 'callQueue') ||
          (normalized.callee_extension_type === 'callQueue' && normalized.callee_extension_number === s.profile.queue)) ||
        normalized.caller_extension_type !== 'pstn' || !s.profile.callers.includes(e.caller) ||
        [...s.profile.companyNumbers, s.profile.did].includes(e.caller)) throw Error('Private candidate evidence rejected');
    const current = e;
    try { await evidence(e.callId, 'arrival', e); }
    catch (error) { if ((error as Error).name !== 'ConditionalCheckFailedException') throw error; }
  const handler = createProcessorHandler({ nativeQueues: catalog, nativeDelivery: nativeDeliveryStore,
    config: { supabaseUrl: '', supabaseServiceKey: '', zoomWebhookSecret: '', mondayApiToken: '', slackBotToken: '',
      slackChannelId: s.slackChannel, idempotencyTtlSeconds: 86400, lifxToken: '', lifxBulbLabel: '' },
    supabase: privateDatabase(s, selected), now: Date.now, lifxOff: async () => {},
    mondayCreate: async input => {
      const firstPayload = { query: 'mutation ($b: ID!, $n: String!, $c: JSON!) { create_item(board_id:$b,item_name:$n,column_values:$c) { id created_at } }',
        variables: { b: s.mondayBoard, n: '[ISOLATED CANDIDATE] ' + input.callerPhone,
          c: JSON.stringify({ [s.phoneColumn]: { phone: input.callerPhone, countryShortName: 'US' },
            [s.sourceColumn]: input.source, [s.didColumn]: input.numberCalled }) } };
      const dispatchedAt = Date.now(); const result = await post('https://api.monday.com/v2', 'Bearer ' + s.mondayToken, firstPayload);
      const item = result.data?.create_item; if (!item?.id) throw Error('Missing private Monday receipt');
      await evidence(current.callId, 'monday', { firstPayload, id: item.id, providerCreatedAt: item.created_at,
        dispatchedAt, confirmedAt: Date.now(), ingressReceivedAt: current.receivedAt, workerStartedAt: current.workerStartedAt });
      return String(item.id);
    },
    slackPost: async (channel, text, thread) => {
      if (channel !== s.slackChannel || thread) throw Error('Private initial-call adapter only');
      const firstPayload = { channel, text: '[ISOLATED CANDIDATE] ' + text, unfurl_links: false };
      const dispatchedAt = Date.now(); const result = await post('https://slack.com/api/chat.postMessage', 'Bearer ' + s.slackToken, firstPayload);
      if (!result.ok || !result.ts) throw Error('Missing private Slack receipt');
      await evidence(current.callId, 'slack', { firstPayload, id: result.ts, dispatchedAt, confirmedAt: Date.now(),
        ingressReceivedAt: current.receivedAt, workerStartedAt: current.workerStartedAt });
      return result;
    },
    mondayUpdateStatus: async () => { throw Error('Private status integration not provisioned'); },
  });
    const result = await handler({ Records: [{ messageId: e.callId, body: JSON.stringify(normalized), attributes: {
      SentTimestamp: String(e.sqsSentAt || e.receivedAt), ApproximateReceiveCount: '1' } }] } as any);
    if (result.batchItemFailures.length) throw Error('Private candidate processing failed; reconcile receipts');
  };
}

// IAM-only worker invocation with no SQS records, while ALL pilot processing is paused.
// This exercises the real ownership store without reaching a provider adapter.
export async function checkPrivateCandidateTransport(s: CandidateSettings, nonce: string) {
  assertCandidateIsolation(s);
  if (s.profile.enabled || process.env.PILOT_ENABLED !== 'false' || !/^[0-9a-f-]{36}$/.test(nonce)) throw Error('Private probe requires a paused pilot');
  const owner = { callId: 'setup-native-' + nonce, route: s.profile.queue, caller: s.profile.callers[0], did: s.profile.did };
  if (!await nativeDeliveryStore.claim(owner)) throw Error('Probe nonce already used');
  await nativeDeliveryStore.record(owner.callId, 'monday', { state: 'sent', id: 'SETUP_ONLY_NOT_A_CUSTOMER' });
  await nativeDeliveryStore.record(owner.callId, 'slack', { state: 'sent', id: 'SETUP_ONLY_NOT_A_CUSTOMER' });
  const stored = await nativeDeliveryStore.read(owner.callId);
  if (stored?.monday?.state !== 'sent' || stored.slack?.state !== 'sent' || await nativeDeliveryStore.claim(owner)) throw Error('Private transport probe failed');
  return { setupOnly: true, nativeStoreVerified: true, conditionalConflictVerified: true, providersCalled: false, pk: 'native-delivery/' + owner.callId };
}
