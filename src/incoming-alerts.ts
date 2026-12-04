import { isPostcardNumber, queueWithoutPostcardAttribution } from './postcards';
import { actionLink } from './action-call-link';
import { getMondayItemUrl } from './monday';
import { formatNewCallMessage, updateSlackMessage } from './slack';

import { isTrackedRoute, trackedQueues } from './tracked-queues';

export const entryRoutes = ['queue111', 'receptionist', 'yardSign', 'truck', 'radius'] as const;
export type EntryRoute = typeof entryRoutes[number];

export function isEntryRoute(value: unknown): value is EntryRoute {
  return entryRoutes.some(route => route === value);
}

export interface IncomingCall {
  route: EntryRoute;
  callerNumber?: string;
  verifiedNumberCalled?: string;
  awaitingPostcard?: boolean;
  callerName?: string;
  mondayItemId?: string;
  earlyItem?: boolean;
  parentSid?: string;
  legacyLink?: boolean;
  // First actual queue, verified by Zoom. Overflow and later transfers belong in the thread.
  firstQueue?: { name: string; kind: string };
}

function slackText(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function incomingMessage(call: IncomingCall): string {
  const name = call.callerName ? slackText(call.callerName) : undefined;
  const phone = slackText(call.callerNumber || 'Unknown');
  // Monday's authenticated board URL belongs to the abi-construction-inc workspace.
  const itemUrl = call.mondayItemId ? getMondayItemUrl(call.mondayItemId, call.earlyItem ? 'abi-construction-inc' : undefined) : undefined;
  const form = !call.legacyLink ? actionLink(call.mondayItemId ? { kind: 'item', id: call.mondayItemId } :
    call.parentSid ? { kind: call.route, id: call.parentSid } : undefined) : undefined;
  if (isTrackedRoute(call.route)) return formatNewCallMessage(phone, name, trackedQueues[call.route].name, 'MAIN', itemUrl, form);
  if (isPostcardNumber(call.verifiedNumberCalled)) {
    return formatNewCallMessage(phone, name, '111', 'MAIN', itemUrl, form);
  }
  if (call.route === 'queue111') return formatNewCallMessage(phone, name, call.awaitingPostcard ? 'Verifying number' : 'Main', 'MAIN', itemUrl, form);
  if (call.firstQueue) {
    return formatNewCallMessage(phone, name, slackText(queueWithoutPostcardAttribution(call.firstQueue.name)), slackText(call.firstQueue.kind), itemUrl, form);
  }
  return formatNewCallMessage(phone, name, 'Main Auto Receptionist', 'MAIN MENU', itemUrl, form);
}

// The caller supplies the confirmed original Slack parent for this Zoom call.
// Never select a parent using a caller's number alone.
export async function updateIncomingAlert(token: string, parent: { channel: string; ts: string },
  call: IncomingCall, edit = updateSlackMessage): Promise<void> {
  const result = await edit(token, parent.channel, parent.ts, incomingMessage(call));
  if (!result.ok) throw new Error('Slack could not update the incoming call: ' + result.error);
}
