import { trackedQueues, TrackedRoute } from './tracked-queues';
import type { NormalizedEvent } from './types';

// Activate only after the public DIDs are routed directly to these Zoom queues.
// No Twilio handoff or completed-call API is involved in the notification path.
export function nativeCustomerRoutes(): TrackedRoute[] {
  const value = process.env.NATIVE_CUSTOMER_QUEUE_EXTENSIONS?.trim();
  if (!value) return [];
  const extensions = [...new Set(value.split(',').map(v => v.trim()))];
  const entries = Object.entries(trackedQueues) as [TrackedRoute, typeof trackedQueues[TrackedRoute]][];
  if (extensions.some(ext => !entries.some(([, q]) => q.extension === ext))) throw Error('Invalid native customer queue configuration');
  return entries.filter(([, q]) => extensions.includes(q.extension)).map(([route]) => route);
}

export type NativeCustomerDecision =
  { kind: 'customer'; route: TrackedRoute; phone: string; name?: string } |
  { kind: 'skip'; reason: string };

export function nativeCustomer(event: NormalizedEvent): NativeCustomerDecision | undefined {
  const route = nativeCustomerRoutes().find(r => {
    const queue = trackedQueues[r];
    return (event.forwarded_by_extension_type === 'callQueue' && event.forwarded_by_extension_number === queue.extension) ||
      queue.publicNumbers.some(n => n === event.callee_phone_e164);
  });
  if (!route) return;
  const queue = trackedQueues[route];
  // A private bridge landing is a separate call whose caller ID can be the
  // forwarder. It is never evidence of the customer on a native public route.
  if (!queue.publicNumbers.some(n => n === event.callee_phone_e164)) return { kind: 'skip', reason: 'not-native-public-did' };
  if (event.caller_extension_type !== 'pstn') return { kind: 'skip', reason: 'not-external-caller' };
  const phone = event.caller_phone_e164;
  if (!phone || !/^\+[1-9]\d{7,14}$/.test(phone)) return { kind: 'skip', reason: 'no-callback-number' };
  if (Object.values(trackedQueues).some(q => q.publicNumbers.some(n => n === phone)) ||
      Object.values(trackedQueues).some(q => process.env[q.landingEnv] === phone)) return { kind: 'skip', reason: 'company-caller-id' };
  return { kind: 'customer', route, phone, name: event.caller_name };
}
