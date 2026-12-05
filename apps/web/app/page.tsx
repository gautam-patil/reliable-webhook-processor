import { EventsTable } from './events-table';
import { browserApiUrl, fetchEvents, serverApiUrl } from '../lib/api';

export const dynamic = 'force-dynamic';

const STATUSES = ['all', 'pending', 'processing', 'succeeded', 'failed', 'dead'];

export default async function Home({ searchParams }: { searchParams: Promise<{ status?: string }> }) {
  const { status } = await searchParams;
  const filter = status && status !== 'all' ? status : undefined;
  const initial = await fetchEvents(serverApiUrl(), filter).catch(() => ({ items: [], total: 0 }));

  return (
    <main>
      <h1>Webhook events</h1>
      <nav>
        {STATUSES.map((s) => (
          <a key={s} href={s === 'all' ? '/' : `/?status=${s}`} className={(filter ?? 'all') === s ? 'active' : ''}>
            {s}
          </a>
        ))}
      </nav>
      <EventsTable initial={initial} status={filter} apiUrl={browserApiUrl()} />
    </main>
  );
}
