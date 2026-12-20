import { describe, expect, it, vi } from 'vitest';
import { incomingMessage, updateIncomingAlert } from '../src/incoming-alerts';
import { formatNewCallMessage } from '../src/slack';
import { getMondayItemUrl } from '../src/monday';
import { incomingTwiml, validateEntry } from '../src/twilio-entry';
import { deliverProgress } from '../src/twilio-progress';

const queueNumber = '+18005550101';
const mainNumber = '+18005550102';
const queueLanding = '+12125550101';
const menuLanding = '+12125550102';
const advertisedRoutes = {
  [queueNumber]: 'queue111', [mainNumber]: 'receptionist',
} as const;
const settings = { advertised: advertisedRoutes, ingress: advertisedRoutes, destinations: { queue111: queueLanding, receptionist: menuLanding } };
const number = '+12125550103';
const parent = 'CA' + 'a'.repeat(32);
const child = 'CA' + 'c'.repeat(32);

describe('Twilio entry routing', () => {
  it.each(Object.entries(advertisedRoutes))('%s preserves its Zoom destination', (entry, route) => {
    const xml = incomingTwiml(entry, settings);
    expect(xml.startsWith('<Response><Dial answerOnBridge="true">')).toBe(true);
    expect(xml).toContain('>' + settings.destinations[route] + '</Number>');
    expect(xml).toContain('statusCallback="/incoming-progress?route=' + route + '"');
    expect(xml).not.toMatch(/callerId|Gather|Say|timeLimit/);
  });

  it('fails on a forwarding loop, a swapped public number or an unknown ingress', () => {
    expect(() => validateEntry({ ...settings, destinations: { ...settings.destinations, queue111: mainNumber } })).toThrow();
    expect(() => validateEntry({ advertised: advertisedRoutes, ingress: { [queueNumber]: 'receptionist' }, destinations: settings.destinations })).toThrow();
    expect(() => validateEntry({ advertised: advertisedRoutes, ingress: { [queueNumber]: 'queue111' }, destinations: { queue111: mainNumber } })).toThrow();
    expect(() => validateEntry({ ...settings, destinations: { queue111: queueLanding, receptionist: queueLanding } })).toThrow();
    expect(() => incomingTwiml('+12125550199', settings)).toThrow();
  });
});

describe.each([['yardSign', '+18449228339'], ['truck', '+18668528339'], ['radius', '+19093590134'], ['radius', '+18442028339']] as const)(
  'live %s routing', (route, original) => {
  const entry = '+12125550330', landing = '+12125550331';
  const publicRoutes = { [original]: route, [queueNumber]: 'queue111' as const };
  const config = { ingress: { [entry]: route, [queueLanding]: 'queue111' as const }, advertised: publicRoutes,
    publicNumbers: { [route]: [original], queue111: [queueNumber] }, destinations: { [route]: landing, queue111: menuLanding } };
  it('forwards to the separate Zoom destination without overriding caller ID', () => {
    const xml = incomingTwiml(entry, config);
    expect(xml).toContain('route=' + route);
    expect(xml).toContain('>' + landing + '</Number>');
    expect(xml).not.toContain('callerId');
    expect(() => validateEntry({ ...config, destinations: { ...config.destinations, [route]: original } })).toThrow();
    expect(() => validateEntry({ ...config, destinations: { ...config.destinations, [route]: menuLanding } })).toThrow();
    expect(() => validateEntry({ ...config, publicNumbers: { ...config.publicNumbers, [route]: [original, queueNumber] } })).toThrow();
  });
  it('retries the board handoff after a queue error without posting Slack twice', async () => {
    const { context, event } = harness();
    context.ENTRY_SETTINGS = JSON.stringify(config);
    const client = context.getTwilioClient();
    client.calls = () => ({ fetch: async () => ({ to: entry, from: number, direction: 'inbound' }) });
    context.getTwilioClient = () => client;
    context.enqueueTrackedItem = vi.fn().mockRejectedValueOnce(Error('queue busy')).mockResolvedValue(undefined);
    const post = vi.fn(async () => ({ ok: true, ts: '12345.6789', channel: context.SLACK_CHANNEL_ID }));
    const live = { ...event, route, To: landing };
    await expect(deliverProgress(context, live, post)).rejects.toThrow('queue busy');
    await deliverProgress(context, live, post);
    expect(post).toHaveBeenCalledTimes(1);
    expect(context.enqueueTrackedItem).toHaveBeenCalledTimes(2);
    expect(context.enqueueTrackedItem).toHaveBeenLastCalledWith(expect.objectContaining({ parent, channel: context.SLACK_CHANNEL_ID, ts: '12345.6789' }));
  });
  it('does not post a new private-bridge alert after the queue moves to native routing', async () => {
    const { context, event } = harness();
    context.enqueueTrackedItem = vi.fn();
    context.ENTRY_SETTINGS = JSON.stringify(config);
    const client = context.getTwilioClient();
    client.calls = () => ({ fetch: async () => ({ to: entry, from: number, direction: 'inbound' }) });
    context.getTwilioClient = () => client;
    const post = vi.fn();
    const extension = { yardSign: '8003', truck: '8013', radius: '8010' }[route];
    vi.stubEnv('NATIVE_CUSTOMER_QUEUE_EXTENSIONS', extension);
    try {
      await deliverProgress(context, { ...event, route, To: landing }, post);
      expect(post).not.toHaveBeenCalled();
      expect(context.enqueueTrackedItem).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
  });
});

describe('existing Slack layout', () => {
  it('matches the established queue 111 text byte-for-byte including the board link', () => {
    const caller = { route: 'queue111' as const, callerName: 'Example', callerNumber: number, verifiedNumberCalled: '+18553028339', mondayItemId: '42' };
    expect(incomingMessage(caller)).toBe(formatNewCallMessage(number, 'Example', '111', 'MAIN', getMondayItemUrl('42')));
    expect(incomingMessage({ ...caller, firstQueue: { name: 'Office Hours Overflow', kind: 'OVERFLOW' } })).toBe(incomingMessage(caller));
  });

  it('names the receptionist until a queue is known and edits the same parent with the selected queue and board link', async () => {
    expect(incomingMessage({ route: 'receptionist', callerNumber: number })).toBe(
      ':phone: *Incoming Call*\n> *From:* ' + number + '\n> *Queue:* Main Auto Receptionist (MAIN MENU)');
    const edit = vi.fn().mockResolvedValue({ ok: true, ts: '42.1' });
    await updateIncomingAlert('test-token', { channel: 'channel', ts: '42.1' }, {
      route: 'receptionist', callerNumber: number, firstQueue: { name: '111', kind: 'MAIN' }, mondayItemId: '42',
    }, edit);
    expect(edit).toHaveBeenCalledTimes(1);
    expect(edit).toHaveBeenCalledWith('test-token', 'channel', '42.1',
      formatNewCallMessage(number, undefined, 'Main', 'MAIN', getMondayItemUrl('42')));
  });

  it('keeps an early alert neutral until an original postcard number is known', () => {
    expect(incomingMessage({ route: 'queue111', callerNumber: number })).toContain('*Queue:* Main (MAIN)');
    expect(incomingMessage({ route: 'queue111', verifiedNumberCalled: '+18776138873' })).not.toContain('111 (MAIN)');
  });

  it('retains private caller labels and escapes caller-provided Slack markup', () => {
    expect(incomingMessage({ route: 'queue111', callerNumber: 'anonymous' })).toContain('*From:* anonymous');
    expect(incomingMessage({ route: 'queue111', callerName: '<!channel>' })).toContain('&lt;!channel&gt;');
  });
});

function harness() {
  const rows = new Map<string, { state: 'posting' | 'posted'; route: 'queue111'; channel: string; ts?: string }>();
  type Row = NonNullable<ReturnType<typeof rows.get>>;
  const documents = Object.assign((key: string) => ({
      fetch: async () => ({ data: rows.get(key)! }),
      update: async ({ data }: { data: Row }) => { rows.set(key, data); },
      remove: async () => rows.delete(key),
    }), { create: async ({ uniqueName, data }: { uniqueName: string; data: Row }) => {
      if (rows.has(uniqueName)) throw { status: 409 };
      rows.set(uniqueName, data);
    } });
  const context = {
    ACCOUNT_SID: 'AC-test', ENTRY_SETTINGS: JSON.stringify(settings), SYNC_SERVICE_SID: 'IS-test',
    SLACK_BOT_TOKEN: 'test-token', SLACK_CHANNEL_ID: 'test-channel',
    getTwilioClient: () => ({
      calls: () => ({ fetch: async () => ({ direction: 'inbound', from: number, to: queueNumber }) }),
      sync: { v1: { services: () => ({ documents }) } },
    }),
  } as unknown as Parameters<typeof deliverProgress>[0];
  const event = { AccountSid: 'AC-test', ParentCallSid: parent, CallSid: child, To: queueLanding,
    route: 'queue111' as const, CallStatus: 'initiated', Timestamp: new Date().toUTCString() };
  return { context, event, rows };
}

describe('one Twilio parent per original call', () => {
  it.each(['queue111', 'receptionist'] as const)('prepares one ringing item for %s and sends the first Slack post with its URL', async route => {
    const { context, event, rows } = harness();
    const original = route === 'queue111' ? '+18553028339' : '+18778528339';
    context.ENTRY_SETTINGS = JSON.stringify({ ingress: { [queueNumber]: route }, advertised: { [original]: route },
      destinations: { [route]: queueLanding }, publicNumbers: { [route]: [original] } });
    context.rememberBridge = vi.fn(async () => true);
    context.enqueueTrackedItem = vi.fn(async () => {});
    context.preparedBeforeAlert = vi.fn(async () => ({ item: '42', postcard: '+18553028339' }));
    const post = vi.fn().mockResolvedValue({ ok: true, channel: context.SLACK_CHANNEL_ID, ts: '42.1' });
    await deliverProgress(context, { ...event, route }, post);
    await deliverProgress(context, { ...event, route }, post);
    expect(post).toHaveBeenCalledOnce();
    expect(post.mock.calls[0][1].text).toContain('https://abi-construction-inc.monday.com/boards/18393063747/pulses/42');
    expect(post.mock.calls[0][1].text).toContain(route === 'queue111' ? '111 (MAIN)' : 'Main Auto Receptionist (MAIN MENU)');
    expect(rows.get('incoming-' + parent)).toMatchObject({ earlyItem: true, postedItem: '42' });
    expect(vi.mocked(context.enqueueTrackedItem).mock.calls.map(([job]) => [job.prepare, job.postedItem]))
      .toEqual([[true, undefined], [undefined, '42'], [undefined, '42']]);
    context.preparedBeforeAlert = vi.fn().mockRejectedValue(Error('board still creating'));
    await deliverProgress(context, { ...event, route, ParentCallSid: 'CA' + 'd'.repeat(32) }, post);
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[1][1].text).not.toContain('/pulses/');
    if (route === 'queue111') expect(post.mock.calls[1][1].text).toContain('Verifying number');
    expect(context.enqueueTrackedItem).toHaveBeenLastCalledWith(expect.objectContaining({ ts: '42.1', postedItem: undefined }));
  });
  it('saves the exact first-number post receipt only after Slack confirms its channel and timestamp', async () => {
    const { context, event, rows } = harness();
    const original = '+18555550100';
    context.ENTRY_SETTINGS = JSON.stringify({ firstPublicNumber: original, ingress: { [queueNumber]: 'queue111' },
      destinations: { queue111: queueLanding }, advertised: { [original]: 'queue111' } });
    const post = vi.fn().mockResolvedValue({ ok: true, channel: context.SLACK_CHANNEL_ID, ts: '42.1' });
    await deliverProgress(context, event, post);
    expect(rows.get('incoming-' + parent)).toMatchObject({ state: 'posted', receipt: {
      parentSid: parent, channel: context.SLACK_CHANNEL_ID, ts: '42.1', text: post.mock.calls[0][1].text } });
    const bad = { ...event, ParentCallSid: 'CA' + 'f'.repeat(32) };
    post.mockResolvedValue({ ok: true, channel: 'other-channel', ts: '42.2' });
    await expect(deliverProgress(context, bad, post)).rejects.toThrow('channel not confirmed');
    expect(rows.get('incoming-' + bad.ParentCallSid)).toMatchObject({ state: 'posting' });
  });
  it('handles concurrent callbacks, redelivery and a separate call from the same caller', async () => {
    const { context, event } = harness();
    const post = vi.fn().mockResolvedValue({ ok: true, ts: '42.1' });
    await Promise.allSettled([deliverProgress(context, event, post), deliverProgress(context, { ...event, CallSid: 'CA'+'e'.repeat(32) }, post)]);
    await deliverProgress(context, event, post);
    expect(post).toHaveBeenCalledTimes(1);
    await deliverProgress(context, { ...event, ParentCallSid: 'CA'+'b'.repeat(32) }, post);
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('retains an uncertain delivery and can retry a definite pre-send rejection', async () => {
    const { context, event } = harness();
    const post = vi.fn().mockResolvedValueOnce({ ok: false, error: 'not_in_channel' }).mockRejectedValueOnce(new Error('timeout'));
    await expect(deliverProgress(context, event, post)).rejects.toThrow('not_in_channel');
    await expect(deliverProgress(context, event, post)).rejects.toThrow('timeout');
    await expect(deliverProgress(context, event, post)).rejects.toThrow('reconcile');
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('rejects unrelated, late and mismatched callbacks without posting', async () => {
    const { context, event } = harness();
    const post = vi.fn();
    for (const change of [{ To: menuLanding }, { AccountSid: 'other' }, { CallStatus: 'completed' }, { Timestamp: '2000-01-01' },
        { route: 'receptionist' as const, To: menuLanding }]) {
      await expect(deliverProgress(context, { ...event, ...change }, post)).rejects.toThrow();
    }
    expect(post).not.toHaveBeenCalled();
  });
});
