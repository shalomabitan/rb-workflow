import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import { readZoomHistory, zoomToken, ZoomCredentials } from '../scripts/link-first-number';
import type { QueueArrival } from './first-number-link';
import { getSupabaseClient } from './supabase';
import { needsVerifiedOutcome, verifiedOutcomeQueues, verifiedOutcomeRank, VerifiedQueueOutcome } from './types';

interface PendingCall {
  call_id: string;
  monday_item_id: string;
  forwarded_by_extension_number: string;
  created_at_ms: number;
}

interface PathLeg {
  call_id?: string;
  callee_ext_type?: string;
  callee_ext_number?: string;
  result?: string;
  event?: string;
  callee_did_number?: string;
  end_time?: string;
}

export interface CompletedPath extends QueueArrival {
  call_elements?: PathLeg[];
  call_path?: PathLeg[];
}

export function reachedQueueOverflow(callId: string, path: CompletedPath, includeAfterHours: boolean): boolean {
  return (path.call_elements ?? path.call_path ?? []).some(leg => leg.call_id === callId &&
    ((leg.callee_ext_type === 'call_queue' && leg.callee_ext_number === '8101') ||
      (includeAfterHours && leg.callee_ext_type === 'auto_receptionist' && leg.callee_ext_number === '9003')));
}

const publicNumbers: Record<string, string[]> = {
  '8010': ['+19093590134', '+18442028339'],
  '8003': ['+18449228339'],
  '8013': ['+18668528339'],
};
const answered = new Set(['answered', 'accepted', 'connected', 'call_connected', 'picked_up']);
const unanswered = new Set(['missed', 'abandoned', 'no_answer', 'ring_timeout', 'rejected', 'busy',
  'voicemail', 'canceled', 'cancelled', 'unconnected', 'call_failed']);

interface Landing { extension: string; number: string; entryType?: 'call_queue' | 'auto_receptionist' }
function matchesOrigin(call: PendingCall, row: QueueArrival, landing?: Landing) {
  const queue = call.forwarded_by_extension_number;
  if (landing?.entryType) return row.call_id === call.call_id && row.direction === 'inbound' &&
    row.callee_ext_type === landing.entryType && row.callee_ext_number === landing.extension &&
    queue === landing.extension && row.callee_did_number === landing.number;
  return needsVerifiedOutcome(queue) && row.call_id === call.call_id && row.direction === 'inbound' &&
    row.callee_ext_type === 'call_queue' && row.callee_ext_number === queue &&
    (publicNumbers[queue].includes(row.callee_did_number || '') ||
      (landing?.extension === queue && row.callee_did_number === landing.number));
}

export function completedOutcome(call: PendingCall, row: QueueArrival, path: CompletedPath, now: number, landing?: Landing):
    VerifiedQueueOutcome | undefined {
  if (!matchesOrigin(call, row, landing) || !matchesOrigin(call, path, landing) ||
      path.callee_did_number !== row.callee_did_number) return;
  const ended = Date.parse(path.end_time || '');
  const started = Date.parse(path.start_time || '');
  const legs = path.call_elements ?? path.call_path;
  if (!Number.isFinite(started) || !Number.isFinite(ended) || ended < started || ended > now ||
      Date.parse(row.end_time || '') !== ended || !legs?.length) return;
  const result = row.call_result?.toLowerCase();
  const pathResult = path.call_result?.toLowerCase();
  if (!result || (pathResult && result !== pathResult) || (!answered.has(result) && !unanswered.has(result))) return;
  const sameCall = legs.filter(leg => leg.call_id === call.call_id);
  if (!sameCall.length || sameCall.some(leg => !leg.end_time || !(Date.parse(leg.end_time) <= ended))) return;
  const pickedUp = sameCall.some(leg => (['user', 'pstn', 'external'].includes(leg.callee_ext_type || '') ||
    (leg.event === 'overflow' && !leg.callee_ext_type && /^\+?\d{8,15}$/.test(leg.callee_did_number || ''))) &&
    answered.has(leg.result?.toLowerCase() || ''));
  // A receptionist accepts the greeting even when the caller hangs up. The subscriber-facing leg determines pickup.
  const connected = pickedUp || (!landing?.entryType && answered.has(result));
  return { kind: 'verified-queue-outcome', call_id: call.call_id, queue: call.forwarded_by_extension_number,
    item: String(call.monday_item_id), ended, status: connected ? 'ENDED' : 'MISSED' };
}

async function pendingCalls(): Promise<PendingCall[]> {
  const calls: PendingCall[] = [];
  let after = '';
  for (;;) {
    let query = getSupabaseClient().from('rb_calls')
      .select('call_id,monday_item_id,forwarded_by_extension_number,created_at_ms')
      .in('forwarded_by_extension_number', verifiedOutcomeQueues).not('monday_item_id', 'is', null)
      .not('last_event_id', 'is', null).lt('last_event_rank', verifiedOutcomeRank)
      .order('call_id').limit(100);
    if (after) query = query.gt('call_id', after);
    const { data, error } = await query;
    if (error) throw error;
    calls.push(...data);
    if (data.length < 100) return calls;
    after = data[data.length - 1].call_id;
  }
}

const sqs = new SQSClient({});
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const dayMs = 86_400_000;

export async function enqueueFinishedQueueCalls(zoom: ZoomCredentials) {
  const pending = await pendingCalls();
  if (!pending.length) return;
  const token = await zoomToken(zoom);
  const now = Date.now();
  const byDay = new Map<string, PendingCall[]>();
  for (const call of pending) {
    const key = day(call.created_at_ms);
    const group = byDay.get(key) || [];
    group.push(call);
    byDay.set(key, group);
  }
  let failures = 0;
  for (const [key, group] of byDay) {
    const start = Date.parse(key + 'T00:00:00Z');
    const rows = await readZoomHistory(token, day(start - dayMs), day(Math.min(now, start + dayMs)));
    for (const call of group) {
      try {
        const matches = rows.filter(row => matchesOrigin(call, row));
        if (matches.length !== 1) continue;
        const row = matches[0];
        const id = row.call_history_uuid || row.id;
        if (!id || !row.end_time) continue;
        const response = await fetch('https://api.zoom.us/v2/phone/call_history/' + encodeURIComponent(id),
          { headers: { authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(8000) });
        if (response.status === 404) continue;
        if (!response.ok) throw Error('Zoom history HTTP ' + response.status);
        const outcome = completedOutcome(call, row, await response.json() as CompletedPath, now);
        if (!outcome) continue;
        await sqs.send(new SendMessageCommand({
          QueueUrl: process.env.EVENTS_QUEUE_URL, MessageGroupId: call.call_id,
          MessageDeduplicationId: 'queue-outcome-' + call.call_id, MessageBody: JSON.stringify(outcome),
        }));
      } catch (error) {
        failures++;
        console.error('Could not verify queue outcome', call.call_id, error);
      }
    }
  }
  if (failures) throw Error('Some queue outcomes need another check');
}
