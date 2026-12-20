import { EventEmitter } from 'node:events';
import { beforeEach, expect, it, vi } from 'vitest';
const mock = vi.hoisted(() => ({ request: vi.fn(), options: [] as any[], bodies: [] as any[], mode: 'ok' }));
vi.mock('node:https', () => ({ Agent: class {}, request: mock.request }));
beforeEach(() => {
  vi.resetModules(); mock.options = []; mock.bodies = []; mock.mode = 'ok';
  mock.request.mockReset().mockImplementation((_url, options, callback) => {
    mock.options.push(options);
    const req = new EventEmitter() as any; req.reusedSocket = true;
    req.end = (body: unknown) => {
      mock.bodies.push(body);
      if (options.method === 'HEAD') return; // A stalled optional HEAD must not block POST.
      queueMicrotask(() => {
        if (mock.mode === 'network') { req.emit('error', Error('private details')); return; }
        const res = new EventEmitter() as any; res.statusCode = mock.mode === 'status' ? 429 : 200;
        res.destroy = vi.fn(); callback(res);
        const payload = mock.mode === 'json' ? 'bad json' : mock.mode === 'graphql' ? '{"errors":[{"message":"private"}]}' : '{"data":{"create_item":{"id":"test","created_at":"2026-12-20T00:00:00Z"}}}';
        res.emit('data', Buffer.from(payload)); res.emit('end');
      });
    };
    return req;
  });
});
it('overlaps an unauthenticated fixed-endpoint HEAD and reuses the agent without gating POST', async () => {
  const { prepareMondayConnection, postMonday } = await import('../pilot/native-routing/receiver/monday-transport');
  prepareMondayConnection(); prepareMondayConnection();
  const body = { variables: { customer: '+13107709557', name: 'Call é' } };
  const out = await postMonday('unit-token', body);
  expect(mock.request).toHaveBeenCalledTimes(2);
  expect(mock.request.mock.calls.every(x => x[0] === 'https://api.monday.com/v2')).toBe(true);
  expect(mock.options[0]).toMatchObject({ method: 'HEAD' });
  expect(mock.options[0].headers).toBeUndefined(); expect(mock.bodies[0]).toBeUndefined();
  expect(mock.options[1].agent).toBe(mock.options[0].agent);
  expect(mock.options[1].headers).toMatchObject({ Authorization: 'Bearer unit-token',
    'Content-Length': Buffer.byteLength(JSON.stringify(body)) });
  expect(JSON.parse(mock.bodies[1])).toEqual(body);
  expect(out.result.data.create_item.id).toBe('test');
  expect(out.network).toMatchObject({ connectionReused: true, responseEndedAt: expect.any(Number) });
});
it.each(['network', 'status', 'graphql', 'json'])('does not retry an ambiguous or rejected POST: %s', async mode => {
  mock.mode = mode;
  const { postMonday } = await import('../pilot/native-routing/receiver/monday-transport');
  await expect(postMonday('unit-token', {})).rejects.toThrow('reconcile before retry');
  expect(mock.request).toHaveBeenCalledOnce();
});
it('ignores synchronous connection preparation failure', async () => {
  mock.request.mockImplementation(() => { throw Error('DNS setup unavailable'); });
  const { prepareMondayConnection } = await import('../pilot/native-routing/receiver/monday-transport');
  expect(() => prepareMondayConnection()).not.toThrow();
});
