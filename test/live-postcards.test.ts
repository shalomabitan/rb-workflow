import { it, expect } from 'vitest';
import { matchPostcard } from '../src/live-postcards';
const now = Date.now(), parent = 'CA' + 'a'.repeat(32);
const bridge = (id = parent, started = now, route = 'queue111') => ({ sk: { S: id }, entry_route: { S: route }, early_item: { BOOL: true }, started: { N: String(started) } });
const ring = (number = '+18553028339', zoom = '123', time = now - 790) => ({ zoom: { S: zoom }, public_did: { S: number }, public_ring: { N: String(time) } });
it.each(['+18553028339', '+19097577507', '+18589999198', '+17147708136', '+18779201984', '+14085161306', '+18054160805'])(
  'matches a signed Zoom call to postcard %s whichever provider reports first', number => {
    const rows = [bridge(), ring(number)];
    expect(matchPostcard(rows, { parent })?.number).toBe(number);
    expect(matchPostcard(rows.reverse(), { zoom: '123' })?.parent).toBe(parent);
  });
it('excludes the 877 menu, direct bridge dials, internal calls and ambiguous redials', () => {
  for (const rows of [[bridge()], [ring()], [bridge(), ring('+18778528339')], [bridge(), ring('+17473500980')],
    [bridge(parent, now, 'receptionist'), ring()], [bridge(), ring(undefined, '123', now - 20000)],
    [bridge(), ring(), ring('+19097577507', '456')], [bridge(), bridge('CA'+'b'.repeat(32)), ring()]]) {
    expect(matchPostcard(rows, { parent })).toBeUndefined();
  }
});
