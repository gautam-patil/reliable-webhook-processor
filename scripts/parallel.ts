import { setTimeout as sleep } from 'node:timers/promises';
import { check, event, finish, fmt, id, post, title, waitFor } from './lib';

export async function parallel(count = 6, seconds = 10) {
  title(`parallel: ${count} events of slow:${seconds}`);
  const ids = Array.from({ length: count }, (_, i) => id(`par${i}`));

  const started = Date.now();
  await Promise.all(ids.map((e) => post(e, `slow:${seconds}`)));
  await sleep(3000);

  const holders = await Promise.all(ids.map(async (e) => (await event(e)).lockedBy ?? 'none'));
  const byWorker: Record<string, number> = {};
  for (const w of holders) byWorker[w] = (byWorker[w] ?? 0) + 1;

  await Promise.all(ids.map((e) => waitFor(e, ['succeeded'])));
  const total = (Date.now() - started) / 1000;

  check(Object.keys(byWorker).filter((w) => w !== 'none').length >= 2, `both workers were busy at once: ${JSON.stringify(byWorker)}`);
  check(total < count * seconds, `all ${count} finished in ${fmt(total)}s (one at a time would take ${count * seconds}s)`);
}

if (require.main === module) parallel().then(finish);
