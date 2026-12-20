export type PilotMondayTokens = {
  access_token: string; refresh_token: string; scope: string;
  expires_in: number; expires_at: number;
};

// Operator setup only. Never call this from the notification delivery path.
export async function refreshPilotMonday(
  previous: PilotMondayTokens,
  request: () => Promise<Record<string, unknown>>,
  saveCandidate: (raw: Record<string, unknown>) => Promise<void>,
  commit: (tokens: PilotMondayTokens) => Promise<void>,
  now = Date.now,
) {
  if (previous.scope !== 'items:create') throw Error('Unexpected pilot permission');
  const raw = await request(); // Exactly once: rotated refresh tokens cannot be blindly retried.
  if (typeof raw.access_token !== 'string' || !raw.access_token ||
      typeof raw.refresh_token !== 'string' || !raw.refresh_token) {
    throw Error('Monday authorization must be checked; no automatic retry');
  }
  // Secure every new rotating pair before validating optional response metadata.
  await saveCandidate(raw);
  const scope = raw.scope === undefined ? previous.scope : raw.scope;
  if (scope !== 'items:create' || typeof raw.expires_in !== 'number' ||
      !Number.isFinite(raw.expires_in) || raw.expires_in <= 0) {
    throw Error('New tokens secured; unexpected metadata blocks pilot use');
  }
  const result: PilotMondayTokens = { access_token: raw.access_token,
    refresh_token: raw.refresh_token, scope, expires_in: raw.expires_in,
    expires_at: now() + raw.expires_in * 1000 };
  await commit(result);
  return result;
}
