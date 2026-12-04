import { createHmac, timingSafeEqual } from 'node:crypto';
import { itemRoutes, ItemRoute } from './tracked-queues';

export type ActionKind = 'item' | 'zoom' | 'pilot' | 'held' | ItemRoute;
export interface ActionTarget { kind: ActionKind; id: string }

function validTarget(kind: string, id: string): boolean {
  if (kind === 'item' || kind === 'zoom' || kind === 'held') return /^\d{1,40}$/.test(id);
  return (kind === 'pilot' || Object.hasOwn(itemRoutes, kind)) && /^CA[0-9a-f]{32}$/i.test(id);
}

function signature(key: string, kind: string, id: string): string {
  return createHmac('sha256', key).update(['roofbuddy-action-call-v1', kind, id].join('/')).digest('base64url');
}

export function actionLink(target?: ActionTarget): string | undefined {
  const key = process.env.ACTION_CALL_SIGNING_KEY;
  const base = process.env.ACTION_CALL_BASE_URL;
  if (!key || !base || !target || !validTarget(target.kind, target.id)) return;
  return [base, 'action-call', target.kind, target.id, signature(key, target.kind, target.id)].join('/');
}

export function verifiedTarget(kind = '', id = '', token = ''): ActionTarget | undefined {
  const key = process.env.ACTION_CALL_SIGNING_KEY;
  if (!key || !validTarget(kind, id) || !/^[\w-]{43}$/.test(token)) return;
  if (!timingSafeEqual(Buffer.from(token), Buffer.from(signature(key, kind, id)))) return;
  return { kind: kind as ActionKind, id };
}
