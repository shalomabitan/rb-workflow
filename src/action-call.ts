import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { DynamoDBClient, GetItemCommand } from '@aws-sdk/client-dynamodb';
import { ActionTarget, verifiedTarget } from './action-call-link';
import { itemForZoomCall, readActionCall } from './monday';
import { itemRoutes } from './tracked-queues';

const db = new DynamoDBClient({});
const headers = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow',
  'Content-Security-Policy': "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  'X-Content-Type-Options': 'nosniff' };

async function findItem(target: ActionTarget): Promise<string | undefined> {
  const { kind, id } = target;
  if (kind === 'item') return id;
  if (kind === 'zoom') return itemForZoomCall(process.env.MONDAY_API_TOKEN!, id);
  const pilot = kind === 'pilot' || kind === 'held';
  const pk = pilot ? 'yard-sign/' + (kind === 'pilot' ? 'run' : 'held') : itemRoutes[kind].key + '/public/' + id;
  const get = async (sk: string) => (await db.send(new GetItemCommand({ TableName: process.env.BRIDGE_NOTICE_TABLE,
    Key: { pk: { S: pk }, sk: { S: sk } }, ConsistentRead: true, ProjectionExpression: '#item', ExpressionAttributeNames: { '#item': 'item' } }))).Item?.item?.S;
  if (pilot) return get(id);
  return await get('item') || await get('prepared');
}

type Event = Pick<APIGatewayProxyEventV2, 'pathParameters' | 'queryStringParameters'>;
export async function openAction(event: Event, find = findItem, form = readActionCall) {
  const path = event.pathParameters ?? {};
  const target = verifiedTarget(path.kind, path.id, path.token);
  if (!target) return { statusCode: 404, headers, body: 'This Action Call link is invalid.' };

  try {
    const item = await find(target);
    if (item && !/^\d+$/.test(item)) throw Error('Invalid linked item');
    const result = item && await form(process.env.MONDAY_API_TOKEN!, item);
    if (result && result.state === 'ready') return { statusCode: 303, headers: { ...headers, Location: result.url } };
    if (result && result.state === 'archived') return { statusCode: 410, headers, body: 'This call has been archived or removed.' };
  } catch {
    // Do not log bearer links, provider credentials or caller data.
    console.warn('Could not read the Action Call destination');
  }

  const raw = event.queryStringParameters?.wait ?? '0';
  const attempt = /^\d{1,2}$/.test(raw) ? Number(raw) : 10;
  const refresh = attempt < 10 ? '<meta http-equiv="refresh" content="2;url=?wait=' + (attempt + 1) + '">' : '';
  const message = refresh ? 'Opening this call’s form as soon as it is ready…' : 'The form is taking longer than usual. <a href="?wait=0">Try again</a>.';
  return { statusCode: 200, headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8' },
    body: '<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1">' +
      '<meta charset="utf-8"><title>Action Call</title>' + refresh + '</head><body><p>' + message + '</p></body></html>' };
}

export const handler = (event: Event) => openAction(event);
