import { SQSEvent, SQSBatchResponse, SQSBatchItemFailure } from 'aws-lambda';
import {
  NormalizedEvent,
  CallRecord,
  CallQueueConfig,
  SpecialNumberConfig,
  CallStatus,
  RouteKind,
  EVENT_RANKS,
  mapEventToStatus,
  needsVerifiedOutcome,
  verifiedOutcomeRank,
  VerifiedQueueOutcome,
  loadConfig,
  Config,
} from './types';
import { queueWithoutPostcardAttribution } from './postcards';
import { createMondayItem, updateLiveMainItem, updateMondayItemStatus, getMondayItemUrl, MondayItemInput, QUEUE_LABELS, STATUS_LABELS } from './monday';
import { getSupabaseClient, SupabaseClientType } from './supabase';
import { actionLink } from './action-call-link';
import { postSlackMessage, formatNewCallMessage, formatStatusUpdateMessage } from './slack';
import { liveMainBridge, mightBeBridged, deferNotice } from './bridge-notices';
import { holdPrivateNotice } from './yard-sign-store';
import { configuredTrackedLandings, mainItemRoutes, trackedQueues } from './tracked-queues';
import { nativeCustomer, nativeCustomerRoutes, NativeQueueCatalog } from './native-customer';
import { deliverNativeOnce, nativeDeliveryStore, NativeDeliveryStore } from './native-delivery';
import { applyEarlyPostcard, isTrackedItemJob, openTrackedItem, TrackedItemJob, trackedItemReceipt } from './tracked-queue-item';
import { observePostcardRing } from './live-postcards';
import { turnBulbOff } from './lifx';

// ===================
// Dependencies for Testing
// ===================
export interface ProcessorDependencies {
  config: Config;
  supabase: SupabaseClientType;
  mondayCreate: (input: MondayItemInput) => Promise<string>;
  mondayUpdateStatus: (itemId: string, status: keyof typeof STATUS_LABELS, queue?: keyof typeof QUEUE_LABELS) => Promise<void>;
  slackPost: (channel: string, text: string, threadTs?: string) => Promise<{ ok: boolean; ts?: string }>;
  lifxOff: () => Promise<void>;
  now: () => number;
  nativeDelivery?: NativeDeliveryStore;
  nativeQueues?: NativeQueueCatalog;
}

// ===================
// Supabase Operations
// ===================
async function getCallRecord(
  supabase: SupabaseClientType,
  callId: string
): Promise<CallRecord | undefined> {
  const { data, error } = await supabase
    .from('rb_calls')
    .select('*')
    .eq('call_id', callId)
    .single();

  if (error && error.code !== 'PGRST116') {
    // PGRST116 = no rows returned
    throw error;
  }

  if (!data) return undefined;

  // Map from Supabase row to CallRecord
  return {
    call_id: data.call_id,
    created_at_ms: data.created_at_ms || 0,
    last_event_ts_ms: data.last_event_ts_ms || 0,
    last_processed_event_ts_ms: data.last_event_ts_ms || 0,
    last_processed_rank: data.last_event_rank || 0,
    status: data.status as CallStatus,
    caller_phone_e164: data.caller_phone_e164 || undefined,
    caller_name: data.caller_name || undefined,
    main_queue_ext: data.forwarded_by_extension_number || undefined,
    main_queue_name: data.forwarded_by_name || undefined,
    overflowed: false, // TODO: Track in DB
    route_kind_current: (data.route_kind as RouteKind) || 'UNKNOWN',
    answered_by_name: undefined, // TODO: Add to schema
    monday_item_id: data.monday_item_id || undefined,
    slack_parent_ts: data.slack_parent_ts || undefined,
  };
}

async function getQueueConfig(
  supabase: SupabaseClientType,
  queueExt: string
): Promise<CallQueueConfig | undefined> {
  const { data, error } = await supabase
    .from('rb_call_queues')
    .select('*')
    .eq('queue_ext', queueExt)
    .single();

  if (error && error.code !== 'PGRST116') {
    throw error;
  }

  return data as CallQueueConfig | undefined;
}

async function getSpecialNumber(
  supabase: SupabaseClientType,
  phoneE164: string
): Promise<SpecialNumberConfig | undefined> {
  const { data, error } = await supabase
    .from('rb_special_numbers')
    .select('*')
    .eq('phone_e164', phoneE164)
    .single();

  if (error && error.code !== 'PGRST116') {
    throw error;
  }

  return data as SpecialNumberConfig | undefined;
}

// ===================
// Classification Logic
// ===================
interface ClassificationResult {
  routeKind: RouteKind;
  queueConfig?: CallQueueConfig;
  specialNumber?: SpecialNumberConfig;
}

async function classifyEvent(
  supabase: SupabaseClientType,
  event: NormalizedEvent
): Promise<ClassificationResult> {
  // 1. Check for answering service (callee is PSTN and in SpecialNumbers)
  if (event.callee_extension_type === 'pstn' && event.callee_phone_e164) {
    const specialNumber = await getSpecialNumber(supabase, event.callee_phone_e164);
    if (specialNumber?.enabled && specialNumber.kind === 'ANSWERING_SERVICE') {
      return { routeKind: 'ANSWERING_SERVICE', specialNumber };
    }
  }

  // 2. Check for queue route (forwarded_by is callQueue)
  if (event.forwarded_by_extension_type === 'callQueue' && event.forwarded_by_extension_number) {
    const queueConfig = await getQueueConfig(supabase, event.forwarded_by_extension_number);
    if (queueConfig?.enabled) {
      return {
        routeKind: queueConfig.route_kind as RouteKind,
        queueConfig,
      };
    }
    return { routeKind: 'UNKNOWN' };
  }

  // 3. Check for user direct
  if (event.callee_extension_type === 'user') {
    return { routeKind: 'USER_DIRECT' };
  }

  return { routeKind: 'UNKNOWN' };
}

// ===================
// State Machine Guards
// ===================
function shouldApplyEvent(
  event: NormalizedEvent,
  existingCall?: CallRecord
): boolean {
  if (!existingCall) {
    return true; // New call, always apply
  }

  const eventRank = EVENT_RANKS[event.event_type] || 0;
  const lastTs = existingCall.last_processed_event_ts_ms || 0;
  const lastRank = existingCall.last_processed_rank || 0;

  // Apply if: newer timestamp OR (same timestamp AND higher rank)
  return (
    event.event_ts_ms > lastTs ||
    (event.event_ts_ms === lastTs && eventRank > lastRank)
  );
}

// ===================
// Build Call Record Update
// ===================
interface CallUpdate {
  status: string;
  caller_phone_e164?: string;
  caller_name?: string;
  callee_extension_type?: string;
  callee_extension_number?: string;
  callee_name?: string;
  forwarded_by_extension_type?: string;
  forwarded_by_extension_number?: string;
  forwarded_by_name?: string;
  route_kind?: string;
  monday_item_id?: string;
  slack_parent_ts?: string;
  last_event_id?: string;
  last_event_ts_ms?: number;
  last_event_rank?: number;
  created_at_ms?: number;
  updated_at_ms?: number;
}

function buildCallUpdate(
  event: NormalizedEvent,
  classification: ClassificationResult,
  existingCall: CallRecord | undefined,
  now: number,
  newStatus: CallStatus
): CallUpdate {
  const eventRank = EVENT_RANKS[event.event_type] || 0;

  const update: CallUpdate = {
    status: newStatus,
    last_event_ts_ms: event.event_ts_ms,
    last_event_rank: eventRank,
    updated_at_ms: now,
  };

  // Initialize new call
  if (!existingCall) {
    update.created_at_ms = now;
    update.caller_phone_e164 = event.caller_phone_e164;
    update.caller_name = event.caller_name;
    update.callee_extension_type = event.callee_extension_type;
    update.callee_extension_number = event.callee_extension_number;
    update.callee_name = event.callee_name;
    update.forwarded_by_extension_type = event.forwarded_by_extension_type;
    update.forwarded_by_extension_number = event.forwarded_by_extension_number;
    update.forwarded_by_name = event.forwarded_by_name;
    update.route_kind = classification.routeKind;
  }

  return update;
}

// ===================
// Save Call Record
// ===================
async function saveCallRecord(
  supabase: SupabaseClientType,
  callId: string,
  update: CallUpdate,
  existingCall?: CallRecord
): Promise<CallRecord> {
  if (!existingCall) {
    // Insert new record
    const { error } = await supabase
      .from('rb_calls')
      .insert({ call_id: callId, ...update });

    if (error) throw error;

    return {
      call_id: callId,
      created_at_ms: update.created_at_ms || 0,
      last_event_ts_ms: update.last_event_ts_ms || 0,
      last_processed_event_ts_ms: update.last_event_ts_ms || 0,
      last_processed_rank: update.last_event_rank || 0,
      status: update.status as CallStatus,
      caller_phone_e164: update.caller_phone_e164,
      caller_name: update.caller_name,
      overflowed: false,
      route_kind_current: (update.route_kind as RouteKind) || 'UNKNOWN',
      monday_item_id: update.monday_item_id,
      slack_parent_ts: update.slack_parent_ts,
    };
  }

  // Update existing record
  const { error } = await supabase
    .from('rb_calls')
    .update(update)
    .eq('call_id', callId);

  if (error) throw error;

  return {
    ...existingCall,
    status: update.status as CallStatus,
    last_event_ts_ms: update.last_event_ts_ms || existingCall.last_event_ts_ms,
    last_processed_event_ts_ms: update.last_event_ts_ms || existingCall.last_processed_event_ts_ms,
    last_processed_rank: update.last_event_rank || existingCall.last_processed_rank,
    monday_item_id: update.monday_item_id || existingCall.monday_item_id,
    slack_parent_ts: update.slack_parent_ts || existingCall.slack_parent_ts,
  };
}

// ===================
// Map RouteKind to Monday Queue Label
// ===================
function routeKindToQueueLabel(routeKind: RouteKind): keyof typeof QUEUE_LABELS | undefined {
  switch (routeKind) {
    case 'MAIN':
      return 'MAIN';
    case 'OVERFLOW':
      return 'OVERFLOW';
    case 'ANSWERING_SERVICE':
      return 'ANSWERING_SERVICE';
    default:
      return undefined;
  }
}

// ===================
// Map CallStatus to Monday Status Label
// ===================
function callStatusToMondayLabel(status: CallStatus): keyof typeof STATUS_LABELS | undefined {
  switch (status) {
    case 'RINGING':
      return 'RINGING';
    case 'ANSWERED':
      return 'ANSWERED';
    case 'MISSED':
      return 'MISSED';
    case 'ENDED':
      return 'ENDED';
    default:
      return undefined;
  }
}

// ===================
// Process Single Event
// ===================
async function processEvent(
  deps: ProcessorDependencies,
  event: NormalizedEvent
): Promise<void> {
  const { config, supabase, mondayCreate, mondayUpdateStatus, slackPost, now } = deps;
  const callId = event.call_id;
  const eventType = event.event_type;

  const nativeQueues = deps.nativeQueues || trackedQueues;
  const identity = nativeCustomer(event, nativeQueues);

  const postcard = await observePostcardRing(event);
  if (postcard) await applyEarlyPostcard(postcard.parent);
  const existingCall = await getCallRecord(supabase, callId);
  const ownedNative = (existingCall?.monday_item_id || existingCall?.slack_parent_ts) && nativeCustomerRoutes(nativeQueues)
    .map(route => nativeQueues[route]).find(q => q.extension === existingCall?.main_queue_ext);
  if (identity?.kind === 'skip' && !ownedNative) {
    console.log(JSON.stringify({ metric: 'native_customer_skipped', call_id: callId, reason: identity.reason }));
    return;
  }
  const native = identity?.kind === 'customer' ? nativeQueues[identity.route] : ownedNative || undefined;

  const queue = native?.extension ?? existingCall?.main_queue_ext ?? event.forwarded_by_extension_number;
  const protectedQueue = needsVerifiedOutcome(queue);
  if (existingCall?.last_processed_rank === verifiedOutcomeRank || !shouldApplyEvent(event, existingCall)) {
    console.log(`Skipping ${eventType} for ${callId}: out-of-order or duplicate`);
    return;
  }

  let classification = await classifyEvent(supabase, event);
  if (native && !classification.queueConfig) {
    const queueConfig = await getQueueConfig(supabase, native.extension);
    if (queueConfig?.enabled) classification = { routeKind: queueConfig.route_kind as RouteKind, queueConfig };
  }
  const mainLanding = !!event.callee_phone_e164 && [process.env.FIRST_NUMBER_LANDING, process.env.MENU_LANDING].includes(event.callee_phone_e164);
  const live = !native && (mainLanding || classification.routeKind === 'OVERFLOW' || classification.routeKind === 'ANSWERING_SERVICE' ||
      (classification.routeKind === 'MAIN' && eventType === 'phone.callee_answered')) &&
    (eventType === 'phone.callee_ringing' || eventType === 'phone.callee_answered') &&
    await liveMainBridge(event);
  if (live && !existingCall?.monday_item_id) {
    const answered = eventType === 'phone.callee_answered' && (event.callee_extension_type === 'user' || classification.routeKind === 'ANSWERING_SERVICE');
    const overflow = classification.routeKind === 'OVERFLOW' || classification.routeKind === 'ANSWERING_SERVICE';
    if (answered || overflow) {
      const receipt = await trackedItemReceipt(live.parent, live.route);
      if (receipt) await updateLiveMainItem(config.mondayApiToken, receipt.item, mainItemRoutes[live.route].name, answered, overflow);
    }
  }
  const previousStatus = existingCall?.status;
  // Member misses and hangups are provisional. Keep an answer sticky through overflow.
  const newStatus = protectedQueue
    ? (eventType === 'phone.callee_answered' || previousStatus === 'ANSWERED' ? 'ANSWERED' : 'RINGING')
    : mapEventToStatus(eventType, previousStatus);
  const update = buildCallUpdate(event, classification, existingCall, now(), newStatus);
  if (native && identity?.kind === 'customer') {
    update.caller_phone_e164 = identity.phone;
    update.caller_name = identity.name;
    update.forwarded_by_extension_number = native.extension;
    update.forwarded_by_name = native.name;
  }
  if (protectedQueue) {
    if (!existingCall) update.created_at_ms = event.ringing_start_time_ms || event.event_ts_ms;
    update.last_event_id = event.event_id;
    if (!existingCall?.main_queue_ext) update.forwarded_by_extension_number = queue;
    if (classification.queueConfig) update.route_kind = classification.routeKind;
  }

  console.log(`${eventType} for ${callId}: ${previousStatus || 'NEW'} → ${newStatus} (route=${classification.routeKind})`);

  // Kick off LIFX turn-off the moment we know the call is leaving RINGING.
  // Fire in parallel with the Monday/Slack/save fan-out; drained at the end
  // of processEvent so Lambda doesn't freeze the in-flight fetch.
  // Note: if two MAIN-queue calls overlap, one ending will turn the bulb off
  // while the other is still ringing. Accepted tradeoff — the next ringing
  // event will re-light idempotently. Also ignores route_kind here so an
  // overflow'd call (route became OVERFLOW by the end) still turns off.
  const leavingRinging = previousStatus === 'RINGING' && newStatus !== 'RINGING';
  const lifxOffPromise: Promise<void> = leavingRinging
    ? deps.lifxOff().catch((err) => {
        console.error('LIFX off failed (non-blocking):', err);
      })
    : Promise.resolve();

  const isNewCall = !existingCall || (!!native && !existingCall.monday_item_id && !existingCall.slack_parent_ts &&
    ['phone.callee_ringing', 'phone.callee_answered'].includes(eventType));
  const queueLabel = routeKindToQueueLabel(classification.routeKind);
  const queueName = native?.name ?? (classification.queueConfig && queueWithoutPostcardAttribution(classification.queueConfig.name));

  // The early alert and its board item share one owner for this dedicated number.
  const bridgeOwnsAlert = !!live || mainLanding ||
    (!native && isNewCall && await holdPrivateNotice(event));

  const reviewNotice = !native && isNewCall && !!queueLabel && !bridgeOwnsAlert && await mightBeBridged(event);
  const landings = configuredTrackedLandings();
  const trackedLanding = !!event.callee_phone_e164 && landings.includes(event.callee_phone_e164);
  const possibleTrackedCall = reviewNotice &&
    await mightBeBridged(event, true);
  // The signed dial callback opens the tracked queue item. Zoom member events can
  // first identify the shared overflow queue, so wait for history to assign those.
  const holdItem = !!possibleTrackedCall || trackedLanding;
  if (reviewNotice) await deferNotice(event, holdItem);

  const nativeFirstDelivery = !!native && isNewCall && !!queueLabel && !bridgeOwnsAlert && !holdItem;
  if (nativeFirstDelivery) {
    const receipts = await deliverNativeOnce(deps.nativeDelivery || nativeDeliveryStore, {
      callId, route: native!.extension, caller: event.caller_phone_e164!, did: event.callee_phone_e164!,
    }, {
      monday: () => mondayCreate({ callerPhone: event.caller_phone_e164!, callerName: event.caller_name,
        incomingDateIso: new Date(event.event_ts_ms).toISOString(),
        callStatus: protectedQueue && newStatus === 'ANSWERED' ? 'ANSWERED' : 'RINGING',
        callQueue: queueLabel!, source: queueName, numberCalled: event.callee_phone_e164, zoomCallId: callId }),
      slack: async () => {
        // The original Zoom-call target works before the Monday receipt exists.
        const text = formatNewCallMessage(event.caller_phone_e164!, event.caller_name,
          queueName || classification.routeKind, classification.routeKind, undefined,
          actionLink({ kind: 'zoom', id: callId }));
        const result = await slackPost(config.slackChannelId, text);
        if (!result.ok || !result.ts) throw Error('Missing native Slack receipt');
        return result.ts;
      },
    });
    update.monday_item_id = receipts.monday;
    update.slack_parent_ts = receipts.slack;
  }

  if (!nativeFirstDelivery && isNewCall && queueLabel && !bridgeOwnsAlert && !holdItem) {
    try {
      const mondayItemId = await mondayCreate({
        callerPhone: event.caller_phone_e164 || 'Unknown',
        callerName: event.caller_name,
        incomingDateIso: new Date(event.event_ts_ms).toISOString(),
        callStatus: protectedQueue && newStatus === 'ANSWERED' ? 'ANSWERED' : 'RINGING',
        callQueue: queueLabel,
        source: queueName,
        ...(native ? { numberCalled: event.callee_phone_e164 } : {}),
        zoomCallId: callId,
      });
      update.monday_item_id = mondayItemId;
    } catch (error) {
      console.error('Monday item creation failed (non-blocking):', error);
    }
  } else if (!nativeFirstDelivery && existingCall?.monday_item_id) {
    const mondayStatus = callStatusToMondayLabel(newStatus as CallStatus);
    const statusChanged = previousStatus !== newStatus;
    const routeChanged = existingCall.route_kind_current !== classification.routeKind;
    const newQueueLabel = routeChanged ? queueLabel : undefined;

    if (mondayStatus && (statusChanged || (protectedQueue && newQueueLabel))) {
      try {
        await mondayUpdateStatus(existingCall.monday_item_id, mondayStatus, newQueueLabel);
      } catch (error) {
        console.error('Monday item update failed (non-blocking):', error);
      }
    }
  }

  const shouldPostSlack = queueLabel !== undefined;

  if (!nativeFirstDelivery && shouldPostSlack && isNewCall && !bridgeOwnsAlert && !reviewNotice && !trackedLanding) {
    try {
      const mondayUrl = update.monday_item_id ? getMondayItemUrl(update.monday_item_id) : undefined;
      const slackMessage = formatNewCallMessage(
        event.caller_phone_e164 || 'Unknown',
        event.caller_name,
        queueName || classification.routeKind,
        classification.routeKind,
        mondayUrl,
        actionLink(update.monday_item_id ? { kind: 'item', id: String(update.monday_item_id) } : { kind: 'zoom', id: callId })
      );
      const result = await slackPost(config.slackChannelId, slackMessage);
      if (result.ts) {
        update.slack_parent_ts = result.ts;
      }
    } catch (error) {
      console.error('Slack post failed (non-blocking):', error);
    }
  } else if (!nativeFirstDelivery && existingCall?.slack_parent_ts && previousStatus !== newStatus) {
    try {
      const slackMessage = formatStatusUpdateMessage(previousStatus, newStatus, {
        answeredBy: event.callee_name,
        duration: event.duration_sec,
        routeKind: classification.routeKind,
        queueName,
      });
      await slackPost(config.slackChannelId, slackMessage, existingCall.slack_parent_ts);
    } catch (error) {
      console.error('Slack reply failed (non-blocking):', error);
    }
  }

  await saveCallRecord(supabase, callId, update, existingCall);

  await lifxOffPromise;
}

// ===================
// Create Handler with Dependencies
// ===================
async function finishQueueCall(deps: ProcessorDependencies, outcome: VerifiedQueueOutcome) {
  const record = await getCallRecord(deps.supabase, outcome.call_id);
  if (!record || !needsVerifiedOutcome(record.main_queue_ext) || record.main_queue_ext !== outcome.queue ||
      record.monday_item_id !== outcome.item || record.last_processed_rank === verifiedOutcomeRank) return;
  if (!Number.isFinite(outcome.ended) || outcome.ended <= 0 || outcome.ended > deps.now() ||
      (outcome.status !== 'MISSED' && outcome.status !== 'ENDED')) throw Error('Invalid verified queue outcome');
  const status = record.status === 'ANSWERED' ? 'ENDED' : outcome.status;
  // A failed board write stays retryable. All writes for this call use the same FIFO group.
  await deps.mondayUpdateStatus(outcome.item, status);
  await saveCallRecord(deps.supabase, outcome.call_id, {
    status, last_event_rank: verifiedOutcomeRank,
    last_event_ts_ms: Math.max(record.last_event_ts_ms, outcome.ended), updated_at_ms: deps.now(),
  }, record);
  if (record.status === 'RINGING') await deps.lifxOff().catch(err => console.error('LIFX off failed', err));
  if (record.slack_parent_ts && record.status !== status) {
    const result = await deps.slackPost(deps.config.slackChannelId,
      formatStatusUpdateMessage(record.status, status), record.slack_parent_ts);
    if (!result.ok) console.error('Could not post final status for', outcome.call_id);
  }
}

export function createProcessorHandler(deps: ProcessorDependencies) {
  return async function handler(sqsEvent: SQSEvent): Promise<SQSBatchResponse> {
    const batchItemFailures: SQSBatchItemFailure[] = [];

    for (const record of sqsEvent.Records) {
      const startedAt = Date.now();
      try {
        const event = JSON.parse(record.body) as NormalizedEvent | VerifiedQueueOutcome | TrackedItemJob;
        if ('kind' in event && isTrackedItemJob(event)) {
          await openTrackedItem(event);
          continue;
        }
        if ('kind' in event && event.kind === 'verified-queue-outcome') {
          await finishQueueCall(deps, event);
          continue;
        }
        if (!('event_type' in event)) throw Error('Unknown call event');
        await processEvent(deps, event);
        // One line per event so Logs Insights can measure Slack latency (see AGENTS.md).
        console.log(JSON.stringify({
          metric: 'processed',
          event_type: event.event_type,
          call_id: event.call_id,
          queue_wait_ms: startedAt - Number(record.attributes.SentTimestamp),
          process_ms: Date.now() - startedAt,
          receive_count: Number(record.attributes.ApproximateReceiveCount),
        }));
      } catch (error) {
        console.error('Failed to process record:', record.messageId, error);
        batchItemFailures.push({ itemIdentifier: record.messageId });
      }
    }

    return { batchItemFailures };
  };
}

// ===================
// Default Handler (Lambda Entry Point)
// ===================
let defaultHandler: ReturnType<typeof createProcessorHandler> | undefined;
function productionHandler() {
  if (defaultHandler) return defaultHandler;
  const config = loadConfig();
  const supabase = getSupabaseClient();
  return defaultHandler = createProcessorHandler({
  config,
  supabase,
  mondayCreate: (input) => createMondayItem(config.mondayApiToken, input),
  mondayUpdateStatus: (itemId, status, queue) => updateMondayItemStatus(config.mondayApiToken, itemId, status, queue),
  slackPost: (channel, text, threadTs) =>
    postSlackMessage(config.slackBotToken, { channel, text, thread_ts: threadTs, unfurl_links: false }),
  lifxOff: () =>
    config.lifxToken ? turnBulbOff(config.lifxToken, config.lifxBulbLabel) : Promise.resolve(),
  now: () => Date.now(),
  });
}
// Importing the dependency-injected processor must never initialize production clients.
export const handler = (event: SQSEvent) => productionHandler()(event);
