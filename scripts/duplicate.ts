import { check, finish, id, post, processedRows, title, waitFor } from './lib';

export async function duplicate() {
  title('duplicate: same eventId 20 times at once, then once more with a different payload');
  const eventId = id('dup');

  const responses = await Promise.all(Array.from({ length: 20 }, () => post(eventId, 'ok', 'ORD-FIRST')));
  const different = await post(eventId, 'ok', 'ORD-SECOND');
  const { event } = await waitFor(eventId, ['succeeded', 'dead']);

  check(responses.every((r) => r.status === 202) && different.status === 202, 'all 21 deliveries got 202');
  check(responses.filter((r) => !r.duplicate).length === 1, 'exactly one delivery was new, 20 were duplicates');
  check(event.payload.data.orderId === 'ORD-FIRST', 'the stored payload is the first one');
  check(event.attemptCount === 1, 'processed once');
  check((await processedRows(eventId)) === 1, 'processed_orders has exactly one row');
}

if (require.main === module) duplicate().then(finish);
