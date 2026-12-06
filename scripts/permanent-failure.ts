import { setTimeout as sleep } from 'node:timers/promises';
import { check, event, finish, fmt, gaps, history, id, post, processedRows, retry, title, waitFor } from './lib';

export async function permanentFailure() {
  title('permanent failure: always_fail, then a manual retry');
  const eventId = id('dead');

  await post(eventId, 'always_fail');
  const first = await waitFor(eventId, ['succeeded', 'dead']);
  await sleep(5000);
  const settled = await event(eventId);

  check(first.event.status === 'dead', `dead after ${fmt(first.seconds)}s`);
  check(settled.attemptCount === first.event.attemptCount, `no further attempts after waiting: ${history(settled)}`);
  check(gaps(settled).every((g, i, all) => i === 0 || g >= all[i - 1] * 0.8), `backoff grew: ${gaps(settled).map(fmt).join('s, ')}s`);
  check((await processedRows(eventId)) === 0, 'processed_orders has no row');

  const budget = settled.retryBudgetAttempts;
  const retried = await retry(eventId);
  check(
    retried.status === 200 && retried.body.status === 'pending' && retried.body.attemptCount === settled.attemptCount,
    `manual retry accepted: pending, attempt count kept at ${settled.attemptCount}, budget ${retried.body.retryBudgetAttempts}`,
  );
  check((await retry(eventId)).status === 409, 'a second retry while not dead is refused with 409');

  const second = await waitFor(eventId, ['dead']);
  const numbers = second.event.attempts.map((a) => a.attemptNumber).join(',');
  check(second.event.attemptCount === budget * 2, `dead again after ${fmt(second.seconds)}s, attempt numbers continued: ${numbers}`);
  check((await processedRows(eventId)) === 0, 'still no processed_orders row');
}

if (require.main === module) permanentFailure().then(finish);
