import { afterEach, expect, it, vi } from 'vitest';
import { awsJson } from '../pilot/native-routing/receiver/aws-json';

afterEach(() => vi.unstubAllEnvs());
function environment() {
  vi.stubEnv('AWS_REGION', 'us-west-2');
  vi.stubEnv('AWS_ACCESS_KEY_ID', 'unit-test-access');
  vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'unit-test-secret');
  vi.stubEnv('AWS_SESSION_TOKEN', 'unit-test-session');
}
it.each([
  ['getParameter', 'ssm', 'AmazonSSM.GetParameter', '1.1'],
  ['sendMessage', 'sqs', 'AmazonSQS.SendMessage', '1.0'],
  ['putItem', 'dynamodb', 'DynamoDB_20120810.PutItem', '1.0'],
] as const)('uses the established signer and exact AWS JSON protocol for %s', async (op, service, target, version) => {
  environment(); const send = vi.fn(async () => new Response('{}', { status: 200 }));
  await awsJson(op, { example: 'body' }, send);
  expect(send).toHaveBeenCalledOnce();
  const [url, init] = send.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe(`https://${service}.us-west-2.amazonaws.com/`);
  expect(init.method).toBe('POST'); expect(init.body).toBe('{"example":"body"}');
  const headers = new Headers(init.headers);
  expect(headers.get('x-amz-target')).toBe(target);
  expect(headers.get('content-type')).toBe(`application/x-amz-json-${version}`);
  expect(headers.get('x-amz-security-token')).toBe('unit-test-session');
  expect(headers.get('authorization')).toMatch(/^AWS4-HMAC-SHA256 /);
});
it('blocks requests outside the selected region or without session credentials', async () => {
  environment(); const send = vi.fn(); vi.stubEnv('AWS_REGION', 'us-east-1');
  await expect(awsJson('putItem', {}, send)).rejects.toThrow('configuration');
  vi.stubEnv('AWS_REGION', 'us-west-2'); vi.stubEnv('AWS_SESSION_TOKEN', '');
  await expect(awsJson('putItem', {}, send)).rejects.toThrow('configuration');
  expect(send).not.toHaveBeenCalled();
});
it('preserves conditional claim failures without exposing response bodies or retrying writes', async () => {
  environment(); const send = vi.fn(async () => new Response(JSON.stringify({
    __type: 'com.amazonaws.dynamodb.v20120810#ConditionalCheckFailedException',
    message: 'private-provider-data',
  }), { status: 400 }));
  await expect(awsJson('putItem', {}, send)).rejects.toMatchObject({
    name: 'ConditionalCheckFailedException', message: 'Isolated AWS request rejected',
  });
  expect(send).toHaveBeenCalledOnce();
});
it('never automatically retries ambiguous sends', async () => {
  environment(); const send = vi.fn(async () => { throw Error('ambiguous'); });
  await expect(awsJson('sendMessage', {}, send)).rejects.toThrow('ambiguous');
  expect(send).toHaveBeenCalledOnce();
});
