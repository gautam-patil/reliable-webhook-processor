import { setTimeout as sleep } from 'node:timers/promises';
import { API, check, finish, fmt, id, post, psql, run, title } from './lib';

export async function burst(count = 500) {
  title(`burst: ${count} events at once`);
  const sims = ['ok', 'ok', 'ok', 'fail_then_succeed:1', 'slow:1'];
  const ids = Array.from({ length: count }, (_, i) => id(`b${i}`));

  const started = Date.now();
  const responses = [];
  for (let i = 0; i < ids.length; i += 50) {
    const batch = ids.slice(i, i + 50).map((e, j) => post(e, sims[(i + j) % sims.length]));
    responses.push(...(await Promise.all(batch)));
  }
  const ingest = (Date.now() - started) / 1000;
  check(responses.every((r) => r.status === 202), `${count} deliveries accepted in ${fmt(ingest)}s`);

  const like = `${run}_b%`;
  let slowestHealth = 0;
  for (;;) {
    const t = Date.now();
    await fetch(`${API}/health`);
    slowestHealth = Math.max(slowestHealth, Date.now() - t);
    const pending = Number(psql(`select count(*) from webhook_events where event_id like '${like}' and status not in ('succeeded','dead')`));
    if (pending === 0) break;
    await sleep(1000);
  }
  const total = (Date.now() - started) / 1000;

  const succeeded = Number(psql(`select count(*) from webhook_events where event_id like '${like}' and status = 'succeeded'`));
  const rows = Number(psql(`select count(*) from processed_orders where event_id like '${like}'`));
  check(succeeded === count, `all ${count} reached a terminal state in ${fmt(total)}s, ${succeeded} succeeded`);
  check(rows === count, `${rows} processed_orders rows`);
  check(slowestHealth < 1000, `API stayed responsive, slowest /health was ${slowestHealth}ms`);
}

if (require.main === module) burst().then(finish);
