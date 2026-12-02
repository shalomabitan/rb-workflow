import { createClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';
import { getSupabaseClient } from '../src/supabase';
import { bindPrivateCall } from '../src/yard-sign-pilot';

vi.mock('../src/supabase', () => ({ getSupabaseClient: vi.fn() }));

const item = '12345', alert = '1000.000001', id = '7890';
type Owner = { monday_item_id: string | null; slack_parent_ts: string | null };

function setup(owner: Owner, matched = true) {
  const requests: { filters: URLSearchParams; body: unknown }[] = [];
  const client = createClient('https://test.invalid', 'fixture', {
    global: { fetch: async (url, init) => {
      if (init?.method === 'PATCH') {
        requests.push({ filters: new URL(url.toString()).searchParams, body: JSON.parse(String(init.body)) });
        if (!matched) return Response.json({ code: 'PGRST116', details: 'The result contains 0 rows' }, { status: 406 });
        return Response.json({ call_id: id });
      }
      return Response.json([owner]);
    } },
  });
  vi.mocked(getSupabaseClient).mockReturnValue(client);
  return requests;
}

describe('private call ownership', () => {
  it.each([
    [null, null, 'is.null', 'is.null'],
    [item, null, 'eq.' + item, 'is.null'],
    [null, alert, 'is.null', 'eq.' + alert],
    [item, alert, 'eq.' + item, 'eq.' + alert],
  ])('links a verified pair using both observed owners', async (monday, slack, itemFilter, slackFilter) => {
    const requests = setup({ monday_item_id: monday, slack_parent_ts: slack });
    await bindPrivateCall(id, item, alert, { status: 'MISSED', route_kind: 'OVERFLOW' });
    expect(requests).toHaveLength(1);
    const { filters, body } = requests[0];
    expect(filters.get('call_id')).toBe('eq.' + id);
    expect(filters.get('monday_item_id')).toBe(itemFilter);
    expect(filters.get('slack_parent_ts')).toBe(slackFilter);
    expect(filters.has('or')).toBe(false);
    expect(body).toEqual({ status: 'MISSED', route_kind: 'OVERFLOW', monday_item_id: item, slack_parent_ts: alert });
  });

  it.each([['99999', alert], [item, '2222.111111']])('leaves a different owner alone', async (monday, slack) => {
    const requests = setup({ monday_item_id: monday, slack_parent_ts: slack });
    await expect(bindPrivateCall(id, item, alert, {})).rejects.toThrow('Conflicting');
    expect(requests).toHaveLength(0);
  });

  it('stops if ownership changes between reading and writing', async () => {
    setup({ monday_item_id: null, slack_parent_ts: null }, false);
    await expect(bindPrivateCall(id, item, alert, {})).rejects.toThrow('ownership changed');
  });
});
