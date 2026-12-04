import { afterEach, describe, expect, it, vi } from 'vitest';
import { ensureNumberCalled, updateMondayItemStatus } from '../src/monday';
import { isPostcardNumber } from '../src/postcards';
import { BridgeLeg, linkFirstNumber, matchQueueArrival, QueueArrival } from '../src/first-number-link';
import { incomingMessage } from '../src/incoming-alerts';
import { singleQueueSettings } from '../src/twilio-entry';
import { forwardedTo, readBridgeLegs, readZoomHistory } from '../scripts/link-first-number';

const bridge = '+12125550101', landing = '+12125550102', original = '+18553028339';
const queue = '8001', caller = '+12125550123', ts = '12345.000100';
const settings = singleQueueSettings(bridge, landing, original, { [original]: 'queue111' });
const start = Date.parse('2026-01-02T00:00:01Z');
const leg: BridgeLeg = { childSid: 'CA' + 'c'.repeat(32), parentSid: 'CA' + 'a'.repeat(32), caller, landing, initiated: start };
const arrival: QueueArrival = { call_id: '1001', start_time: new Date(start + 1000).toISOString(), direction: 'inbound',
  end_time: new Date(start + 30000).toISOString(), caller_did_number: caller, callee_did_number: landing,
  callee_ext_type: 'call_queue', callee_ext_number: queue, call_result: 'answered' };
const outer = { ...arrival, call_id: '991', call_history_uuid: 'history-991', callee_did_number: original,
  callee_ext_type: 'user', start_time: new Date(start - 2000).toISOString() };
const alert = { state: 'posted', route: 'queue111', channel: 'test', ts, entry: bridge, childSid: leg.childSid,
  caller, landing, initiated: start };
function fixture(initial?: string) {
  let item = initial, claimed = false;
  const message = { ts, text: incomingMessage({ route: 'queue111', callerNumber: caller }),
    metadata: { event_type: 'roofbuddy_incoming_call', event_payload: { parent_call_sid: leg.parentSid } } };
  const create = vi.fn(async () => { item = '77'; return item; });
  const services = {
    itemForZoomCall: vi.fn(async () => item), originalMessage: vi.fn(async () => ({ ...message })),
    permalinkMatches: vi.fn(async () => true), editRecorded: vi.fn(async () => false), recordEdit: vi.fn(async () => {}),
    workflowOwner: vi.fn(async (): Promise<{ slack_parent_ts?: string; monday_item_id?: string } | null> => null),
    forwardedTo: vi.fn(async () => true), reserve: vi.fn(async () => {}),
    createOnce: vi.fn(async () => { if (claimed) return; claimed = true; return create(); }),
    ensureNumberCalled: vi.fn(async () => {}), bindItem: vi.fn(async () => {}), edit: vi.fn(async (_ch: string, _ts: string, text: string) => {
      message.text = text; return { ok: true, ts }; }),
  };
  const run = (apply = true, legs = [leg], rows: QueueArrival[] = [arrival, outer], receipt = alert) =>
    linkFirstNumber(leg, legs, rows, receipt, settings, 'test', queue, services, apply);
  return { run, services, create, message };
}


describe('postcard attribution', () => {
  it.each([true, false])('reconciles the original alert with direct links enabled, new receipt=%s', async actionLinks => {
    vi.stubEnv('ACTION_CALL_BASE_URL', 'https://test.invalid');
    vi.stubEnv('ACTION_CALL_SIGNING_KEY', 'test-key');
    try {
      const f = fixture('77');
      const text = incomingMessage({ route: 'queue111', callerNumber: caller, parentSid: leg.parentSid, legacyLink: !actionLinks });
      const posted = { ...alert, actionLinks, receipt: { parentSid: leg.parentSid, channel: 'test', ts, text } };
      expect(await f.run(true, [leg], [arrival, outer], posted)).toBe('linked');
      expect(f.services.edit).toHaveBeenCalledWith('test', ts, expect.stringContaining('/action-call/item/77/'));
      expect(f.message.text).toContain('111 (MAIN)');
      expect(f.message.text).toContain('|Action Call>');
      expect(f.services.createOnce).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
  });
  it.each(['+18553028339', '+19097577507', '+18589999198', '+17147708136', '+18779201984', '+14085161306', '+18054160805', '+18778528339'])(
    'finishes the early item with the verified public number %s and retains its original alert and item through overflow', async number => {
    const menu = number === '+18778528339', route = menu ? 'receptionist' : 'queue111';
    const config = { advertised: { [number]: route }, ingress: { [bridge]: route }, destinations: { [route]: landing }, publicNumbers: { [route]: [number] } } as const;
    const entry = { ...arrival, callee_ext_type: menu ? 'auto_receptionist' : 'call_queue', callee_ext_number: menu ? '100004' : queue };
    const rows = [entry, { ...outer, callee_did_number: number }];
    const f = fixture();
    const services = { ...f.services, earlyTrackedItem: vi.fn(async () => ({ item: '77', caller, channel: 'test', ts })),
      isTrackedItemArchived: vi.fn(async () => false), menuQueue: vi.fn(async () => ({ name: 'Main IVR', kind: 'MAIN', extension: '8002' })),
      trackedQueueOutcome: vi.fn(async () => ({ status: 'ENDED' as const, overflow: true })), finishTrackedQueue: vi.fn(async () => {}) };
    const posted = { ...alert, route, earlyItem: true, postedItem: '77', postedPostcard: undefined as string | undefined, receipt: { parentSid: leg.parentSid, ts, channel: 'test',
      text: incomingMessage({ route, callerNumber: caller, mondayItemId: '77' }) } };
    const run = () => linkFirstNumber(leg, [leg], rows, posted, config, 'test', entry.callee_ext_number, services, true);
    expect(await run()).toBe('linked');
    expect(services.finishTrackedQueue).toHaveBeenCalledWith(arrival.call_id, '77', ts, Date.parse(arrival.end_time!),
      { status: 'ENDED', overflow: true }, number, expect.objectContaining({ name: menu ? 'Main IVR' : '111' }));
    expect(services.bindItem).toHaveBeenCalledWith(leg.parentSid, arrival.call_id, '77');
    expect(services.edit).toHaveBeenCalledWith('test', ts, expect.stringContaining('https://abi-construction-inc.monday.com/boards/18393063747/pulses/77'));
    if (!menu) {
      posted.postedPostcard = number;
      posted.receipt.text = incomingMessage({ route, earlyItem: true, callerNumber: caller, mondayItemId: '77', verifiedNumberCalled: number });
      expect(await run()).toBe('already-linked');
      expect(services.recordEdit).toHaveBeenCalledWith(leg.parentSid, entry.call_id, '77', 'test', ts);
      expect(services.edit).toHaveBeenCalledTimes(1);
    }
    services.earlyTrackedItem.mockResolvedValue({ item: '99', caller, channel: 'test', ts });
    expect(await run()).toBe('workflow-conflict');
    expect(services.createOnce).not.toHaveBeenCalled();
  });
  it.each(['+18553028339', '+19097577507', '+18589999198', '+17147708136', '+18779201984',
    '+14085161306', '+18054160805', '(855) 302-8339'])('recognizes the exact public number %s', number => {
    expect(isPostcardNumber(number)).toBe(true);
  });
  it.each(['+18778528339', '+18776138873', '+17145818993', bridge, landing, '', '111', '+185530283399'])(
    'keeps other numbers out of 111 (%s)', number => { expect(isPostcardNumber(number)).toBe(false); });

  it('links an in-flight receipt from the old format after verifying its original number', async () => {
    const f = fixture();
    const old = f.message.text.replace('> *Queue:* Main (MAIN)', '> *Queue:* 111 (MAIN)');
    expect(await f.run(true, [leg], [arrival, outer], { ...alert, receipt: {
      parentSid: leg.parentSid, channel: 'test', ts, text: old,
    } } as typeof alert)).toBe('linked');
    expect(f.services.createOnce).toHaveBeenCalledWith(leg.parentSid, expect.objectContaining({ callQueue: 'POSTCARD' }));
  });

  it('sets the queue and source on an existing exact-ID item even when its number was already set', async () => {
    const mutations: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url, opts) => {
      const { query, variables } = JSON.parse(opts.body);
      if (query.includes('change_multiple_column_values')) mutations.push(JSON.parse(variables.columnValues));
      const values = [
        { id: 'text_mkyxh5fw', text: '1001' }, { id: 'phone_mkyxcxzk', text: '(855) 302-8339' },
        { id: 'color_mkz5s61c', text: 'MAIN' }, { id: 'text_mkyxbg9c', text: 'Main' },
      ];
      return Response.json({ data: { items: [{ board: { id: '18393063747' }, column_values: values }] } });
    }));
    await ensureNumberCalled('test', '77', '1001', original);
    expect(mutations).toEqual([{ color_mkz5s61c: { label: '111' }, text_mkyxbg9c: '111' }]);
    await expect(ensureNumberCalled('test', '77', 'wrong-id', original)).rejects.toThrow();
    await expect(ensureNumberCalled('test', '77', '1001', '+18778528339')).rejects.toThrow();
    expect(mutations).toHaveLength(1);
  });

  it('restores attribution if the verified number arrives during an overflow status update', async () => {
    const mutations: Record<string, unknown>[] = [];
    let reads = 0;
    vi.stubGlobal('fetch', vi.fn(async (_url, opts) => {
      const { query, variables } = JSON.parse(opts.body);
      if (query.includes('change_multiple_column_values')) mutations.push(JSON.parse(variables.columnValues));
      else reads++;
      const values = [{ id: 'text_mkyxh5fw', text: '1001' },
        { id: 'phone_mkyxcxzk', text: reads < 2 ? null : original },
        { id: 'color_mkz5s61c', text: 'OVERFLOW' }];
      return Response.json({ data: { items: [{ board: { id: '18393063747' }, column_values: values }] } });
    }));
    await updateMondayItemStatus('test', '77', 'ENDED', 'OVERFLOW');
    expect(mutations).toEqual([{ status: { index: 4 }, color_mkz5s61c: { index: 0 } }, { color_mkz5s61c: { label: '111' } }]);
  });
});

describe.each([
  ['yardSign', '+18449228339', '8003', 'Yard Sign'],
  ['truck', '+18668528339', '8013', 'Truck'],
  ['radius', '+19093590134', '8010', 'Radius'],
  ['radius', '+18442028339', '8010', 'Radius'],
] as const)('the public %s route', (route, publicNumber, extension, name) => {
  const numbers = route === 'radius' ? ['+19093590134', '+18442028339'] : [publicNumber];
  const routeSettings = { advertised: Object.fromEntries(numbers.map(n => [n, route])), ingress: { [bridge]: route },
    destinations: { [route]: landing }, publicNumbers: { [route]: numbers } };
  const posted = { ...alert, route, receipt: { parentSid: leg.parentSid, channel: 'test', ts,
    text: incomingMessage({ route, callerNumber: caller }) } };
  const rows = [{ ...arrival, callee_ext_number: extension }, { ...outer, callee_did_number: publicNumber }];
  function board(initial?: string) {
    const f = fixture(initial);
    return { ...f.services, earlyTrackedItem: vi.fn(async () => ({ item: '77', channel: 'test', ts, caller })),
      isTrackedItemArchived: vi.fn(async () => false),
      trackedQueueOutcome: vi.fn(async (): Promise<{ status: 'MISSED' | 'ENDED'; overflow: boolean } | undefined> =>
        ({ status: 'MISSED', overflow: true })), finishTrackedQueue: vi.fn(async () => {}) };
  }
  it('leaves an archived item alone and finishes the same item if it is restored', async () => {
    const s = board();
    s.isTrackedItemArchived.mockResolvedValueOnce(true);
    const run = () => linkFirstNumber(leg, [leg], rows, posted, routeSettings, 'test', extension, s, true);
    expect(await run()).toBe('archived-item');
    expect(s.reserve).not.toHaveBeenCalled();
    expect(s.finishTrackedQueue).not.toHaveBeenCalled();
    expect(s.edit).not.toHaveBeenCalled();
    expect(s.recordEdit).not.toHaveBeenCalled();
    expect(await run()).toBe('linked');
    expect(s.bindItem).toHaveBeenCalledWith(leg.parentSid, arrival.call_id, '77');
    expect(s.createOnce).not.toHaveBeenCalled();
  });
  it('binds the original alert and early item through overflow without making another item', async () => {
    const s = board();
    expect(posted.receipt.text).toContain(name + ' (MAIN)');
    expect(await linkFirstNumber(leg, [leg], rows, posted, routeSettings, 'test', extension, s, true)).toBe('linked');
    expect(s.createOnce).not.toHaveBeenCalled();
    expect(s.bindItem).toHaveBeenCalledWith(leg.parentSid, arrival.call_id, '77');
    expect(s.finishTrackedQueue).toHaveBeenCalledWith(arrival.call_id, '77', ts, Date.parse(arrival.end_time!), { status: 'MISSED', overflow: true }, publicNumber,
      { name, kind: 'MAIN', extension });
    expect(s.edit).toHaveBeenCalledWith('test', ts, expect.stringContaining(name + ' (MAIN)'));
    expect(s.edit.mock.calls[0][2]).toContain('/pulses/77');
  });
  it('waits for the whole call and refuses another item or a direct dial of the private number', async () => {
    const s = board('999');
    expect(await linkFirstNumber(leg, [leg], rows, posted, routeSettings, 'test', extension, s, true)).toBe('workflow-conflict');
    s.trackedQueueOutcome.mockResolvedValue(undefined);
    expect(await linkFirstNumber(leg, [leg], rows, posted, routeSettings, 'test', extension, s, true)).toBe('awaiting-history');
    expect(await linkFirstNumber(leg, [leg], rows.slice(0, 1), posted, routeSettings, 'test', extension, s, true)).toBe('unverified-origin');
    expect(s.finishTrackedQueue).not.toHaveBeenCalled();
    expect(s.createOnce).not.toHaveBeenCalled();
  });
  if (route === 'radius') {
    it('leaves the number unresolved if the caller dialed both Radius lines in the matching window', async () => {
      const other = { ...rows[1], call_id: '992', callee_did_number: numbers.find(n => n !== publicNumber)! };
      const s = board();
      expect(await linkFirstNumber(leg, [leg], [...rows, other], posted, routeSettings, 'test', extension, s, true)).toBe('unverified-origin');
      expect(s.finishTrackedQueue).not.toHaveBeenCalled();
    });
  }
  it('allows a single withheld caller on the dedicated route and declines overlapping withheld callers', () => {
    const hiddenLeg = { ...leg, caller: 'anonymous' };
    const hidden = [{ ...rows[0], caller_did_number: undefined }];
    expect(matchQueueArrival(hiddenLeg, [hiddenLeg], hidden, landing, extension, 'call_queue', true)).toBe(arrival.call_id);
    const other = { ...hiddenLeg, parentSid: 'CA' + 'f'.repeat(32) };
    expect(matchQueueArrival(hiddenLeg, [hiddenLeg, other], hidden, landing, extension, 'call_queue', true)).toBeUndefined();
  });
});

describe('the first-number bridge', () => {
  it('finds one existing item and edits the exact original alert in the existing queue format', async () => {
    const f = fixture('77');
    expect(await f.run()).toBe('linked');
    expect(f.services.itemForZoomCall).toHaveBeenCalledWith('1001');
    expect(f.create).not.toHaveBeenCalled();
    expect(f.services.ensureNumberCalled).toHaveBeenCalledWith('77', '1001', original);
    expect(f.services.edit).toHaveBeenCalledWith('test', ts, incomingMessage({ route: 'queue111', callerNumber: caller, verifiedNumberCalled: original, mondayItemId: '77' }));
    expect(await f.run()).toBe('already-linked');
    expect(f.services.edit).toHaveBeenCalledTimes(1);
  });
  it('uses the public number proven by the forwarding leg on a shared queue bridge', async () => {
    const second = '+14085161306';
    const shared = { ...settings, advertised: { ...settings.advertised, [second]: 'queue111' as const },
      publicNumbers: { queue111: [original, second] } };
    const f = fixture();
    const origin = { ...outer, callee_did_number: second };
    expect(await linkFirstNumber(leg, [leg], [arrival, origin], alert, shared, 'test', queue, f.services, true)).toBe('linked');
    expect(f.services.createOnce).toHaveBeenCalledWith(leg.parentSid, expect.objectContaining({ numberCalled: second }));
    expect(await linkFirstNumber(leg, [leg], [arrival, outer, origin], alert, shared, 'test', queue, f.services, true)).toBe('unverified-origin');
  });
  it.each([true, false])('links one menu alert with or without a queue selection (%s)', async selected => {
    const menu = '+12125550155', menuEntry = '+12125550156', menuLanding = '+12125550157';
    const multi = { ...settings, advertised: { ...settings.advertised, [menu]: 'receptionist' as const },
      ingress: { ...settings.ingress, [menuEntry]: 'receptionist' as const },
      destinations: { ...settings.destinations, receptionist: menuLanding },
      publicNumbers: { queue111: [original], receptionist: [menu] } };
    const menuLeg = { ...leg, landing: menuLanding };
    const rows = [{ ...arrival, callee_did_number: menuLanding, callee_ext_type: 'auto_receptionist', callee_ext_number: '9003' },
      { ...outer, callee_did_number: menu }];
    const text = incomingMessage({ route: 'receptionist', callerNumber: caller });
    const receipt = { ...alert, route: 'receptionist', entry: menuEntry, landing: menuLanding,
      receipt: { parentSid: leg.parentSid, channel: 'test', ts, text } };
    const f = fixture();
    const services = { ...f.services, menuQueue: async () => selected ? { name: '111', kind: 'MAIN', extension: queue } : undefined };
    expect(await linkFirstNumber(menuLeg, [menuLeg], rows, receipt, multi, 'test', '9003', services, true)).toBe('linked');
    expect(f.services.createOnce).toHaveBeenCalledWith(leg.parentSid, expect.objectContaining({
      numberCalled: menu, source: selected ? 'Main' : 'Main Auto Receptionist', callQueue: selected ? 'MAIN' : undefined }));
    expect(f.services.edit).toHaveBeenCalledWith('test', ts, expect.stringContaining(selected ? 'Main (MAIN)' : 'Main Auto Receptionist (MAIN MENU)'));
    expect(f.services.edit).toHaveBeenCalledTimes(1);
  });
  it('handles simultaneous member events, two workers and a later redelivery', async () => {
    const f = fixture();
    const rows = [outer, arrival, { ...arrival }, { ...arrival, callee_ext_type: 'user' }];
    await Promise.all([f.run(true, [leg], rows), f.run(true, [leg], rows)]);
    expect(await f.run()).toBe('already-linked');
    expect(f.create).toHaveBeenCalledTimes(1);
    expect(f.services.createOnce).toHaveBeenCalledWith(leg.parentSid, expect.objectContaining({
      numberCalled: original, zoomCallId: arrival.call_id, callQueue: 'POSTCARD', callStatus: 'ANSWERED' }));
    expect(f.message.text).toContain('111 (MAIN)');
  });
  it('recovers the same item after a lost create response', async () => {
    const f = fixture();
    f.create.mockImplementationOnce(async () => {
      f.services.itemForZoomCall.mockResolvedValue('77');
      throw Error('connection lost');
    });
    await expect(f.run()).rejects.toThrow('connection lost');
    expect(await f.run()).toBe('linked');
    expect(f.create).toHaveBeenCalledTimes(1);
  });
  it('repairs a failed edit and never creates another Monday item', async () => {
    const f = fixture();
    f.services.edit.mockRejectedValueOnce(Error('temporary'));
    await expect(f.run()).rejects.toThrow('temporary');
    expect(await f.run()).toBe('linked');
    expect(f.create).toHaveBeenCalledTimes(1);
  });
  it('keeps preview read-only for existing and missing items', async () => {
    for (const item of [undefined, '77']) {
      const f = fixture(item);
      expect(await f.run(false)).toBe(item ? 'ready' : 'would-create-item');
      for (const key of ['reserve','bindItem','createOnce','edit'] as const) expect(f.services[key]).not.toHaveBeenCalled();
    }
  });
  it('holds a same-caller collision on either side, including a second dial attempt', async () => {
    const f = fixture();
    const other = { ...leg, childSid: 'CA' + 'd'.repeat(32) };
    expect(await f.run(true,[leg,other])).toBe('unresolved-call');
    expect(await f.run(true,[leg,{ ...other,parentSid: 'CA'+'e'.repeat(32) }])).toBe('unresolved-call');
    expect(await f.run(true,[leg],[outer,arrival,{ ...arrival,call_id:'1002' }])).toBe('unresolved-call');
    expect(await f.run(true,[leg],[outer,arrival,{ ...outer,call_id:'992' }])).toBe('unverified-origin');
    expect(f.services.reserve).not.toHaveBeenCalled();
  });
  it('separates repeat calls and simultaneous different callers', () => {
    for (const other of [{...leg,initiated:start+60000}, {...leg,caller:'+12125550155'}]) {
      const distinct = {...other,parentSid:'CA'+'f'.repeat(32),childSid:'CA'+'e'.repeat(32)};
      expect(matchQueueArrival(leg,[leg,distinct],[arrival],landing,queue)).toBe('1001');
    }
  });
  it('holds calls to other lines, direct bridge calls, hidden caller IDs and missing proof of forwarding', async () => {
    const f = fixture();
    expect(await f.run(true,[leg],[arrival])).toBe('unverified-origin');
    for (const change of [{ callee_did_number: original },{ caller_did_number: 'anonymous' },
      { callee_ext_number: '8123' },{ direction:'outbound' },{ callee_ext_type:'user' }]) {
      expect(await f.run(true,[leg],[outer,{ ...arrival,...change }])).toBe('unresolved-call');
    }
    f.services.forwardedTo.mockResolvedValue(false);
    expect(await f.run()).toBe('unverified-origin');
    expect(f.services.createOnce).not.toHaveBeenCalled();
  });
  it('preserves another Slack message or a conflicting existing link', async () => {
    const f = fixture('77');
    f.message.text += '\nA human edit';
    expect(await f.run()).toBe('message-changed');
    f.message.metadata.event_payload.parent_call_sid='CA'+'f'.repeat(32);
    expect(await f.run()).toBe('unverified-message');
    expect(await f.run(true,[leg],[outer,arrival],{...alert,channel:'other'})).toBe('unverified-alert');
    expect(f.services.reserve).not.toHaveBeenCalled();
  });
  it('does not mutate anything on a duplicate board result or conflicting reservation', async () => {
    const f = fixture();
    f.services.itemForZoomCall.mockRejectedValueOnce(Error('two matching board rows'));
    await expect(f.run()).rejects.toThrow('two matching');
    f.services.reserve.mockRejectedValueOnce(Error('conflicting parent'));
    await expect(f.run()).rejects.toThrow('conflicting parent');
    expect(f.create).not.toHaveBeenCalled(); expect(f.services.edit).not.toHaveBeenCalled();
  });
  it('leaves the existing workflow alone if it already posted a different Slack parent', async () => {
    const f = fixture();
    f.services.workflowOwner.mockResolvedValue({ slack_parent_ts:'12345.000999' });
    expect(await f.run()).toBe('workflow-conflict');
    expect(f.services.reserve).not.toHaveBeenCalled();
  });
});

afterEach(() => vi.unstubAllGlobals());
describe('provider evidence', () => {
  it('reads every Zoom page, including transitional payloads', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({call_history:[outer],next_page_token:'more'}))
      .mockResolvedValueOnce(Response.json({call_logs:[arrival],next_page_token:''}));
    vi.stubGlobal('fetch',fetch);
    expect(await readZoomHistory('test','2026-01-01','2026-01-03')).toEqual([outer,arrival]);
  });
  it('rejects incomplete Zoom pagination', async () => {
    vi.stubGlobal('fetch',vi.fn(async()=>Response.json({call_history:[arrival],next_page_token:'stuck'})));
    await expect(readZoomHistory('test','2026-01-01','2026-01-03')).rejects.toThrow('pagination');
  });
  it('uses the history UUID and requires the original Zoom call to show the private bridge', async () => {
    const fetch=vi.fn().mockResolvedValueOnce(Response.json({call_id:outer.call_id,call_elements:[{call_id:outer.call_id,callee_did_number:bridge}]}))
      .mockResolvedValueOnce(Response.json({call_id:outer.call_id,call_elements:[{call_id:'other',callee_did_number:bridge}]}));
    vi.stubGlobal('fetch',fetch);
    expect(await forwardedTo('test',outer,bridge)).toBe(true);
    expect(fetch.mock.calls[0][0].pathname).toMatch(/history-991$/);
    expect(await forwardedTo('test',outer,bridge)).toBe(false);
  });
  it('rejects an untrusted Twilio pagination destination before sending credentials', async () => {
    const fetch=vi.fn(async()=>Response.json({calls:[],next_page_uri:'https://example.com/next'}));
    vi.stubGlobal('fetch',fetch);
    await expect(readBridgeLegs(new URL('https://api.twilio.com/test'),'test',landing,['2026-01-02'])).rejects.toThrow('Unexpected Twilio page');
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
