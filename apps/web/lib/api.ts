export type EventStatus = 'pending' | 'processing' | 'succeeded' | 'failed' | 'dead';

export interface WebhookEvent {
  eventId: string;
  type: string;
  status: EventStatus;
  attemptCount: number;
  retryBudgetAttempts: number;
  nextAttemptAt: string;
  lockedBy: string | null;
  lastError: string | null;
  receivedAt: string;
  updatedAt: string;
  payload: { data?: { orderId?: string; simulate?: string } };
}

export interface Attempt {
  attemptNumber: number;
  workerId: string;
  startedAt: string;
  finishedAt: string | null;
  result: string | null;
  error: string | null;
}

export interface EventList {
  items: WebhookEvent[];
  total: number;
}

export const serverApiUrl = () => process.env.API_URL ?? 'http://localhost:3000';
export const browserApiUrl = () => process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3000';

export async function fetchEvents(base: string, status?: string): Promise<EventList> {
  const query = status ? `?status=${status}&limit=200` : '?limit=200';
  const res = await fetch(`${base}/events${query}`, { cache: 'no-store' });
  if (!res.ok) throw new Error(`events request failed: ${res.status}`);
  return res.json();
}

export async function fetchEvent(base: string, eventId: string): Promise<WebhookEvent & { attempts: Attempt[] }> {
  const res = await fetch(`${base}/events/${encodeURIComponent(eventId)}`, { cache: 'no-store' });
  if (!res.ok) throw new Error(`event request failed: ${res.status}`);
  return res.json();
}

export async function postWebhook(
  base: string,
  body: { eventId: string; type: string; data: Record<string, unknown> },
): Promise<{ status: number; eventId: string; duplicate: boolean }> {
  const res = await fetch(`${base}/webhooks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.message ?? `request failed: ${res.status}`);
  return { status: res.status, ...json };
}

export async function retryEvent(base: string, eventId: string): Promise<void> {
  const res = await fetch(`${base}/events/${encodeURIComponent(eventId)}/retry`, { method: 'POST' });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.message ?? `retry failed: ${res.status}`);
  }
}
