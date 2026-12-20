import { SignatureV4 } from '@smithy/signature-v4';
import { HttpRequest } from '@smithy/protocol-http';
import { Hash } from '@smithy/hash-node';

// Narrow, Lambda-only AWS JSON transport. AWS's maintained SigV4 implementation
// signs requests; no custom cryptographic or credential-provider implementation.
const operations = {
  getParameter: { service: 'ssm', target: 'AmazonSSM.GetParameter', version: '1.1' },
  sendMessage: { service: 'sqs', target: 'AmazonSQS.SendMessage', version: '1.0' },
  putItem: { service: 'dynamodb', target: 'DynamoDB_20120810.PutItem', version: '1.0' },
} as const;

export async function awsJson<T>(operation: keyof typeof operations, body: Record<string, unknown>, send = fetch): Promise<T> {
  const op = operations[operation];
  if (!op || process.env.AWS_REGION !== 'us-west-2' ||
      !process.env.AWS_ACCESS_KEY_ID || !process.env.AWS_SECRET_ACCESS_KEY || !process.env.AWS_SESSION_TOKEN) {
    throw Error('Isolated AWS transport configuration missing');
  }
  const hostname = `${op.service}.us-west-2.amazonaws.com`;
  const signer = new SignatureV4({ region: 'us-west-2', service: op.service,
    credentials: { accessKeyId: process.env.AWS_ACCESS_KEY_ID,
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY, sessionToken: process.env.AWS_SESSION_TOKEN },
    sha256: Hash.bind(null, 'sha256') });
  const signed = await signer.sign(new HttpRequest({ protocol: 'https:', hostname,
    method: 'POST', path: '/', headers: { host: hostname,
      'content-type': `application/x-amz-json-${op.version}`, 'x-amz-target': op.target },
    body: JSON.stringify(body) }));
  const response = await send(`https://${hostname}/`, { method: 'POST',
    headers: signed.headers, body: signed.body, signal: AbortSignal.timeout(3000) });
  const data = await response.json() as Record<string, unknown>;
  if (!response.ok) {
    const error = new Error('Isolated AWS request rejected');
    // Preserve conditional-claim semantics, without logging AWS payloads or secrets.
    error.name = String(data.__type ?? data.code ?? '').split(/[#:]/).pop() === 'ConditionalCheckFailedException'
      ? 'ConditionalCheckFailedException' : 'PilotAwsError';
    throw error;
  }
  return data as T;
}
