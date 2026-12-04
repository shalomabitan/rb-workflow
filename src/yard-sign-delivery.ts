import { actionLink } from './action-call-link';
import { createMondayItem, getMondayItemUrl, MondayItemInput } from './monday';
import { formatNewCallMessage, postSlackMessage, updateSlackMessage } from './slack';
import { incomingChannel, PilotRun, privateLine, setReceipt } from './yard-sign-store';

interface Delivery { id: string; ts?: string; item?: string; messageClaim?: string; itemClaim?: string; edited?: string }
export async function deliverPair(kind: 'run' | 'held', record: Delivery, input: MondayItemInput,
  queue: string, route: string) {
  const token = process.env.SLACK_BOT_TOKEN!;
  const ch = process.env.SLACK_CHANNEL_ID;
  if (ch !== incomingChannel) throw Error('Unexpected private test channel');
  const msg = (item?: string) => formatNewCallMessage(input.callerPhone, undefined, queue, route, item && getMondayItemUrl(item),
    actionLink(item ? { kind: 'item', id: item } : { kind: kind === 'run' ? 'pilot' : 'held', id: record.id }));
  let ts = record.ts;
  if (!ts) {
    // A lost Slack response must not produce a second channel notification.
    if (record.messageClaim && Date.now() - Number(record.messageClaim) > 120000) throw Error('Review uncertain private Slack receipt');
    if (!await setReceipt(kind, record.id, 'messageClaim', String(Date.now()), true)) return;
    const posted = await postSlackMessage(token, { channel: ch, text: msg(), unfurl_links: false,
      metadata: { event_type: kind === 'run' ? 'roofbuddy_private_yard_sign' : 'roofbuddy_zoom_call',
        event_payload: kind === 'run' ? { parent_call_sid: record.id } : { zoom_call_id: record.id } } });
    if (!posted.ok || posted.channel !== ch || !posted.ts) throw Error('Unconfirmed private Slack receipt');
    ts = posted.ts;
    await setReceipt(kind, record.id, 'ts', ts);
  }
  let item = record.item;
  if (!item) {
    if (!record.itemClaim && !await setReceipt(kind, record.id, 'itemClaim', String(Date.now()), true)) return;
    if (record.itemClaim && Date.now() - Number(record.itemClaim) > 20 * 60000) throw Error('Review uncertain private Monday receipt');
    item = await createMondayItem(process.env.MONDAY_API_TOKEN!, input, kind === 'run' ? record.id : undefined);
    await setReceipt(kind, record.id, 'item', item);
  }
  if (!record.edited) {
    const edit = await updateSlackMessage(token, ch, ts, msg(item));
    if (!edit.ok || edit.ts !== ts) throw Error('Private Slack link edit failed');
    await setReceipt(kind, record.id, 'edited', item);
  }
  return { item, ts };
}

export function deliverPilot(run: PilotRun) {
  if (!run.child || !run.initiated) throw Error('Missing authenticated private dial leg');
  return deliverPair('run', run, { callerPhone: run.caller, incomingDateIso: new Date(run.start).toISOString(),
    zoomCallId: '', numberCalled: privateLine, callQueue: 'MAIN', callStatus: 'RINGING', source: 'Yard Sign' }, 'Yard Sign', 'MAIN');
}
