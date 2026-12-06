import { check, finish, fmt, gaps, history, id, post, processedRows, title, waitFor } from './lib';

export async function temporaryFailure() {
  title('temporary failure: fail_then_succeed:2');
  const eventId = id('tmp');

  await post(eventId, 'fail_then_succeed:2');
  const { event, seconds } = await waitFor(eventId, ['succeeded', 'dead']);

  check(event.status === 'succeeded', `succeeded after ${fmt(seconds)}s`);
  check(event.attemptCount === 3, `three attempts: ${history(event)}`);
  check(gaps(event).every((g) => g >= 1), `backoff between attempts: ${gaps(event).map(fmt).join('s, ')}s`);
  check((await processedRows(eventId)) === 1, 'processed_orders has exactly one row');
}

if (require.main === module) temporaryFailure().then(finish);
