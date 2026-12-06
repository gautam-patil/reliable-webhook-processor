'use client';

import { useEffect, useState } from 'react';
import { Attempt, EventList, fetchEvent, fetchEvents, retryEvent } from '../lib/api';
import { SendForm } from './send-form';

const REFRESH_MS = 3000;

function when(iso: string | null) {
  return iso ? new Date(iso).toLocaleTimeString() : '';
}

function AttemptRows({ eventId, apiUrl, version }: { eventId: string; apiUrl: string; version: number }) {
  const [attempts, setAttempts] = useState<Attempt[] | null>(null);

  useEffect(() => {
    fetchEvent(apiUrl, eventId).then((e) => setAttempts(e.attempts)).catch(() => setAttempts([]));
  }, [apiUrl, eventId, version]);

  if (!attempts) return <tr><td colSpan={7}>loading…</td></tr>;
  return (
    <tr className="attempts">
      <td colSpan={7}>
        <table>
          <thead>
            <tr><th>#</th><th>worker</th><th>started</th><th>finished</th><th>result</th><th>error</th></tr>
          </thead>
          <tbody>
            {attempts.map((a) => (
              <tr key={a.attemptNumber}>
                <td>{a.attemptNumber}</td>
                <td>{a.workerId}</td>
                <td>{when(a.startedAt)}</td>
                <td>{when(a.finishedAt)}</td>
                <td className={a.result ?? 'running'}>{a.result ?? 'running'}</td>
                <td>{a.error}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </td>
    </tr>
  );
}

export function EventsTable({ initial, status, apiUrl }: { initial: EventList; status?: string; apiUrl: string }) {
  const [data, setData] = useState(initial);
  const [open, setOpen] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const [message, setMessage] = useState<string | null>(null);

  const refresh = () =>
    fetchEvents(apiUrl, status)
      .then((d) => { setData(d); setVersion((v) => v + 1); })
      .catch(() => {});

  useEffect(() => {
    const timer = setInterval(refresh, REFRESH_MS);
    return () => clearInterval(timer);
  }, [apiUrl, status]);

  async function retry(eventId: string) {
    setMessage(null);
    try {
      await retryEvent(apiUrl, eventId);
      setData(await fetchEvents(apiUrl, status));
      setVersion((v) => v + 1);
    } catch (err) {
      setMessage((err as Error).message);
    }
  }

  return (
    <>
      <SendForm apiUrl={apiUrl} onSent={refresh} />
      <p>{data.total} events{message ? ` · ${message}` : ''}</p>
      <table>
        <thead>
          <tr>
            <th>event</th><th>order</th><th>simulate</th><th>status</th><th>attempts</th><th>last error</th><th></th>
          </tr>
        </thead>
        <tbody>
          {data.items.map((e) => (
            <EventRow key={e.eventId} e={e} open={open === e.eventId} apiUrl={apiUrl} version={version}
              onToggle={() => setOpen(open === e.eventId ? null : e.eventId)} onRetry={() => retry(e.eventId)} />
          ))}
        </tbody>
      </table>
    </>
  );
}

function EventRow({ e, open, apiUrl, version, onToggle, onRetry }: {
  e: EventList['items'][number]; open: boolean; apiUrl: string; version: number;
  onToggle: () => void; onRetry: () => void;
}) {
  return (
    <>
      <tr onClick={onToggle} className="row">
        <td><code>{e.eventId}</code></td>
        <td>{e.payload.data?.orderId}</td>
        <td>{e.payload.data?.simulate ?? 'ok'}</td>
        <td className={e.status}>{e.status}{e.lockedBy ? ` (${e.lockedBy})` : ''}</td>
        <td>{e.attemptCount} / {e.retryBudgetAttempts}</td>
        <td>{e.lastError}</td>
        <td>
          {e.status === 'dead' && (
            <button onClick={(ev) => { ev.stopPropagation(); onRetry(); }}>retry</button>
          )}
        </td>
      </tr>
      {open && <AttemptRows eventId={e.eventId} apiUrl={apiUrl} version={version} />}
    </>
  );
}
