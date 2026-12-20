import { trackedQueues, TrackedRoute } from './tracked-queues';
import type { NormalizedEvent } from './types';
import { nativeCustomerIdentity } from './native-customer-identity';
import { isPostcardNumber } from './postcards';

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

// Supplied only from a reviewed complete number inventory before per-queue activation.
export function nativeCompanyNumbers(): string[] {
  const values = (process.env.NATIVE_COMPANY_NUMBERS || '').split(',').map(n => n.trim()).filter(Boolean);
  const required = [...Object.values(trackedQueues).flatMap(q => [...q.publicNumbers, process.env[q.landingEnv] || '']),
    process.env.FIRST_NUMBER_LANDING || '', process.env.MENU_LANDING || ''].filter(Boolean);
  if (!values.length || values.some(n => !/^\+[1-9]\d{7,14}$/.test(n)) || required.some(n => !values.includes(n))) {
    throw Error('Reviewed complete native company-number inventory is required');
  }
  return [...new Set(values)];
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
  const companyNumbers = nativeCompanyNumbers();
  if (isPostcardNumber(event.caller_phone_e164)) return { kind: 'skip', reason: 'company-caller-id' };
  const identity = nativeCustomerIdentity(event.caller_extension_type, event.caller_phone_e164, companyNumbers);
  return identity.kind === 'skip' ? identity : { ...identity, route, name: event.caller_name };
}
