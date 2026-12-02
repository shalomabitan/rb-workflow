import { createHash } from 'node:crypto';
import { GetParametersCommand, SSMClient } from '@aws-sdk/client-ssm';
import { readZoomHistory, zoomToken } from '../scripts/link-first-number';
import { BridgeLeg, matchQueueArrival, QueueArrival } from './first-number-link';
import { linkPrivateYardSignItem, MondayItemInput } from './monday';
import { completedOutcome } from './queue-outcomes';
import { getSupabaseClient } from './supabase';
import { verifiedOutcomeRank } from './types';
import { deliverPair, deliverPilot } from './yard-sign-delivery';
import { held, HeldCall, incomingChannel, openRun, parentPattern, PilotRun, privateLine, recordLeg, runs,
  setReceipt, yardSignNumber } from './yard-sign-store';

// The only external invoker is the caller-gated private voice function in the staging account.
interface Request { action: 'open' | 'initiated' | 'review'; parent?: string; child?: string;
  caller?: string; entry?: string; destination?: string; at?: number }
const stampDay = (time: number) => new Date(time).toISOString().slice(0, 10);
export function validateRequest(req: Request, now: number, hash: string | undefined) {
  if (!parentPattern.test(req.parent || '') || req.entry !== privateLine || req.destination !== yardSignNumber ||
      !Number.isFinite(req.at) || Math.abs(now - req.at!) > 5 * 60000) throw Error('Invalid private dial request');
  if (req.action === 'open' && (!/^\+[1-9]\d{7,14}$/.test(req.caller || '') ||
      createHash('sha256').update(req.caller!).digest('hex') !== hash)) throw Error('Unapproved private caller');
  if (req.action === 'initiated' && (!parentPattern.test(req.child || '') || req.parent === req.child)) throw Error('Invalid private child leg');
}
function leg(r: PilotRun): BridgeLeg {
  return { parentSid: r.id, childSid: r.child || '', caller: privateLine, initiated: r.initiated || 0, landing: yardSignNumber };
}
export function verifiedArrival(run: PilotRun, all: PilotRun[], rows: QueueArrival[]) {
  const id = matchQueueArrival(leg(run), all.filter(r => r.child).map(leg), rows, yardSignNumber, '8003');
  return id && rows.find(row => row.call_id === id && row.direction === 'inbound' && row.callee_ext_number === '8003' &&
    row.callee_ext_type === 'call_queue' && row.caller_did_number === privateLine && row.callee_did_number === yardSignNumber && row.end_time);
}
async function dbRow(id: string) {
  const read = await getSupabaseClient().from('rb_calls').select('slack_parent_ts,monday_item_id,status,route_kind,forwarded_by_name,caller_phone_e164')
    .eq('call_id', id).maybeSingle();
  if (read.error) throw Error('Cannot read private call ownership');
  return read.data;
}
export async function bindPrivateCall(id: string, item: string, ts: string, fields: Record<string, unknown>) {
  const owner = await dbRow(id);
  if (!owner || (owner.monday_item_id != null && String(owner.monday_item_id) !== item) ||
      (owner.slack_parent_ts != null && owner.slack_parent_ts !== ts)) throw Error('Conflicting private call ownership');

  // Match both values as read so a concurrent owner cannot be overwritten.
  let update = getSupabaseClient().from('rb_calls').update({ ...fields, monday_item_id: item, slack_parent_ts: ts })
    .eq('call_id', id);
  update = owner.monday_item_id == null ? update.is('monday_item_id', null) : update.eq('monday_item_id', item);
  update = owner.slack_parent_ts == null ? update.is('slack_parent_ts', null) : update.eq('slack_parent_ts', ts);
  const result = await update.select('call_id').maybeSingle();
  if (result.error) throw Error('Could not link private call: ' + result.error.code);
  if (!result.data) throw Error('Private call ownership changed during update');
}
async function finish(run: PilotRun, arrival: QueueArrival, token: string, receipt: {item: string; ts: string}) {
  const uuid = arrival.call_history_uuid || arrival.id;
  if (!uuid) return;
  const response = await fetch('https://api.zoom.us/v2/phone/call_history/' + encodeURIComponent(uuid), {
    headers: { authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(9000) });
  if (response.status === 404) return;
  if (!response.ok) throw Error('Private Zoom history HTTP ' + response.status);
  const path = await response.json() as Parameters<typeof completedOutcome>[2] & {
    call_elements?: QueueArrival[]; call_path?: QueueArrival[] };
  const id = arrival.call_id;
  const outcome = completedOutcome({ call_id: id, forwarded_by_extension_number: '8003', monday_item_id: receipt.item,
    created_at_ms: run.start }, arrival, path, Date.now());
  if (!outcome) return;
  const old = await dbRow(id);
  if ((old?.monday_item_id && String(old.monday_item_id) !== receipt.item) || (old?.slack_parent_ts && old.slack_parent_ts !== receipt.ts)) {
    throw Error('Zoom already has another Slack or Monday owner');
  }
  const overflow = (path.call_elements ?? path.call_path ?? []).some((e: QueueArrival) =>
    e.call_id === id && e.callee_ext_number === '8101' && e.callee_ext_type === 'call_queue');
  await setReceipt('run', run.id, 'zoom', id);
  const fields = { caller_phone_e164: run.caller, forwarded_by_extension_number: '8003', forwarded_by_name: 'Yard Sign',
    route_kind: overflow ? 'OVERFLOW' : 'MAIN', status: outcome.status, last_event_rank: verifiedOutcomeRank,
    last_event_ts_ms: outcome.ended, updated_at_ms: Date.now() };
  if (!old) {
    const inserted = await getSupabaseClient().from('rb_calls').upsert({ call_id: id, created_at_ms: run.start,
      ...fields, monday_item_id: receipt.item, slack_parent_ts: receipt.ts }, { onConflict: 'call_id', ignoreDuplicates: true });
    if (inserted.error) throw Error('Could not reserve verified private Zoom call');
  }
  await bindPrivateCall(id, receipt.item, receipt.ts, fields);
  await linkPrivateYardSignItem(process.env.MONDAY_API_TOKEN!, receipt.item, id, outcome.status, overflow);
  await setReceipt('run', run.id, 'done', 'yes');
}
// A second call from the same outbound number is only released once Zoom proves it
// has a different identity. The ordinary board status and original queue are retained.
async function releaseOther(c: HeldCall) {
  const row = await dbRow(c.id);
  if (!row) return;
  if ((row.monday_item_id && String(row.monday_item_id) !== c.item) || (row.slack_parent_ts && row.slack_parent_ts !== c.ts)) throw Error('Conflicting deferred call');
  const kind = row.route_kind;
  if (!['MAIN','OVERFLOW','ANSWERING_SERVICE'].includes(kind)) {
    await setReceipt('held', c.id, 'done', 'unrouted');
    return;
  }
  const input: MondayItemInput = { callerPhone: row.caller_phone_e164 || privateLine,
    callQueue: kind, callStatus: row.status, source: row.forwarded_by_name || kind, zoomCallId: c.id,
    incomingDateIso: new Date(c.event.event_ts_ms).toISOString() };
  const receipt = await deliverPair('held', c, input, input.source!, kind);
  if (!receipt) return;
  await bindPrivateCall(c.id, receipt.item, receipt.ts, {});
  await setReceipt('held', c.id, 'done', 'released');
}
async function review() {
  const all = await runs();
  if (!all.length) return;
  const pending = (await held()).filter(c => !c.done);
  const work = all.filter(r => r.child && (!r.finished || pending.some(c => c.runId === r.id)));
  if (!work.length) return;
  const secrets = await new SSMClient({}).send(new GetParametersCommand({ Names: ['/zoom-workflow/first-number/zoom-call-history'], WithDecryption: true }));
  if (secrets.Parameters?.[0]?.Type !== 'SecureString') throw Error('Missing Zoom history connection');
  const token = await zoomToken(JSON.parse(secrets.Parameters[0].Value!));
  for (const r of work) {
    const rows = await readZoomHistory(token, stampDay(r.start - 10000), stampDay(Math.min(Date.now(), r.start + 86400000)));
    const receipt = await deliverPilot(r);
    if (!receipt) continue;
    const arrival = verifiedArrival(r, all, rows);
    if (arrival && !r.finished) await finish(r, arrival, token, receipt);
    for (const c of pending.filter(hit => hit.runId === r.id)) {
      if (arrival && c.id === arrival.call_id) {
        if ((await runs()).find(stored => stored.id === r.id)?.finished) await setReceipt('held', c.id, 'done', 'linked');
        continue;
      }
      const origins = rows.filter(row => row.call_id === c.id && row.direction === 'inbound' && row.callee_did_number && row.end_time);
      if (origins.length && arrival && c.id !== arrival.call_id) await releaseOther(c);
    }
  }
}
export async function handler(req: Request) {
  if (process.env.YARD_SIGN_PILOT !== 'prod' || process.env.SLACK_CHANNEL_ID !== incomingChannel) throw Error('Inactive pilot');
  if (req.action === 'review') { await review(); return; }
  validateRequest(req, Date.now(), process.env.YARD_SIGN_CALLER_HASH);
  if (req.action === 'open') { await openRun(req.parent!, req.caller!); return; }
  if (req.action !== 'initiated') throw Error('Unexpected private operation');
  await recordLeg(req.parent!, req.child!, req.at!);
  const run = (await runs()).find(r => r.id === req.parent);
  if (!run) throw Error('Unknown private dial');
  await deliverPilot(run);
}
