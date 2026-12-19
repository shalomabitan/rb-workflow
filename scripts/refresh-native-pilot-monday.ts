import { SSMClient, GetParameterCommand, PutParameterCommand } from '@aws-sdk/client-ssm';
import { PilotMondayTokens, refreshPilotMonday } from '../pilot/native-routing/receiver/monday-oauth';

// Single-operator manual setup. Do not run concurrent refreshes or retry on failure.
async function main() {
  if (process.env.AWS_PROFILE !== 'roofbuddy-stage') throw Error('Use the isolated stage profile');
  const ssm = new SSMClient({ region: 'us-west-2', maxAttempts: 1 });
  const base = '/rb-native-pilot/isolated/';
  const get = async (name: string) => {
    const r = await ssm.send(new GetParameterCommand({ Name: base + name, WithDecryption: true }));
    if (r.Parameter?.ARN !== 'arn:aws:ssm:us-west-2:488762301321:parameter' + base + name ||
        r.Parameter.Type !== 'SecureString' || !r.Parameter.Value) throw Error('Isolated secret guard failed');
    return r.Parameter.Value;
  };
  const put = async (name: string, value: unknown) => {
    await ssm.send(new PutParameterCommand({ Name: base + name,
      Type: 'SecureString', Value: JSON.stringify(value), Overwrite: true }));
  };
  const settings = JSON.parse(await get('settings'));
  if (settings.profile.enabled !== false) throw Error('Pause the pilot before changing cached credentials');
  let tokens: PilotMondayTokens = JSON.parse(await get('monday-oauth-tokens'));
  if (tokens.scope !== 'items:create') throw Error('Unexpected permission');
  if (!Number.isFinite(tokens.expires_at) || tokens.expires_at <= Date.now() + 3600_000) {
    const secret = await get('monday-client-secret');
    tokens = await refreshPilotMonday(tokens, async () => {
      const r = await fetch('https://auth.monday.com/oauth_ms/oauth/token', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ grant_type: 'refresh_token',
          client_id: 'e3e0f20b8f0e33ddff0fa0419fd5b5f5', client_secret: secret,
          refresh_token: tokens.refresh_token }), signal: AbortSignal.timeout(10000),
      });
      const raw = await r.json() as Record<string, unknown>;
      if (!r.ok) throw Error('Monday refresh rejected; do not retry automatically');
      return raw;
    }, raw => put('monday-oauth-recovery-candidate', raw), next => put('monday-oauth-tokens', next));
  }
  settings.mondayToken = tokens.access_token;
  settings.mondayTokenExpiresAt = tokens.expires_at;
  await put('settings', settings);
  console.log('Dedicated Monday credential ready; pilot remains paused.');
}
main().catch(() => { console.error('Pilot credential setup failed. Keep paused; inspect encrypted candidate before retrying.'); process.exitCode = 1; });
