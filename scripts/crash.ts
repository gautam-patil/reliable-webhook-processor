import { setTimeout as sleep } from 'node:timers/promises';
import { check, docker, event, finish, fmt, history, id, post, processedRows, title, waitFor } from './lib';

export async function crash() {
  title('crash: docker kill the worker holding a slow:40 event');
  const eventId = id('crash');

  await post(eventId, 'slow:40');
  await sleep(3000);
  const holder = (await event(eventId)).lockedBy;
  if (!holder) throw new Error('no worker picked the event up');
  const other = holder === 'worker-1' ? 'worker-2' : 'worker-1';

  console.log(`  ${holder} is processing it, running: docker kill webhook-${holder}`);
  docker(`kill webhook-${holder}`);
  const killedAt = Date.now();

  const { event: recovered } = await waitFor(eventId, ['succeeded', 'dead']);
  const seconds = (Date.now() - killedAt) / 1000;

  check(recovered.status === 'succeeded', `${other} recovered it and succeeded ${fmt(seconds)}s after the kill`);
  check(
    recovered.attempts.length === 2 && recovered.attempts[0].result === 'crashed' && recovered.attempts[1].workerId === other,
    `history: ${history(recovered)}`,
  );
  check((await processedRows(eventId)) === 1, 'processed_orders has exactly one row');

  docker(`compose start ${holder}`);
  console.log(`  restarted ${holder}`);
}

if (require.main === module) crash().then(finish);
