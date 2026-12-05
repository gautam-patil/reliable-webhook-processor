import { Global, Inject, Module, OnApplicationShutdown } from '@nestjs/common';
import { Config, createDb, Db, loadConfig } from '@webhook/shared';

export const CONFIG = Symbol('CONFIG');
export const DB = Symbol('DB');
const DB_CONN = Symbol('DB_CONN');

type Conn = ReturnType<typeof createDb>;

@Global()
@Module({
  providers: [
    { provide: CONFIG, useFactory: () => loadConfig() },
    {
      provide: DB_CONN,
      inject: [CONFIG],
      useFactory: (config: Config) => createDb(config.databaseUrl, config.workerConcurrency + 2),
    },
    {
      provide: DB,
      inject: [DB_CONN],
      useFactory: (conn: Conn): Db => conn.db,
    },
  ],
  exports: [CONFIG, DB],
})
export class DbModule implements OnApplicationShutdown {
  constructor(@Inject(DB_CONN) private readonly conn: Conn) {}

  async onApplicationShutdown() {
    await this.conn.client.end();
  }
}
