// ===================
// Slack API Client
// ===================

export interface SlackPostResult {
  ok: boolean;
  ts?: string; // Thread timestamp for replies
  channel?: string;
  error?: string;
}

export interface SlackMessagePayload {
  channel: string;
  text: string;
  thread_ts?: string; // For thread replies
  unfurl_links?: boolean;
  metadata?: { event_type: string; event_payload: Record<string, string> };
}

export async function postSlackMessage(
  botToken: string,
  payload: SlackMessagePayload
): Promise<SlackPostResult> {
  return sendSlackMessage('chat.postMessage', botToken, payload);
}

export async function updateSlackMessage(botToken: string, channel: string, ts: string, text: string): Promise<SlackPostResult> {
  return sendSlackMessage('chat.update', botToken, { channel, ts, text });
}

async function sendSlackMessage(method: 'chat.postMessage' | 'chat.update', botToken: string,
  payload: SlackMessagePayload & { ts?: string }): Promise<SlackPostResult> {
  const response = await fetch('https://slack.com/api/' + method, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${botToken}`,
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    throw new Error(`Slack API error: ${response.status} ${response.statusText}`);
  }

  const result = (await response.json()) as SlackPostResult;
  return {
    ok: result.ok,
    ts: result.ts,
    channel: result.channel,
    error: result.error,
  };
}

// ===================
// Message Formatters
// ===================

export function formatNewCallMessage(
  callerPhone: string,
  callerName: string | undefined,
  queueName: string,
  routeKind: string,
  mondayItemUrl?: string,
  actionCallUrl?: string
): string {
  const caller = callerName ? `${callerName} (${callerPhone})` : callerPhone;
  const emoji = (routeKind === 'MAIN' || routeKind === 'MAIN MENU') ? ':phone:' : routeKind === 'OVERFLOW' ? ':warning:' : ':telephone_receiver:';
  let message = `${emoji} *Incoming Call*\n` +
    `> *From:* ${caller}\n` +
    `> *Queue:* ${queueName} (${routeKind})`;

  if (actionCallUrl) {
    message += `\n> *Action:* <${actionCallUrl}|Action Call>`;
  } else if (mondayItemUrl) {
    message += `\n> *Action:* <${mondayItemUrl}|Open in Monday>`;
  }

  return message;
}

export function formatStatusUpdateMessage(
  previousStatus: string | undefined,
  newStatus: string,
  details?: {
    answeredBy?: string;
    duration?: number;
    routeKind?: string;
    queueName?: string;
  }
): string {
  const statusEmoji: Record<string, string> = {
    RINGING: ':bell:',
    ANSWERED: ':white_check_mark:',
    MISSED: ':x:',
    ENDED: ':telephone_receiver:',
  };

  const emoji = statusEmoji[newStatus] || ':information_source:';
  let message = `${emoji} Status: *${previousStatus || 'NEW'}* → *${newStatus}*`;

  if (newStatus === 'ANSWERED' && details?.answeredBy) {
    message += `\n> Answered by: ${details.answeredBy}`;
  }

  if (newStatus === 'ENDED' && details?.duration !== undefined) {
    const mins = Math.floor(details.duration / 60);
    const secs = details.duration % 60;
    message += `\n> Duration: ${mins}m ${secs}s`;
  }

  if (details?.routeKind && details.routeKind !== 'MAIN') {
    message += `\n> Route: ${details.queueName || details.routeKind}`;
  }

  return message;
}
