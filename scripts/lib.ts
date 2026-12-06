import { execSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

export const API = process.env.API_URL ?? 'http://localhost:3000';
export const run = `demo_${Date.now().toString(36)}`;
export const id = (name: string) => `${run}_${name}`;

interface Attempt {
  attemptNumber: number;
  workerId: string;
  startedAt: string;
  finishedAt: string | null;
  result: string | null;
  error: string | null;
}

export interface EventView {
  eventId: string;
  status: string;
  attemptCount: number;
  retryBudgetAttempts: number;
  lockedBy: string | null;
  lastError: string | null;
  payload: { data: { orderId?: string; simulate?: string } };
  attempts: Attempt[];
}

export async function post(eventId: string, simulate?: string, orderId = `ORD-${eventId}`) {
  const data: Record<string, string> = { orderId, customerId: 'CUS-42' };
  if (simulate) data.simulate = simulate;
  const res = await fetch(`${API}/webhooks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ eventId, type: 'order.created', data }),
  });
  const body = (await res.json()) as { eventId: string; duplicate: boolean };
  return { status: res.status, ...body };
}

export async function event(eventId: string): Promise<EventView> {
  const res = await fetch(`${API}/events/${encodeURIComponent(eventId)}`);
  if (!res.ok) throw new Error(`GET /events/${eventId} -> ${res.status}`);
  return res.json();
}

export async function retry(eventId: string) {
  const res = await fetch(`${API}/events/${encodeURIComponent(eventId)}/retry`, { method: 'POST' });
  return { status: res.status, body: (await res.json()) as Partial<EventView> };
}

export async function waitFor(eventId: string, statuses: string[], timeoutMs = 300000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const e = await event(eventId);
    if (statuses.includes(e.status)) return { event: e, seconds: (Date.now() - started) / 1000 };
    await sleep(1000);
  }
  throw new Error(`${eventId} did not reach ${statuses.join('/')} within ${timeoutMs / 1000}s`);
}

export async function processedRows(eventId: string): Promise<number> {
  const out = psql(`select count(*) from processed_orders where event_id = '${eventId}'`);
  return Number(out);
}

export function psql(query: string): string {
  return execSync(`docker compose exec -T db psql -U postgres -d webhooks -At -c "${query.replace(/"/g, '\\"')}"`, {
    encoding: 'utf8',
  }).trim();
}

export function docker(args: string) {
  execSync(`docker ${args}`, { stdio: 'ignore' });
}

export const history = (e: EventView) =>
  e.attempts.map((a) => `${a.attemptNumber}:${a.workerId}:${a.result ?? 'running'}`).join('  ');

export function gaps(e: EventView): number[] {
  return e.attempts.slice(1).map((a, i) => {
    const prev = e.attempts[i].finishedAt;
    return prev ? (new Date(a.startedAt).getTime() - new Date(prev).getTime()) / 1000 : 0;
  });
}

let failures = 0;
export function check(ok: boolean, label: string) {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}`);
  if (!ok) failures++;
}

export function title(text: string) {
  console.log(`\n== ${text}`);
}

export function finish() {
  console.log(failures === 0 ? '\nall checks passed' : `\n${failures} check(s) failed`);
  process.exitCode = failures === 0 ? 0 : 1;
}

export const fmt = (n: number) => n.toFixed(1);
