import type { APIGatewayProxyEventV2, Context, SQSEvent } from 'aws-lambda';
import { awsJson } from './aws-json';
import { postMonday, prepareMondayConnection } from './monday-transport';
import { callKey, checkProfile, createReceiver, createValidationReceiver, createWorker, Evidence, Profile } from './core';

// The candidate imports are lazy-bootstrap and receive only guarded private adapters.
type Settings = { profile: Profile; slackToken: string; slackChannel: string; mondayToken: string;
  mondayTokenExpiresAt: number; mondayBoard: string; phoneColumn: string; sourceColumn: string; didColumn: string;
  privateTargetsVerified: boolean };
let settings: Promise<Settings> | undefined;
function guard(context: Context) {
  if (context.invokedFunctionArn.split(':')[4] !== '488762301321' || process.env.AWS_REGION !== 'us-west-2' ||
      !process.env.PILOT_TABLE?.startsWith('rb-native-pilot-') ||
      !process.env.PILOT_QUEUE_URL?.startsWith('https://sqs.us-west-2.amazonaws.com/488762301321/rb-native-pilot-') ||
      !process.env.PILOT_SETTINGS_PATH?.startsWith('/rb-native-pilot/')) throw Error('Isolated runtime guard failed');
}
function getSettings() {
  return settings ??= (async () => {
    const result = await awsJson<{ Parameter: { Value: string } }>('getParameter', {
      Name: process.env.PILOT_SETTINGS_PATH!, WithDecryption: true });
    const s: Settings = JSON.parse(result.Parameter.Value);
    checkProfile(s.profile);
    // Explicit setup attestation is required; IDs/secrets must be test destinations only.
    if (!s.privateTargetsVerified || !s.slackToken || !s.mondayToken || !/^[CG][A-Z0-9]+$/.test(s.slackChannel) ||
        !/^\d+$/.test(s.mondayBoard) || !s.phoneColumn || !s.sourceColumn || !s.didColumn) throw Error('Unverified private targets');
    return s;
  })();
}
export async function ingress(event: APIGatewayProxyEventV2, context: Context) {
  const receivedAt = Date.now();
  guard(context);
  if (process.env.PILOT_VALIDATION_ONLY === 'true') {
    const parameter = await awsJson<{ Parameter: { Value: string } }>('getParameter', {
      Name: '/rb-native-pilot/isolated/zoom-secret', WithDecryption: true });
    if (!parameter.Parameter?.Value) throw Error('Missing dedicated test secret');
    return createValidationReceiver(parameter.Parameter.Value, Date.now)(event);
  }
  if (process.env.PILOT_ENABLED !== 'true') return { statusCode: 503, body: 'Pilot disabled' };
  const pendingSettings = getSettings();
  if (process.env.PILOT_PRECONNECT_MONDAY === 'true') prepareMondayConnection();
  const s = await pendingSettings;
  const settingsReadyAt = Date.now();
  return createReceiver({ profile: s.profile, now: () => receivedAt,
    observe: e => console.info(JSON.stringify(e)), enqueue: async e => {
    if (process.env.PILOT_DIRECT_DELIVERY === 'true') {
      await dispatch({ ...e, apiGatewayAt: event.requestContext?.timeEpoch, settingsReadyAt, deliveryMode: 'direct' }, s);
      return;
    }
    await awsJson('sendMessage', { QueueUrl: process.env.PILOT_QUEUE_URL,
      MessageBody: JSON.stringify({ ...e, apiGatewayAt: event.requestContext?.timeEpoch }), MessageGroupId: callKey(e.callId),
      MessageDeduplicationId: callKey(e.callId) });
  } })(event);
}
async function post(url: string, token: string, body: unknown) {
  const response = await fetch(url, { method: 'POST', headers: { Authorization: token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(4000) });
  if (!response.ok) throw Error('Pilot destination rejected request');
  const result = await response.json() as any;
  if (result.ok === false || result.errors) throw Error('Pilot destination returned error');
  return result;
}
export async function worker(event: SQSEvent, context: Context) {
  const workerStartedAt = Date.now();
  guard(context);
  const probe = (event as SQSEvent & { privateProbe?: string }).privateProbe;
  if (process.env.PILOT_CANDIDATE_MODE === 'true' && process.env.PILOT_ENABLED === 'false' &&
      event.Records?.length === 0 && probe) return (await import('./candidate')).checkPrivateCandidateTransport(await getSettings(), probe);
  if (process.env.PILOT_ENABLED !== 'true') throw Error('Pilot disabled');
  const candidateModule = process.env.PILOT_CANDIDATE_MODE === 'true' ? import('./candidate') : undefined;
  const s = await getSettings();
  const settingsReadyAt = Date.now();
  const candidate = candidateModule ? (await candidateModule).createPrivateCandidate(s, post) : undefined;
  for (const record of event.Records) {
    const e: Evidence = JSON.parse(record.body);
    e.workerStartedAt = workerStartedAt;
    e.settingsReadyAt = settingsReadyAt;
    const sentAt = Number(record.attributes?.SentTimestamp);
    if (Number.isFinite(sentAt)) e.sqsSentAt = sentAt;
    // Worker fails closed even for an improperly injected SQS message.
    if (!s.profile.enabled || e.did !== s.profile.did || e.queue !== s.profile.queue ||
        !s.profile.callers.includes(e.caller) || [...s.profile.companyNumbers, e.did].includes(e.caller)) continue;
    e.deliveryMode = 'queued';
    if (candidate) await candidate(e);
    else await dispatch(e, s);
  }
}

async function dispatch(e: Evidence, s: Settings) {
  // Check on every invocation, including warm workers, before claiming a call.
  // Refresh the dedicated OAuth credential before a coordinated test; never delay
  // alerts for an OAuth exchange or risk partially delivering with an expired token.
  if (!Number.isFinite(s.mondayTokenExpiresAt) || s.mondayTokenExpiresAt <= Date.now() + 60_000) {
    throw Error('Dedicated Monday token needs refresh before pilot calls');
  }
  const table = process.env.PILOT_TABLE!;
  const write = async (pk: string, sk: string, value: unknown, conditional = false) => {
    try {
      await awsJson('putItem', { TableName: table, Item: {
        pk: { S: pk }, sk: { S: sk }, evidence: { S: JSON.stringify(value) },
        expires: { N: String(Math.floor(Date.now() / 1000) + 30 * 86400) } },
      ...(conditional ? { ConditionExpression: 'attribute_not_exists(pk)' } : {}) });
      return true;
    } catch (error) {
      if (conditional && (error as Error).name === 'ConditionalCheckFailedException') return false;
      throw error;
    }
  };
  const run = createWorker({ now: Date.now,
    claim: e => write(callKey(e.callId), 'claim', e, true),
    record: async (id, value) => { await write(callKey(id), String(value.destination), value); },
    slack: async e => {
      const firstPayload = JSON.stringify({ channel: s.slackChannel,
        text: `[ISOLATED TEST] Incoming call from ${e.caller}\nSource: Native caller-ID pilot\nNumber called: ${e.did}\nZoom call: ${e.callId}`,
        unfurl_links: false });
      const r = await post('https://slack.com/api/chat.postMessage', `Bearer ${s.slackToken}`, JSON.parse(firstPayload));
      if (!r.ts) throw Error('Missing Slack receipt');
      return { id: r.ts, firstPayload };
    },
    monday: async e => {
      const firstPayload = JSON.stringify({ query: 'mutation ($b: ID!, $n: String!, $c: JSON!) { create_item(board_id:$b,item_name:$n,column_values:$c) { id created_at } }',
        variables: { b: s.mondayBoard, n: `[ISOLATED TEST] ${e.caller}`, c: JSON.stringify({
          [s.phoneColumn]: { phone: e.caller, countryShortName: 'US' },
          [s.sourceColumn]: 'Native caller-ID pilot', [s.didColumn]: e.did }) } });
      const response = process.env.PILOT_PRECONNECT_MONDAY === 'true'
        ? await postMonday(s.mondayToken, JSON.parse(firstPayload))
        : { result: await post('https://api.monday.com/v2', `Bearer ${s.mondayToken}`, JSON.parse(firstPayload)), network: undefined };
      const r = response.result;
      if (!r.data?.create_item?.id) throw Error('Missing Monday receipt');
      return { id: r.data.create_item.id, firstPayload, network: response.network, providerCreatedAt: r.data.create_item.created_at };
    } });
  await run(e);
}
