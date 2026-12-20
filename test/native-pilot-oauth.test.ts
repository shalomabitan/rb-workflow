import { expect, it, vi } from 'vitest';
import { PilotMondayTokens, refreshPilotMonday } from '../pilot/native-routing/receiver/monday-oauth';

const previous: PilotMondayTokens = { access_token: 'old-test-access', refresh_token: 'old-test-refresh',
  scope: 'items:create', expires_at: 0, expires_in: 3600 };
const pair = { access_token: 'new-test-access', refresh_token: 'new-test-refresh', expires_in: 86400 };
it('accepts refresh responses omitting scope and secures rotating tokens first', async () => {
  const order: string[] = [];
  const result = await refreshPilotMonday(previous, async () => pair,
    async () => { order.push('candidate'); }, async () => { order.push('commit'); }, () => 1000);
  expect(result.scope).toBe('items:create'); expect(result.expires_at).toBe(86401000);
  expect(order).toEqual(['candidate', 'commit']);
});
it.each([{ ...pair, scope: 'boards:write' }, { ...pair, expires_in: 0 }])('secures unexpected metadata without committing it', async response => {
  const candidate = vi.fn(); const commit = vi.fn();
  await expect(refreshPilotMonday(previous, async () => response, candidate, commit)).rejects.toThrow('New tokens secured');
  expect(candidate).toHaveBeenCalledWith(response); expect(commit).not.toHaveBeenCalled();
});
it('does not retry a rejected or ambiguous refresh', async () => {
  const request = vi.fn(async () => { throw Error('ambiguous'); });
  await expect(refreshPilotMonday(previous, request, vi.fn(), vi.fn())).rejects.toThrow('ambiguous');
  expect(request).toHaveBeenCalledOnce();
});
it('never uses a new access token if securing its rotating pair failed', async () => {
  const commit = vi.fn();
  await expect(refreshPilotMonday(previous, async () => pair, async () => { throw Error('storage failed'); }, commit)).rejects.toThrow('storage failed');
  expect(commit).not.toHaveBeenCalled();
});
