import { actionLink } from './action-call-link';
import { queueWithoutPostcardAttribution } from './postcards';
import { classifyNotice, claimNotice, finishNotice, pendingNotices, saveNoticeReceipt } from './bridge-notices';
import { createMondayItem, getMondayItemUrl } from './monday';
import { formatNewCallMessage, postSlackMessage } from './slack';
import { getSupabaseClient } from './supabase';
import { EntrySettings, publicNumbersFor } from './twilio-entry';
import { forwardedTo, readZoomHistory, zoomToken, ZoomCredentials } from '../scripts/link-first-number';

export async function releaseUnrelatedNotices(credentials: ZoomCredentials, settings: EntrySettings, channel: string) {
  const pending = await pendingNotices();
  const db = getSupabaseClient();
  const day = (stamp: number) => new Date(stamp).toISOString().slice(0, 10);
  const histories = new Map<string, Awaited<ReturnType<typeof readZoomHistory>>>();
  let token: string | undefined;
  for (const notice of pending) {
    const record = await db.from('rb_calls').select('monday_item_id,slack_parent_ts,caller_phone_e164,caller_name,forwarded_by_name,route_kind,status')
      .eq('call_id', notice.id).maybeSingle();
    if (record.error) throw Error('Cannot check deferred Zoom call');
    const row = record.data;
    if (row?.slack_parent_ts) { await finishNotice(notice.id); continue; }
    if (!row || Date.now() - notice.time < 30000) continue;
    const from = day(notice.time - 86400000);
    if (!histories.has(from)) {
      token ||= await zoomToken(credentials);
      histories.set(from, await readZoomHistory(token, from, day(Date.now())));
    }
    const disposition = classifyNotice(notice.id, histories.get(from)!, Object.values(settings.destinations));
    if (disposition !== 'legacy') {
      if (Date.now() - notice.time > 4 * 3600000) throw Error('Deferred Zoom call needs ownership review: ' + notice.id);
      continue;
    }
    if (notice.heldItem) {
      const outside = histories.get(from)!.find(call => call.call_id === notice.id && call.direction === 'inbound' &&
        !!call.callee_did_number && !!settings.advertised[call.callee_did_number]);
      const route = outside?.callee_did_number && settings.advertised[outside.callee_did_number];
      const entry = route && publicNumbersFor(settings, route).includes(outside!.callee_did_number!) &&
        Object.keys(settings.ingress).find(number => settings.ingress[number] === route);
      if (outside && entry && await forwardedTo(token!, outside, entry)) { await finishNotice(notice.id); continue; }
    }
    let item = row.monday_item_id;
    if (notice.heldItem && !item) {
      item = await createMondayItem(process.env.MONDAY_API_TOKEN!, { zoomCallId: notice.id,
        callerPhone: row.caller_phone_e164 || 'Unknown', callerName: row.caller_name,
        incomingDateIso: new Date(notice.time).toISOString(), callStatus: row.status, callQueue: row.route_kind,
        source: queueWithoutPostcardAttribution(row.forwarded_by_name || row.route_kind) });
      const saved = await db.from('rb_calls').update({ monday_item_id: item }).eq('call_id', notice.id)
        .is('monday_item_id', null);
      if (saved.error) throw Error('Could not attach board item for deferred Zoom call');
      const owner = await db.from('rb_calls').select('monday_item_id').eq('call_id', notice.id).single();
      if (owner.error || String(owner.data.monday_item_id) !== String(item)) throw Error('Conflicting deferred board item');
    }
    let ts = notice.ts;
    if (!ts) {
      if (notice.state === 'sending') throw Error('Review uncertain Slack delivery for Zoom call ' + notice.id);
      if (!await claimNotice(notice.id)) continue;
      const text = formatNewCallMessage(row.caller_phone_e164 || 'Unknown', row.caller_name,
        queueWithoutPostcardAttribution(row.forwarded_by_name || row.route_kind), row.route_kind, item ? getMondayItemUrl(item) : undefined,
        actionLink(item ? { kind: 'item', id: String(item) } : { kind: 'zoom', id: notice.id }));
      const result = await postSlackMessage(process.env.SLACK_BOT_TOKEN!, { channel, text, unfurl_links: false,
        metadata: { event_type: 'roofbuddy_zoom_call', event_payload: { zoom_call_id: notice.id } } });
      if (!result.ok || !result.ts || result.channel !== channel) throw Error('Unconfirmed deferred Slack delivery');
      ts = result.ts;
      await saveNoticeReceipt(notice.id, ts);
    }
    const bound = await db.from('rb_calls').update({ slack_parent_ts: ts }).eq('call_id', notice.id)
      .is('slack_parent_ts', null).select('slack_parent_ts').maybeSingle();
    if (bound.error || bound.data?.slack_parent_ts !== ts) throw Error('Could not bind deferred Slack alert');
    await finishNotice(notice.id);
  }
}
