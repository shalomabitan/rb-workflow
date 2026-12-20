import { Agent, request } from 'node:https';

// Fixed public endpoint; the optional HEAD contains no token, call data or mutation.
// It overlaps the initial SSM read. A slow/failed HEAD never gates the actual POST.
const endpoint = 'https://api.monday.com/v2';
const agent = new Agent({ keepAlive: true, maxSockets: 2, maxFreeSockets: 2, scheduling: 'lifo' });
let prepared = false;
export function prepareMondayConnection() {
  if (prepared) return;
  prepared = true;
  try {
    const req = request(endpoint, { method: 'HEAD', agent, signal: AbortSignal.timeout(500) }, res => {
      res.on('error', () => {}); res.resume();
    });
    req.on('error', () => {}); req.end();
  } catch { /* Optional connection preparation cannot fail a call. */ }
}
export function postMonday(token: string, body: unknown): Promise<{ result: any; network: Record<string, number | boolean> }> {
  return new Promise((resolve, reject) => {
    const raw = JSON.stringify(body);
    const network: Record<string, number | boolean> = { requestStartedAt: Date.now() };
    const fail = () => reject(new Error('Pilot Monday request failed; reconcile before retry'));
    const req = request(endpoint, { method: 'POST', agent, signal: AbortSignal.timeout(4000),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw) } }, res => {
      network.responseHeadersAt = Date.now(); network.connectionReused = req.reusedSocket;
      const chunks: Buffer[] = []; let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 100_000) { res.destroy(); fail(); return; }
        chunks.push(chunk);
      });
      res.on('error', fail);
      res.on('aborted', fail);
      res.on('end', () => {
        network.responseEndedAt = Date.now();
        try {
          const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300 || result.errors || result.ok === false) return fail();
          resolve({ result, network });
        } catch { fail(); }
      });
    });
    req.on('socket', socket => {
      socket.once('lookup', () => { network.dnsReadyAt = Date.now(); });
      socket.once('connect', () => { network.tcpReadyAt = Date.now(); });
      socket.once('secureConnect', () => { network.tlsReadyAt = Date.now(); });
    });
    req.on('error', fail); req.end(raw);
  });
}
