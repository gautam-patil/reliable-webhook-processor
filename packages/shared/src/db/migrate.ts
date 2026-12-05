import path from 'node:path';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { createDb } from './client';
import { loadConfig } from '../config';

async function main() {
  const { databaseUrl } = loadConfig();
  const { db, client } = createDb(databaseUrl, 1);
  await migrate(db, { migrationsFolder: path.resolve(__dirname, '../../drizzle') });
  await client.end();
  console.log('migrations applied');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
