// Usage: npm run link:first-number -- YYYY-MM-DD [--apply]. The date is UTC.
// Reads complete neighboring days so calls across midnight can disqualify a match.
import { firstQueueNode, ZoomElement } from '../src/zoom-alert-update';
import { isTrackedRoute, trackedQueues, itemRoutes } from '../src/tracked-queues';
import { EntryRoute } from '../src/incoming-alerts';
import { verifiedOutcomeRank } from '../src/types';
import type { TrackedQueueOutcome } from '../src/first-number-link';
import { enqueueTrackedItem, trackedItemReceipt } from '../src/tracked-queue-item';
import { QueueIdentity, BridgeLeg, linkFirstNumber, OriginalMessage, PostedAlert, QueueArrival } from '../src/first-number-link';
import { createMondayItem, ensureNumberCalled, finishTrackedQueueItem, isIncomingItemArchived, MondayItemInput, itemForZoomCall } from '../src/monday';
import { updateSlackMessage } from '../src/slack';
import { EntrySettings, publicNumbersFor, validateEntry } from '../src/twilio-entry';
import { getSupabaseClient } from '../src/supabase';
import { CustomerOrigin, OriginPath, verifiedCustomerOrigin } from '../src/customer-origin';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw Error('Missing ' + name);
  return value;
}

async function getJson<T>(url: URL, options: RequestInit = {}): Promise<T> {
  const response = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw Object.assign(Error(url.hostname + ' returned ' + response.status), { status: response.status });
  return response.json() as Promise<T>;
}

interface VoiceCall {
  sid: string; parent_call_sid: string | null; from: string; to: string;
  direction: string; date_created: string; end_time: string | null;
}
const dayMs = 86400000;
const day = (t: number) => new Date(t).toISOString().slice(0, 10);

export async function readBridgeLegs(base: URL, authorization: string, landing: string, dates: string[]) {
  const calls = new Map<string, VoiceCall>();
  for (const date of dates) {
    let url = new URL(base);
    // Twilio filters StartTime by UTC date. Queued calls acquire StartTime independently
    // of DateCreated. Read adjacent days and match on the creation of the outgoing leg.
    url.search = new URLSearchParams({ To: landing, StartTime: date, PageSize: '200' }).toString();
    const seen = new Set<string>();
    for (;;) {
      if (seen.has(url.href)) throw Error('Repeated Twilio cursor');
      seen.add(url.href);
      const page = await getJson<{ calls: VoiceCall[]; next_page_uri: string | null }>(url, { headers: { authorization } });
      for (const call of page.calls) {
        if (call.to === landing) calls.set(call.sid, call);
      }
      if (page.next_page_uri === null) break;
      if (!page.next_page_uri) throw Error('Incomplete Twilio page');
      url = new URL(page.next_page_uri, base);
      if (url.origin !== base.origin || url.pathname !== base.pathname) throw Error('Unexpected Twilio page');
    }
  }
  return Array.from(calls.values(), call => ({
    parentSid: call.parent_call_sid || '', childSid: call.sid, caller: call.from, landing: call.to,
    initiated: Date.parse(call.date_created), completed: !!call.end_time, dialed: call.direction === 'outbound-dial',
  }));
}

export async function readZoomHistory(token: string, from: string, to: string): Promise<QueueArrival[]> {
  const url = new URL('https://api.zoom.us/v2/phone/call_history');
  url.search = new URLSearchParams({ from, to, page_size: '100' }).toString();
  const rows: QueueArrival[] = [];
  const seen = new Set<string>();
  for (;;) {
    const page = await getJson<{ call_history?: QueueArrival[]; call_logs?: QueueArrival[]; next_page_token: string }>(
      url, { headers: { authorization: 'Bearer ' + token } });
    const values = page.call_history ?? page.call_logs;
    if (!Array.isArray(values)) throw Error('Incomplete Zoom call history');
    rows.push(...values);
    if (page.next_page_token === '') return rows;
    if (!page.next_page_token || seen.has(page.next_page_token)) throw Error('Incomplete Zoom pagination');
    seen.add(page.next_page_token);
    url.searchParams.set('next_page_token', page.next_page_token);
  }
}

export async function forwardedTo(token: string, origin: QueueArrival, bridge: string) {
  const id = origin.call_history_uuid || origin.id;
  if (!id) return false;
  const detail = await getJson<{ call_id: string; call_elements?: QueueArrival[]; call_path?: QueueArrival[] }>(
    new URL('https://api.zoom.us/v2/phone/call_history/' + encodeURIComponent(id)),
    { headers: { authorization: 'Bearer ' + token } });
  const elements = detail.call_elements ?? detail.call_path;
  return detail.call_id === origin.call_id && !!elements?.some(row =>
    row.call_id === origin.call_id && row.callee_did_number === bridge);
}

async function message(token: string, channel: string, ts: string): Promise<OriginalMessage | undefined> {
  const url = new URL('https://slack.com/api/conversations.history');
  url.search = new URLSearchParams({ channel, latest: ts, oldest: ts, inclusive: 'true', limit: '1',
    include_all_metadata: 'true' }).toString();
  const result = await getJson<{ ok: boolean; messages?: OriginalMessage[] }>(url, { headers: { authorization: 'Bearer ' + token } });
  if (!result.ok) throw Error('Cannot verify original Slack message');
  return result.messages?.find(m => m.ts === ts);
}

export async function permalinkMatches(token: string, channel: string, ts: string): Promise<boolean> {
  const url = new URL('https://slack.com/api/chat.getPermalink');
  url.search = new URLSearchParams({ channel, message_ts: ts }).toString();
  const result = await getJson<{ ok: boolean; channel?: string; permalink?: string }>(url,
    { headers: { authorization: 'Bearer ' + token } });
  if (!result.ok || result.channel !== channel || !result.permalink) return false;
  const link = new URL(result.permalink);
  return link.protocol === 'https:' && link.hostname.endsWith('.slack.com') &&
    link.pathname === '/archives/' + channel + '/p' + ts.replace('.', '');
}

export interface ZoomCredentials { account_id: string; client_id: string; client_secret: string }

export async function zoomToken(supplied?: ZoomCredentials) {
  const url = new URL('https://zoom.us/oauth/token');
  let credentials: ZoomCredentials;
  if (supplied) {
    credentials = supplied;
  } else if (process.env.ZOOM_CREDENTIAL_PARAMETER) {
    try {
      const { stdout } = await promisify(execFile)('aws', ['ssm', 'get-parameter', '--region', 'us-west-2',
        '--with-decryption', '--name', process.env.ZOOM_CREDENTIAL_PARAMETER, '--output', 'json', '--no-cli-pager']);
      const { Parameter } = JSON.parse(stdout);
      if (Parameter.Type !== 'SecureString') throw Error();
      credentials = JSON.parse(Parameter.Value);
    } catch {
      throw Error('Could not read the encrypted Zoom credential from AWS Parameter Store');
    }
  } else {
    credentials = { account_id: required('ZOOM_ACCOUNT_ID'), client_id: required('ZOOM_CLIENT_ID'), client_secret: required('ZOOM_CLIENT_SECRET') };
  }
  if (![credentials.account_id, credentials.client_id, credentials.client_secret].every(v => typeof v === 'string' && v.length)) {
    throw Error('Incomplete Zoom credential');
  }
  const authorization = 'Basic ' + Buffer.from(credentials.client_id + ':' + credentials.client_secret).toString('base64');
  const result = await getJson<{ access_token: string; scope: string }>(url, { method: 'POST', headers: { authorization },
    body: new URLSearchParams({ grant_type: 'account_credentials', account_id: credentials.account_id }) });
  if (!result.access_token || result.scope?.trim().split(/\s+/).sort().join(' ') !==
      'phone:read:call_log:admin phone:read:list_call_logs:admin') throw Error('Zoom must grant exactly the two call-history scopes');
  return result.access_token;
}

export interface FirstNumberStore {
  bridgeLegs(landing: string, dates: string[]): Promise<(BridgeLeg & { completed: boolean; dialed: boolean })[]>;
  document<T>(key: string): Promise<T | undefined>;
  claim(key: string, data: Record<string, string>): Promise<boolean>;
}

function twilioStore(): FirstNumberStore {
  const account = required('TWILIO_ACCOUNT_SID');
  const sync = required('TWILIO_SYNC_SERVICE_SID');
  if (!/^AC[0-9a-f]{32}$/i.test(account) || !/^IS[0-9a-f]{32}$/i.test(sync)) throw Error('Invalid Twilio configuration');
  const authorization = 'Basic ' + Buffer.from(required('TWILIO_API_KEY') + ':' + required('TWILIO_API_SECRET')).toString('base64');
  const headers = { authorization };
  const documents = 'https://sync.twilio.com/v1/Services/' + sync + '/Documents';
  async function document<T>(key: string): Promise<T | undefined> {
    try {
      const saved = await getJson<{ data: T }>(new URL(documents + '/' + encodeURIComponent(key)), { headers });
      return saved.data;
    } catch (err) {
      if ((err as { status?: number }).status === 404) return undefined;
      throw err;
    }
  }
  async function claim(key: string, data: Record<string, string>) {
    try {
      await getJson(new URL(documents), { method: 'POST', headers,
        body: new URLSearchParams({ UniqueName: key, Data: JSON.stringify(data), Ttl: '604800' }) });
      return true;
    } catch (err) {
      if ((err as { status?: number }).status !== 409) throw err;
      const saved = await getJson<{ data: Record<string, string> }>(new URL(documents + '/' + key), { headers });
      if (!Object.entries(data).every(([k, v]) => saved.data[k] === v)) throw Error('Conflicting call link reservation');
      return false;
    }
  }
  return { document, claim, bridgeLegs: (landing, dates) => readBridgeLegs(
    new URL('https://api.twilio.com/2010-04-01/Accounts/' + account + '/Calls.json'), authorization, landing, dates) };
}

interface WorkerOptions {
  route?: EntryRoute;
  zoom?: ZoomCredentials;
  skipCompleted?: boolean;
  recoverAlert?: (leg: BridgeLeg, customer?: CustomerOrigin) => Promise<void>;
}

export async function runFirstNumber(args: string[], suppliedStore?: FirstNumberStore, options: WorkerOptions = {}) {
  const [target, mode, ...extra] = args;
  const start = Date.parse(target + 'T00:00:00Z');
  if (extra.length || (mode && mode !== '--apply') || !Number.isFinite(start) || day(start) !== target ||
      start > Date.now() || Date.now() - start > 6 * dayMs) throw Error('Supply a recent UTC date and optional --apply');
  const settings: EntrySettings = JSON.parse(required('ENTRY_SETTINGS'));
  validateEntry(settings);
  const route = options.route ?? 'queue111';
  if (!publicNumbersFor(settings, route).length) throw Error('Requires an enabled public voice route');
  const channel = required('SLACK_CHANNEL_ID');
  const tracked = isTrackedRoute(route) ? trackedQueues[route] : undefined;
  const queueExt = tracked?.extension ?? required(route === 'queue111' ? 'FIRST_QUEUE_EXTENSION' : 'MENU_EXTENSION');
  const store = suppliedStore ?? twilioStore();
  const { claim } = store;
  const boardToken = required('MONDAY_API_TOKEN');
  const slackToken = required('SLACK_BOT_TOKEN');
  const dates = [day(start - dayMs), target, day(start + dayMs)].filter(date => date <= day(Date.now()));
  const legs = await store.bridgeLegs(settings.destinations[route]!, dates);
  const eligible = legs.filter(leg => leg.dialed && leg.completed && /^CA[0-9a-f]{32}$/i.test(leg.parentSid) &&
    leg.initiated >= start && leg.initiated < start + dayMs && leg.initiated < Date.now() - 7000);
  const candidates: typeof eligible = [];
  for (const leg of eligible) {
    if (options.skipCompleted && await store.document('edit-' + leg.parentSid)) continue;
    candidates.push(leg);
  }
  if (!candidates.length) return {} as Record<string, number>;
  const token = await zoomToken(options.zoom);
  const history = await readZoomHistory(token, dates[0], dates[dates.length - 1]);
  const paths = new Map<string, Promise<OriginPath | undefined>>();
  const readPath = (row: QueueArrival) => {
    const id = row.call_history_uuid || row.id;
    if (!id) return Promise.resolve(undefined);
    if (!paths.has(id)) paths.set(id, getJson<OriginPath>(new URL('https://api.zoom.us/v2/phone/call_history/' + encodeURIComponent(id)),
      { headers: { authorization: 'Bearer ' + token } }));
    return paths.get(id)!;
  };
  const verifiedCustomer = (leg: BridgeLeg) => verifiedCustomerOrigin(leg, legs, history, settings, route, readPath);
  async function reserve(parentSid: string, zoomId: string, slackChannel: string, ts: string, observedItem: string | undefined,
    caller: string, started: number, ended: number, status: 'ANSWERED' | 'ENDED' | 'MISSED', queue: QueueIdentity) {
    const data = { parentSid, zoomId, channel: slackChannel, ts };
    await claim('link-parent-' + parentSid, data);
    await claim('link-zoom-' + zoomId, data);
    const db = getSupabaseClient();
    // Give Joel's existing processor its normal record. It uses these very fields
    // for subsequent status replies and the recording/analytics workflow.
    const inserted = await db.from('rb_calls').upsert({ call_id: zoomId, status,
      caller_phone_e164: caller, route_kind: queue.kind, forwarded_by_extension_number: queue.extension,
      forwarded_by_name: queue.name, slack_parent_ts: ts, created_at_ms: started,
      updated_at_ms: Date.now(), last_event_ts_ms: ended, last_event_rank: 50 },
      { onConflict: 'call_id', ignoreDuplicates: true });
    if (inserted.error) throw Error('Could not reserve Zoom call in the existing workflow');
    const before = await db.from('rb_calls').select('slack_parent_ts,monday_item_id').eq('call_id', zoomId).single();
    if (before.error || (before.data.monday_item_id != null && String(before.data.monday_item_id) !== observedItem)) {
      throw Error('Could not confirm Zoom call ownership');
    }
    if (before.data.slack_parent_ts == null) {
      const adopt = db.from('rb_calls').update({ slack_parent_ts: ts }).eq('call_id', zoomId).is('slack_parent_ts', null);
      const adopted = await (before.data.monday_item_id == null ? adopt.is('monday_item_id', null) : adopt.eq('monday_item_id', observedItem!));
      if (adopted.error) throw Error('Could not attach Slack parent to Zoom call');
    }
    const saved = await db.from('rb_calls').select('slack_parent_ts,monday_item_id').eq('call_id', zoomId).single();
    if (saved.error || saved.data.slack_parent_ts !== ts ||
        (saved.data.monday_item_id && String(saved.data.monday_item_id) !== observedItem)) {
      throw Error('Existing workflow already has a conflicting Slack parent or Monday item');
    }
    if (settings.verifyCustomerOrigins) {
      // Reconcile the verified callback into the exact record we just claimed.
      // The member webhook can have created it earlier with the forwarded ID.
      let query = db.from('rb_calls').update({ caller_phone_e164: /^\+\d+$/.test(caller) ? caller : null })
        .eq('call_id', zoomId).eq('slack_parent_ts', ts);
      query = observedItem ? query.eq('monday_item_id', observedItem) : query.is('monday_item_id', null);
      const corrected = await query.select('call_id');
      if (corrected.error || corrected.data?.length !== 1) throw Error('Could not confirm verified customer callback ownership');
    }
  }
  async function createOnce(parentSid: string, input: MondayItemInput) {
    if (!await claim('item-create-' + input.zoomCallId, { parentSid, zoomId: input.zoomCallId })) return;
    // An interrupted request can have succeeded. Every later pass recovers by exact Zoom ID.
    return createMondayItem(boardToken, input);
  }
  async function bindItem(parentSid: string, zoomId: string, itemId: string) {
    await claim('item-link-' + zoomId, { parentSid, zoomId, itemId });
    const db = getSupabaseClient();
    const bound = await db.from('rb_calls').update({ monday_item_id: itemId })
      .eq('call_id', zoomId).is('monday_item_id', null);
    if (bound.error) throw Error('Could not attach Monday item to Zoom call');
    const saved = await db.from('rb_calls').select('monday_item_id').eq('call_id', zoomId).single();
    if (saved.error || String(saved.data.monday_item_id) !== itemId) throw Error('Existing workflow has another Monday item');
  }
  const services = { verifiedCustomer, itemForZoomCall: (id: string) => itemForZoomCall(boardToken, id),
    workflowOwner: async (id: string) => {
      const r = await getSupabaseClient().from('rb_calls').select('slack_parent_ts,monday_item_id').eq('call_id', id).maybeSingle();
      if (r.error) throw Error('Could not verify existing workflow ownership');
      return r.data;
    },
    originalMessage: (ch: string, ts: string) => message(slackToken, ch, ts),
    permalinkMatches: (ch: string, ts: string) => permalinkMatches(slackToken, ch, ts),
    editRecorded: async (parentSid: string, zoomId: string, itemId: string, channel: string, ts: string) => {
      const saved = await store.document<Record<string, string>>('edit-' + parentSid);
      if (!saved) return false;
      if (!Object.entries({ parentSid, zoomId, itemId, channel, ts }).every(([k, v]) => saved[k] === v)) {
        throw Error('Conflicting Slack edit receipt');
      }
      return true;
    },
    recordEdit: async (parentSid: string, zoomId: string, itemId: string, channel: string, ts: string) => {
      await claim('edit-' + parentSid, { parentSid, zoomId, itemId, channel, ts });
    },
    forwardedTo: (call: QueueArrival, bridge: string) => forwardedTo(token, call, bridge),
    isTrackedItemArchived: (item: string) => isIncomingItemArchived(boardToken, item),
    earlyTrackedItem: async (parent: string, alert: PostedAlert) => {
      if (!isTrackedRoute(route) && !alert.earlyItem) throw Error('Unexpected item route');
      const receipt = await trackedItemReceipt(parent, route);
      if (!receipt && mode === '--apply') await enqueueTrackedItem({ kind: itemRoutes[route].job, parent, ts: alert.ts!,
        channel: alert.channel, caller: alert.customerOrigin?.caller ?? alert.caller!, name: alert.customerOrigin ? alert.customerOrigin.name : alert.callerName, started: alert.initiated!, postedItem: alert.postedItem,
        postedPostcard: alert.postedPostcard, awaitingPostcard: alert.awaitingPostcard });
      return receipt;
    },
    trackedQueueOutcome: async (arrival: QueueArrival, landing: string) => {
      const id = arrival.call_history_uuid || arrival.id;
      if (!id) return;
      const { completedOutcome, reachedQueueOverflow } = await import('../src/queue-outcomes');
      const path = await getJson<import('../src/queue-outcomes').CompletedPath>(
        new URL('https://api.zoom.us/v2/phone/call_history/' + encodeURIComponent(id)), { headers: { authorization: 'Bearer ' + token } });
      const result = completedOutcome({ call_id: arrival.call_id, forwarded_by_extension_number: queueExt,
        monday_item_id: '', created_at_ms: Date.parse(arrival.start_time!) }, arrival, path, Date.now(), { extension: queueExt, number: landing,
        entryType: tracked ? undefined : route === 'receptionist' ? 'auto_receptionist' : 'call_queue' });
      if (!result) return;
      const overflow = reachedQueueOverflow(arrival.call_id, path, route !== 'yardSign');
      return { status: result.status, overflow };
    },
    finishTrackedQueue: async (zoomId: string, item: string, ts: string, ended: number, result: TrackedQueueOutcome, numberCalled: string, queue: QueueIdentity) => {
      if (!publicNumbersFor(settings, route).includes(numberCalled)) throw Error('Invalid tracked queue origin');
      const saved = await getSupabaseClient().from('rb_calls').update({ status: result.status,
        route_kind: result.overflow ? 'OVERFLOW' : queue.kind, forwarded_by_name: queue.name,
        forwarded_by_extension_number: queue.extension ?? queueExt, last_event_rank: verifiedOutcomeRank, last_event_ts_ms: ended })
        .eq('call_id', zoomId).eq('monday_item_id', item).eq('slack_parent_ts', ts).select('call_id').single();
      if (saved.error || saved.data.call_id !== zoomId) throw Error('tracked queue call ownership changed');
      await finishTrackedQueueItem(boardToken, item, zoomId, numberCalled, queue.name, result.status, result.overflow, itemRoutes[route].name);
    },
    menuQueue: async (arrival: QueueArrival) => {
      const id = arrival.call_history_uuid || arrival.id;
      if (!id) throw Error('Menu history is unavailable');
      const detail = await getJson<{call_id: string; call_elements?: ZoomElement[]; call_path?: ZoomElement[]}>(
        new URL('https://api.zoom.us/v2/phone/call_history/' + encodeURIComponent(id)),
        { headers: { authorization: 'Bearer ' + token } });
      const elements = detail.call_elements ?? detail.call_path;
      if (detail.call_id !== arrival.call_id || !elements?.length) throw Error('Incomplete menu path');
      const first = firstQueueNode(arrival.call_id, elements);
      if (!first?.callee_ext_number) return undefined;
      const config = await getSupabaseClient().from('rb_call_queues').select('name,route_kind')
        .eq('queue_ext', first.callee_ext_number).maybeSingle();
      if (config.error) throw Error('Could not read menu queue name');
      return { extension: first.callee_ext_number, name: config.data?.name || first.callee_name || first.callee_ext_number,
        kind: config.data?.route_kind || 'OTHER' };
    },
    ensureNumberCalled: (item: string, id: string, number: string) => ensureNumberCalled(boardToken, item, id, number),
    reserve, createOnce, bindItem, edit: (ch: string, ts: string, text: string) => updateSlackMessage(slackToken, ch, ts, text) };
  const totals: Record<string, number> = {};
  for (const leg of candidates) {
    let status: string;
    try {
      const key = 'incoming-' + leg.parentSid;
      let alert = await store.document<PostedAlert>(key);
      if (!alert && options.recoverAlert && Date.now() - leg.initiated < dayMs) {
        const customer = settings.verifyCustomerOrigins ? await verifiedCustomer(leg) : undefined;
        if (settings.verifyCustomerOrigins && !customer) {
          totals['awaiting-customer-proof'] = (totals['awaiting-customer-proof'] || 0) + 1;
          continue;
        }
        await options.recoverAlert(leg, customer);
        alert = await store.document<PostedAlert>(key);
      }
      status = alert ? await linkFirstNumber(leg, legs, history, alert, settings, channel, queueExt, services, mode === '--apply') : 'missing-alert';
    } catch (err) {
      status = 'error';
      console.error('Call link requires review:', (err as Error).message);
    }
    totals[status] = (totals[status] || 0) + 1;
  }
  return totals;
}
if (require.main === module) runFirstNumber(process.argv.slice(2)).then(totals => {
  console.log(JSON.stringify(totals));
  if (totals.error) process.exitCode = 1;
}).catch(err => { console.error(err.message); process.exitCode = 1; });
