import type { BridgeLeg, QueueArrival } from './first-number-link';
import { EntrySettings, publicNumbersFor } from './twilio-entry';
import type { EntryRoute } from './incoming-alerts';

export interface CustomerOrigin {
  caller: string;
  name?: string;
  callId: string;
  numberCalled: string;
}
export interface OriginPath extends QueueArrival {
  caller_name?: string;
  caller_ext_type?: string;
  caller_ext_number?: string;
  connect_type?: string;
  call_elements?: (QueueArrival & { event?: string })[];
}
const phone = /^\+[1-9]\d{7,14}$/;
export const withheldCaller = /^(anonymous|restricted|private|unknown|unavailable|blocked)$/i;

// A forwarded caller ID is not a customer identity. Require the complete Zoom
// path, its exact forwarding endpoint/caller ID, and a unique match both ways.
export async function verifiedCustomerOrigin(leg: BridgeLeg, legs: BridgeLeg[], history: QueueArrival[],
  settings: EntrySettings, route: EntryRoute, readPath: (row: QueueArrival) => Promise<OriginPath | undefined>): Promise<CustomerOrigin | undefined> {
  const entry = Object.entries(settings.ingress).find(([, r]) => r === route)?.[0];
  const numbers = publicNumbersFor(settings, route);
  if (!entry || leg.landing !== settings.destinations[route]) return;
  const nearby = (other: BridgeLeg, row: QueueArrival) => {
    const delta = other.initiated - Date.parse(row.start_time || '');
    return row.direction === 'inbound' && numbers.includes(row.callee_did_number || '') && delta >= -1000 && delta <= 15000;
  };
  const candidates = [...new Map(history.filter(r => nearby(leg, r)).map(r => [r.call_id, r])).values()];
  const matches: { path: OriginPath; linkedLegs: BridgeLeg[] }[] = [];
  for (const row of candidates) {
    const path = await readPath(row);
    if (!path || path.call_id !== row.call_id || path.direction !== 'inbound' ||
        path.callee_did_number !== row.callee_did_number || path.start_time !== row.start_time || !path.call_elements?.length) continue;
    const linkedLegs = legs.filter(other => nearby(other, row) && other.landing === leg.landing &&
      path.call_elements!.some(e => e.call_id === row.call_id && e.event === 'forward' &&
        e.callee_did_number === entry && e.caller_did_number === other.caller &&
        Math.abs(Date.parse(e.answer_time || e.start_time || '') - other.initiated) <= 5000));
    if (linkedLegs.some(l => l.parentSid === leg.parentSid && l.childSid === leg.childSid)) matches.push({ path, linkedLegs });
  }
  if (matches.length !== 1 || matches[0].linkedLegs.length !== 1 ||
      legs.some(l => l.parentSid === leg.parentSid && l.childSid !== leg.childSid)) return;
  const origin = matches[0].path;
  // Zoom marks employee/queue callbacks as internal even though the forwarding
  // segment later crosses the PSTN. They must never become customer entries.
  if (origin.connect_type !== 'external' || origin.caller_ext_number ||
      (origin.caller_ext_type && !['external', 'pstn'].includes(origin.caller_ext_type)) ||
      (origin.caller_did_number && !phone.test(origin.caller_did_number) && !withheldCaller.test(origin.caller_did_number)) ||
      [...Object.keys(settings.advertised), ...Object.keys(settings.ingress), ...Object.values(settings.destinations)]
        .includes(origin.caller_did_number || '')) return;
  if (!origin.call_elements!.some(e => e.call_id === origin.call_id && e.event === 'incoming' &&
      e.caller_did_number === origin.caller_did_number && e.callee_did_number === origin.callee_did_number)) return;
  return { caller: phone.test(origin.caller_did_number || '') ? origin.caller_did_number! : 'Unknown', name: origin.caller_name,
    callId: origin.call_id, numberCalled: origin.callee_did_number! };
}
