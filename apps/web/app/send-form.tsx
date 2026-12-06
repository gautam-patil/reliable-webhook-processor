'use client';

import { FormEvent, useState } from 'react';
import { postWebhook } from '../lib/api';

const PRESETS = ['ok', 'fail_then_succeed:2', 'always_fail', 'slow:10', 'slow:40'];
const CUSTOM = 'custom';

export function SendForm({ apiUrl, onSent }: { apiUrl: string; onSent: () => void }) {
  const [eventId, setEventId] = useState(`evt_${Date.now().toString(36)}`);
  const [orderId, setOrderId] = useState('ORD-1001');
  const [preset, setPreset] = useState(PRESETS[0]);
  const [custom, setCustom] = useState('');
  const [result, setResult] = useState<string | null>(null);

  const simulate = preset === CUSTOM ? custom : preset;

  async function submit(e: FormEvent) {
    e.preventDefault();
    try {
      const res = await postWebhook(apiUrl, {
        eventId,
        type: 'order.created',
        data: { orderId, customerId: 'CUS-42', simulate },
      });
      setResult(`${res.status} ${res.duplicate ? 'duplicate' : 'accepted'}: ${res.eventId}`);
      onSent();
    } catch (err) {
      setResult((err as Error).message);
    }
  }

  return (
    <form onSubmit={submit} className="send">
      <label>eventId <input value={eventId} onChange={(e) => setEventId(e.target.value)} /></label>
      <label>orderId <input value={orderId} onChange={(e) => setOrderId(e.target.value)} /></label>
      <label>simulate
        <select value={preset} onChange={(e) => setPreset(e.target.value)}>
          {PRESETS.map((p) => <option key={p} value={p}>{p}</option>)}
          <option value={CUSTOM}>custom…</option>
        </select>
        {preset === CUSTOM && (
          <input value={custom} onChange={(e) => setCustom(e.target.value)} placeholder="e.g. slow:90" />
        )}
      </label>
      <button type="submit">send</button>
      <button type="button" onClick={() => setEventId(`evt_${Date.now().toString(36)}`)}>new id</button>
      {result && <span className="result">{result}</span>}
    </form>
  );
}
