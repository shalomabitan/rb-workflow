import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { nativeCustomerIdentity } from '../../../src/native-customer-identity';

type Request = { body?: string; isBase64Encoded?: boolean; headers: Record<string, string | undefined> };
// Setup endpoint: verifies signed CRC requests only; it cannot enqueue calls.
export function createValidationReceiver(secret: string, now: () => number) {
  return async (request: Request) => {
    const raw = request.isBase64Encoded ? Buffer.from(request.body || '', 'base64').toString('utf8') : request.body || '';
    if (Buffer.byteLength(raw) > 100_000) return { statusCode: 413, body: '' };
    const headers = Object.fromEntries(Object.entries(request.headers).map(([k, v]) => [k.toLowerCase(), v]));
    const ts = headers['x-zm-request-timestamp'] || '';
    const actual = Buffer.from(headers['x-zm-signature'] || '');
    const expected = Buffer.from(`v0=${createHmac('sha256', secret).update(`v0:${ts}:${raw}`).digest('hex')}`);
    if (!/^\d+$/.test(ts) || Math.abs(now() - Number(ts) * 1000) > 300_000 ||
        actual.length !== expected.length || !timingSafeEqual(actual, expected)) return { statusCode: 401, body: '' };
    let data;
    try { data = JSON.parse(raw); } catch { return { statusCode: 400, body: '' }; }
    if (data?.event !== 'endpoint.url_validation' || typeof data.payload?.plainToken !== 'string') {
      return { statusCode: 200, body: 'ignored: pilot processing disabled' };
    }
    const plainToken = data.payload.plainToken;
    return { statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ plainToken,
      encryptedToken: createHmac('sha256', secret).update(plainToken).digest('hex') }) };
  };
}

export interface Profile {
  accountId: string; did: string; queue: string; companyNumbers: string[];
  callers: string[]; secret: string; enabled: boolean;
}
export interface Evidence {
  callId: string; receivedAt: number; eventAt: number; startAt?: number;
  caller: string; did: string; queue: string; rawBody: string;
  deliveryMode?: 'direct' | 'queued';
  apiGatewayAt?: number; workerStartedAt?: number; settingsReadyAt?: number; sqsSentAt?: number;
}
export interface ReceiverDependencies {
  profile: Profile; now: () => number;
  enqueue: (e: Evidence) => Promise<void>;
  observe?: (e: { metric: 'pilot_ingress'; at: number; callKey?: string; decision: string;
    eventType: string; eventAt?: number; answeredAt?: number }) => void;
}
export function checkProfile(p: Profile) {
  const validPhone = (n: string) => /^\+[1-9]\d{7,14}$/.test(n);
  if (!p.accountId || !p.secret || !validPhone(p.did) || !/^\d{3,8}$/.test(p.queue) ||
      !p.companyNumbers.length || p.companyNumbers.includes(p.did) ||
      new Set(p.callers).size < 1 || p.callers.some(n => !validPhone(n) || p.companyNumbers.includes(n) || n === p.did)) {
    throw Error('Incomplete or unsafe isolated profile');
  }
}
export function createReceiver({ profile: p, now, enqueue, observe }: ReceiverDependencies) {
  checkProfile(p);
  return async (request: { body?: string; isBase64Encoded?: boolean; headers: Record<string, string | undefined> }) => {
    const receivedAt = now();
    const raw = request.isBase64Encoded ? Buffer.from(request.body || '', 'base64').toString('utf8') : request.body || '';
    if (Buffer.byteLength(raw) > 100_000) return { statusCode: 413, body: '' };
    const headers = Object.fromEntries(Object.entries(request.headers).map(([k, v]) => [k.toLowerCase(), v]));
    const ts = headers['x-zm-request-timestamp'] || '';
    const actual = Buffer.from(headers['x-zm-signature'] || '');
    const expected = Buffer.from(`v0=${createHmac('sha256', p.secret).update(`v0:${ts}:${raw}`).digest('hex')}`);
    if (!/^\d+$/.test(ts) || Math.abs(receivedAt - Number(ts) * 1000) > 300_000 ||
        actual.length !== expected.length || !timingSafeEqual(actual, expected)) return { statusCode: 401, body: '' };
    let data;
    try { data = JSON.parse(raw); } catch { return { statusCode: 400, body: '' }; }
    if (data.event === 'endpoint.url_validation' && typeof data.payload?.plainToken === 'string') {
      const plainToken = data.payload.plainToken;
      return { statusCode: 200, body: JSON.stringify({ plainToken,
        encryptedToken: createHmac('sha256', p.secret).update(plainToken).digest('hex') }) };
    }
    const o = data.payload?.object;
    // Never log another account/route, a phone number, or a raw payload.
    if (data.payload?.account_id !== p.accountId || !o) return { statusCode: 200, body: 'ignored' };
    const pilotQueue = (o.forwarded_by?.extension_type === 'callQueue' && String(o.forwarded_by.extension_number) === p.queue) ||
      (o.callee?.extension_type === 'callQueue' && String(o.callee.extension_number) === p.queue);
    const pilotDid = o.callee?.phone_number === p.did;
    if (!pilotDid && !pilotQueue) return { statusCode: 200, body: 'ignored' };
    const audit = (decision: string) => {
      const events: Record<string, string> = { 'phone.callee_ringing': 'ringing',
        'phone.callee_answered': 'answered', 'phone.callee_missed': 'missed', 'phone.callee_ended': 'ended' };
      const answeredAt = data.event === 'phone.callee_answered' ? Date.parse(o.answer_start_time) : NaN;
      try { observe?.({ metric: 'pilot_ingress', at: receivedAt, decision,
        eventType: events[data.event] ?? 'other',
        ...(Number.isFinite(data.event_ts) ? { eventAt: data.event_ts } : {}),
        ...(Number.isFinite(answeredAt) ? { answeredAt } : {}),
        ...(typeof o.call_id === 'string' && o.call_id.length <= 200 ? { callKey: callKey(o.call_id) } : {}) }); }
      catch { /* Optional diagnostics must never delay or fail notifications. */ }
    };
    const ignored = (reason: string) => { audit(reason); return { statusCode: 200, body: 'ignored' }; };
    if (!p.enabled) return ignored('disabled');
    if (data.event !== 'phone.callee_ringing') return ignored('not-ringing');
    if (!pilotDid || !pilotQueue) return ignored('incomplete-pilot-route');
    const identity = nativeCustomerIdentity(o.caller?.extension_type, o.caller?.phone_number, [...p.companyNumbers, p.did]);
    if (identity.kind !== 'customer') return ignored(identity.reason);
    if (!p.callers.includes(identity.phone)) return ignored('caller-not-allowlisted');
    if (typeof o.call_id !== 'string' || !o.call_id || o.call_id.length > 200 || !Number.isFinite(data.event_ts)) {
      audit('invalid-call-evidence'); return { statusCode: 400, body: '' };
    }
    const start = Date.parse(o.ringing_start_time);
    try {
      await enqueue({ callId: o.call_id, receivedAt, eventAt: data.event_ts,
        startAt: Number.isFinite(start) ? start : undefined, caller: identity.phone,
        did: p.did, queue: p.queue, rawBody: raw });
    } catch (error) { audit('enqueue-failed'); throw error; }
    audit('accepted');
    return { statusCode: 200, body: 'accepted' };
  };
}
export const callKey = (id: string) => createHash('sha256').update(id).digest('hex');

export interface WorkerDependencies {
  claim: (e: Evidence) => Promise<boolean>;
  slack: (e: Evidence) => Promise<{ id: string; firstPayload: string }>;
  monday: (e: Evidence) => Promise<{ id: string; firstPayload: string; providerCreatedAt?: string }>;
  record: (callId: string, evidence: Record<string, unknown>) => Promise<void>;
  now: () => number;
}
export function createWorker(d: WorkerDependencies) {
  return async (e: Evidence) => {
    const claimStartedAt = d.now();
    // Durable conditional claim prevents per-member ring/redelivery duplicates.
    if (!await d.claim(e)) return;
    const claimedAt = d.now();
    const send = async (destination: 'slack' | 'monday') => {
      const dispatchedAt = d.now();
      try {
        const result = await d[destination](e);
        await d.record(e.callId, { destination, ...result, dispatchedAt, confirmedAt: d.now(),
          deliveryMode: e.deliveryMode ?? 'queued', claimStartedAt, claimedAt, workerStartedAt: e.workerStartedAt ?? null,
          settingsReadyAt: e.settingsReadyAt ?? null, sqsSentAt: e.sqsSentAt ?? null,
          apiGatewayAt: e.apiGatewayAt ?? null, ingressReceivedAt: e.receivedAt,
          // Zoom ringing_start_time can follow original inbound arrival by seconds.
          // History may establish that earlier time afterward, outside delivery.
          ringingAt: e.startAt ?? null, originAt: null, originTimingVerified: false });
      } catch {
        // Ambiguous API timeouts must not blindly create another customer item.
        await d.record(e.callId, { destination, failed: true, confirmedAt: d.now(), manualReconciliationRequired: true });
      }
    };
    await Promise.all([send('slack'), send('monday')]);
  };
}
