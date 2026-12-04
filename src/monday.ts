import { isPostcardNumber } from './postcards';

// ===================
// Monday.com API Client
// ===================

// Board: 18393063747 (Incoming Calls)
// Column IDs:
//   name              - Item name (caller phone)
//   phone_mkyxe5hs    - Caller Phone
//   date_mkyxac2p     - Incoming Date & Time
//   status            - Call Status (0=RINGING, 1=ANSWERED, 2=MISSED, 4=ENDED)
//   color_mkz5s61c    - Call Queue (3=MAIN, 0=OVERFLOW, 2=ANSWERING SERVICE)
//   text_mkyxbg9c     - Source (from call)
//   phone_mkyxcxzk    - Number Called
//   text_mkyxh5fw     - Zoom Call ID

export const MONDAY_BOARD_ID = '18393063747';
export const MONDAY_WORKSPACE = 'roofbuddy';

export function getMondayItemUrl(itemId: string, workspace = MONDAY_WORKSPACE): string {
  return `https://${workspace}.monday.com/boards/${MONDAY_BOARD_ID}/pulses/${itemId}`;
}

export const MONDAY_COLUMNS = {
  CALLER_PHONE: 'phone_mkyxe5hs',
  INCOMING_DATE: 'date_mkyxac2p',
  CALL_STATUS: 'status',
  ACTION_CALL: 'link_mkyzpy9v',
  CALL_QUEUE: 'color_mkz5s61c',
  SOURCE: 'text_mkyxbg9c',
  NUMBER_CALLED: 'phone_mkyxcxzk',
  ZOOM_CALL_ID: 'text_mkyxh5fw',
  // Call analytics columns
  WAIT_TIME: 'numeric_mm02wdcz',
  TALK_TIME: 'numeric_mm02tc86',
  ANSWERED_BY: 'text_mm02rp36',
  AGENTS_RANG: 'numeric_mm023pqc',
  IS_OVERFLOW: 'boolean_mm021z5b',
} as const;

// Status column label indices (from Monday board)
export const STATUS_LABELS = {
  RINGING: '0',
  ANSWERED: '1',
  MISSED: '2',
  IN_PROGRESS: '3',
  ENDED: '4',
  WEB: '6',
} as const;

// Call Queue (color) column label indices
export const QUEUE_LABELS = {
  POSTCARD: '7',
  MAIN: '3',
  OVERFLOW: '0',
  ANSWERING_SERVICE: '2',
} as const;

export interface MondayItemInput {
  callerPhone: string;
  callerName?: string;
  incomingDateIso: string;
  callStatus: keyof typeof STATUS_LABELS;
  callQueue?: keyof typeof QUEUE_LABELS;
  source?: string;
  numberCalled?: string;
  zoomCallId: string;
}

interface MondayCreateResponse {
  data?: {
    create_item?: {
      id: string;
    };
  };
  errors?: Array<{ message: string }>;
}

interface MondayUpdateResponse {
  data?: {
    change_multiple_column_values?: {
      id: string;
    };
  };
  errors?: Array<{ message: string }>;
}

async function changeMultipleColumnValues(
  apiToken: string,
  itemId: string,
  columnValues: Record<string, unknown>
): Promise<void> {
  const query = `
    mutation UpdateItem($boardId: ID!, $itemId: ID!, $columnValues: JSON!) {
      change_multiple_column_values(board_id: $boardId, item_id: $itemId, column_values: $columnValues) {
        id
      }
    }
  `;

  const response = await fetch('https://api.monday.com/v2', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: apiToken,
    },
    body: JSON.stringify({
      query,
      variables: {
        boardId: MONDAY_BOARD_ID,
        itemId,
        columnValues: JSON.stringify(columnValues),
      },
    }),
  });

  if (!response.ok) {
    throw new Error(`Monday API error: ${response.status} ${response.statusText}`);
  }

  const result = (await response.json()) as MondayUpdateResponse;

  if (result.errors?.length) {
    throw new Error(`Monday GraphQL error: ${result.errors.map((e) => e.message).join(', ')}`);
  }
}

async function readRoutingValues(apiToken: string, itemId: string) {
  const query = 'query($id:ID!, $cols:[String!]!){items(ids:[$id]){board{id} column_values(ids:$cols){id text}}}';
  const response = await fetch('https://api.monday.com/v2', { method: 'POST', headers: {
    'Content-Type': 'application/json', Authorization: apiToken }, body: JSON.stringify({ query,
    variables: { id: itemId, cols: [MONDAY_COLUMNS.NUMBER_CALLED, MONDAY_COLUMNS.ZOOM_CALL_ID, MONDAY_COLUMNS.CALL_QUEUE, MONDAY_COLUMNS.SOURCE, MONDAY_COLUMNS.CALL_STATUS] } }) });
  if (!response.ok) throw Error('Could not verify the incoming call item');
  const result = await response.json() as { errors?: unknown[]; data?: { items: { board: { id: string };
    column_values: { id: string; text: string | null }[] }[] } };
  const item = result.data?.items[0];
  const value = (key: string) => item?.column_values.find(v => v.id === key);
  if (result.errors?.length || item?.board.id !== MONDAY_BOARD_ID || !value(MONDAY_COLUMNS.ZOOM_CALL_ID) ||
      !value(MONDAY_COLUMNS.NUMBER_CALLED)) throw Error('Cannot verify routing on the existing item');
  return { zoomId: value(MONDAY_COLUMNS.ZOOM_CALL_ID)?.text, number: value(MONDAY_COLUMNS.NUMBER_CALLED)?.text,
    queue: value(MONDAY_COLUMNS.CALL_QUEUE)?.text, source: value(MONDAY_COLUMNS.SOURCE)?.text, status: value(MONDAY_COLUMNS.CALL_STATUS)?.text };
}

export async function isIncomingItemArchived(apiToken: string, itemId: string): Promise<boolean> {
  const query = 'query($id:ID!){items(ids:[$id],exclude_nonactive:false){id state board{id}}}';
  const response = await fetch('https://api.monday.com/v2', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: apiToken },
    body: JSON.stringify({ query, variables: { id: itemId } }),
  });
  if (!response.ok) throw Error('Could not read incoming item state');
  const result = await response.json() as { errors?: unknown[]; data?: {
    items?: { id: string; state: string; board: { id: string } }[] } };
  const item = result.data?.items?.[0];
  if (result.errors?.length || item?.id !== itemId || item.board?.id !== MONDAY_BOARD_ID ||
      !['active', 'archived'].includes(item.state)) throw Error('Cannot verify incoming item state');
  return item.state === 'archived';
}

// SuperForm creates a unique instance for each board item. Read the link the app actually issued.
export async function readActionCall(token: string, id: string): Promise<{ state: 'ready'; url: string } | { state: 'pending' | 'archived' }> {
  const query = 'query($id:ID!, $col:String!){items(ids:[$id],exclude_nonactive:false){id state board{id} column_values(ids:[$col]){... on LinkValue{url}}}}';
  const response = await fetch('https://api.monday.com/v2', { method: 'POST', signal: AbortSignal.timeout(4000),
    headers: { Authorization: token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables: { id, col: MONDAY_COLUMNS.ACTION_CALL } }) });
  if (!response.ok) throw Error('Could not check Action Call: HTTP ' + response.status);
  const result = await response.json() as { errors?: unknown[]; data?: { items: {
    id: string; state: string; board: { id: string }; column_values: { url?: string | null }[] }[] } };
  const item = result.data?.items[0];
  if (result.errors?.length || item?.id !== id || item.board.id !== MONDAY_BOARD_ID) throw Error('Could not verify Action Call item');
  if (item.state === 'archived' || item.state === 'deleted') return { state: 'archived' };
  const raw = item.column_values[0]?.url;
  if (!raw) return { state: 'pending' };
  const url = new URL(raw);
  if (url.origin !== 'https://superform.spot-nik.com' || url.username || url.password ||
      !/^\/instance\/[\w-]+\/?$/.test(url.pathname)) throw Error('Unexpected Action Call destination');
  return { state: 'ready', url: url.href };
}

export async function actionCallState(token: string, id: string) {
  return (await readActionCall(token, id)).state;
}

export async function ensureNumberCalled(apiToken: string, itemId: string, zoomId: string, number: string) {
  const routing = await readRoutingValues(apiToken, itemId);
  if (routing.zoomId !== zoomId) throw Error('Cannot verify number called on the existing item');
  const current = routing.number?.replace(/\D/g, '');
  const changes: Record<string, unknown> = {};
  if (current) {
    if (current !== number.slice(1) && !(number.startsWith('+1') && current === number.slice(2))) {
      throw Error('Different public number already stored on this item');
    }
  } else {
    changes[MONDAY_COLUMNS.NUMBER_CALLED] = { phone: number, countryShortName: 'US' };
  }
  if (isPostcardNumber(number)) {
    if (routing.queue !== '111') changes[MONDAY_COLUMNS.CALL_QUEUE] = { label: '111' };
    if (routing.source !== '111') changes[MONDAY_COLUMNS.SOURCE] = '111';
  }
  if (Object.keys(changes).length) await changeMultipleColumnValues(apiToken, itemId, changes);
}

export async function finishTrackedQueueItem(token: string, item: string, zoomId: string, number: string,
  source: string, status: 'MISSED' | 'ENDED', overflow: boolean, initialSource = source) {
  const before = await readRoutingValues(token, item);
  const called = (before.number || '').replace(/\D/g, '');
  if (!/^\d+$/.test(zoomId) || (before.zoomId && before.zoomId !== zoomId) ||
      (before.source !== source && before.source !== initialSource) ||
      (called && ![number.slice(1), number.slice(2)].includes(called))) {
    throw Error('Cannot verify public tracked queue board item');
  }
  await changeMultipleColumnValues(token, item, { [MONDAY_COLUMNS.ZOOM_CALL_ID]: zoomId,
    [MONDAY_COLUMNS.NUMBER_CALLED]: { phone: number, countryShortName: 'US' }, [MONDAY_COLUMNS.SOURCE]: source,
    ...(!before.status || ['RINGING', 'ANSWERED', 'MISSED', 'ENDED'].includes(before.status) ? { [MONDAY_COLUMNS.CALL_STATUS]: { label: status } } : {}),
    [MONDAY_COLUMNS.CALL_QUEUE]: { label: isPostcardNumber(number) ? '111' : overflow ? 'OVERFLOW' : 'MAIN' } });
}

export async function updateLiveMainItem(token: string, item: string, source: string, answered: boolean, overflow: boolean) {
  if (!answered && !overflow) return;
  if (await isIncomingItemArchived(token, item)) return;
  const routing = await readRoutingValues(token, item);
  if (routing.zoomId || (routing.source !== source && !(source === 'Main' && routing.source === '111'))) return;
  const changes: Record<string, unknown> = {};
  if (answered && routing.status === 'RINGING') changes[MONDAY_COLUMNS.CALL_STATUS] = { label: 'ANSWERED' };
  if (overflow && routing.queue === 'MAIN') changes[MONDAY_COLUMNS.CALL_QUEUE] = { label: 'OVERFLOW' };
  if (Object.keys(changes).length) await changeMultipleColumnValues(token, item, changes);
}

export async function labelRingingPostcard(token: string, item: string): Promise<boolean> {
  if (await isIncomingItemArchived(token, item)) return false;
  const routing = await readRoutingValues(token, item);
  if (routing.zoomId || !['Main', '111'].includes(routing.source || '')) return false;
  if (routing.queue !== '111' || routing.source !== '111') {
    await changeMultipleColumnValues(token, item, { [MONDAY_COLUMNS.CALL_QUEUE]: { label: '111' }, [MONDAY_COLUMNS.SOURCE]: '111' });
  }
  return true;
}

export async function linkPrivateYardSignItem(token: string, itemId: string, zoomId: string,
  status: 'MISSED' | 'ENDED', overflow: boolean) {
  const before = await readRoutingValues(token, itemId);
  if (!/^\d+$/.test(zoomId) || (before.zoomId && before.zoomId !== zoomId) ||
      before.source !== 'Yard Sign' || !['18057931506', '8057931506'].includes((before.number || '').replace(/\D/g, ''))) {
    throw Error('Conflicting private Yard Sign item');
  }
  await changeMultipleColumnValues(token, itemId, {
    [MONDAY_COLUMNS.ZOOM_CALL_ID]: zoomId,
    [MONDAY_COLUMNS.CALL_STATUS]: { label: status },
    [MONDAY_COLUMNS.CALL_QUEUE]: { label: overflow ? 'OVERFLOW' : 'MAIN' },
  });
}

export async function updateMondayItemStatus(
  apiToken: string,
  itemId: string,
  status: keyof typeof STATUS_LABELS,
  queue?: keyof typeof QUEUE_LABELS
): Promise<void> {
  const columnValues: Record<string, unknown> = {
    [MONDAY_COLUMNS.CALL_STATUS]: { index: parseInt(STATUS_LABELS[status], 10) },
  };

  if (queue) {
    const before = await readRoutingValues(apiToken, itemId);
    columnValues[MONDAY_COLUMNS.CALL_QUEUE] = isPostcardNumber(before.number)
      ? { label: '111' } : { index: parseInt(QUEUE_LABELS[queue], 10) };
  }

  await changeMultipleColumnValues(apiToken, itemId, columnValues);
  // A late overflow event can race with linking the verified public number.
  // Recheck after the status mutation so either ordering preserves the campaign.
  if (queue) {
    const routing = await readRoutingValues(apiToken, itemId);
    if (routing.zoomId && isPostcardNumber(routing.number) && routing.queue !== '111') {
      await changeMultipleColumnValues(apiToken, itemId, { [MONDAY_COLUMNS.CALL_QUEUE]: { label: '111' } });
    }
  }
}

export async function createMondayItem(
  apiToken: string,
  input: MondayItemInput,
  privateParent?: string
): Promise<string> {
  if (privateParent && (!/^CA[0-9a-f]{32}$/i.test(privateParent) || input.zoomCallId)) {
    throw Error('Invalid provisional call identity');
  }
  if (!privateParent && !input.zoomCallId) throw Error('Missing Zoom call identity');
  const itemName = input.callerPhone;

  // Build column values JSON
  const columnValues: Record<string, unknown> = {
    ...(!privateParent || /^\+[1-9]\d{7,14}$/.test(input.callerPhone) ? {
      [MONDAY_COLUMNS.CALLER_PHONE]: { phone: input.callerPhone, countryShortName: 'US' },
    } : {}),
    [MONDAY_COLUMNS.INCOMING_DATE]: { date: input.incomingDateIso.split('T')[0], time: input.incomingDateIso.split('T')[1]?.substring(0, 8) },
    [MONDAY_COLUMNS.CALL_STATUS]: { index: parseInt(STATUS_LABELS[input.callStatus], 10) },
    ...(input.zoomCallId ? { [MONDAY_COLUMNS.ZOOM_CALL_ID]: input.zoomCallId } : {}),
  };

  if (input.callQueue) columnValues[MONDAY_COLUMNS.CALL_QUEUE] = { index: parseInt(QUEUE_LABELS[input.callQueue], 10) };

  if (input.source) {
    columnValues[MONDAY_COLUMNS.SOURCE] = input.source;
  }

  if (input.numberCalled) {
    columnValues[MONDAY_COLUMNS.NUMBER_CALLED] = { phone: input.numberCalled, countryShortName: 'US' };
  }

  const query = `
    mutation CreateItem($boardId: ID!, $itemName: String!, $columnValues: JSON!) {
      create_item(board_id: $boardId, item_name: $itemName, column_values: $columnValues) {
        id
      }
    }
  `;

  const response = await fetch('https://api.monday.com/v2', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: apiToken,
      'Idempotency-Key': 'incoming-' + MONDAY_BOARD_ID + '-' + (privateParent || input.zoomCallId),
    },
    body: JSON.stringify({
      query,
      variables: {
        boardId: MONDAY_BOARD_ID,
        itemName,
        columnValues: JSON.stringify(columnValues),
      },
    }),
  });

  if (!response.ok) {
    throw new Error(`Monday API error: ${response.status} ${response.statusText}`);
  }

  const result = (await response.json()) as MondayCreateResponse;

  if (result.errors?.length) {
    throw new Error(`Monday GraphQL error: ${result.errors.map((e) => e.message).join(', ')}`);
  }

  const itemId = result.data?.create_item?.id;
  if (!itemId) {
    throw new Error('Monday API did not return item ID');
  }

  return itemId;
}

// ===================
// Call Summary Types
// ===================

export interface CallSummary {
  waitSecs: number;
  talkSecs: number;
  answeredBy?: string;
  agentsRang: number;
  isOverflow: boolean;
  // Terminal status to stamp on the board now that the call is fully completed.
  // Needed because Zoom's per-extension events can disagree with the truth
  // (e.g. overflow answered by an external cell shows as MISSED).
  finalStatus: keyof typeof STATUS_LABELS;
}

export async function updateMondayCallSummary(
  apiToken: string,
  itemId: string,
  summary: CallSummary
): Promise<void> {
  const columnValues: Record<string, unknown> = {
    [MONDAY_COLUMNS.WAIT_TIME]: String(summary.waitSecs),
    [MONDAY_COLUMNS.TALK_TIME]: String(summary.talkSecs),
    [MONDAY_COLUMNS.AGENTS_RANG]: String(summary.agentsRang),
    [MONDAY_COLUMNS.IS_OVERFLOW]: { checked: summary.isOverflow },
    [MONDAY_COLUMNS.CALL_STATUS]: { index: parseInt(STATUS_LABELS[summary.finalStatus], 10) },
  };

  if (summary.answeredBy) {
    columnValues[MONDAY_COLUMNS.ANSWERED_BY] = summary.answeredBy;
  }

  await changeMultipleColumnValues(apiToken, itemId, columnValues);
}

export async function itemForZoomCall(token: string, call: string): Promise<string | undefined> {
  const col = MONDAY_COLUMNS.ZOOM_CALL_ID;
  const query = 'query($b:ID!, $col:String!, $v:String!){items_page_by_column_values(board_id:$b,limit:2,' +
    'columns:[{column_id:$col,column_values:[$v]}]){cursor items{id}}}';
  const response = await fetch('https://api.monday.com/v2', { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12000),
    headers: { authorization: token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables: { b: MONDAY_BOARD_ID, col, v: call } }) });
  if (!response.ok) throw Error('Could not check Zoom call item: HTTP ' + response.status);
  const result = await response.json() as { data?: { items_page_by_column_values?: { items: { id: string }[]; cursor?: string | null } }; errors?: unknown[] };
  const page = result.data?.items_page_by_column_values;
  if (result.errors?.length || !Array.isArray(page?.items)) throw Error('Monday lookup failed');
  if (page.cursor || page.items.length > 1) throw Error('Multiple Monday items may own this Zoom call');
  return page.items[0]?.id;
}
