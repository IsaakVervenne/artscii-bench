import type { FastifyInstance } from 'fastify';
import { ACCOUNTS_PATH, type AccountErrorBody, type AccountView } from '@artscii/shared/accounts';
import type { Db } from '../db/database.ts';
import {
  AccountError,
  listAccounts,
  setAccountLabel,
  setAccountUsable,
  setMaxParallel,
} from './store.ts';

export interface AccountRoutesOptions {
  db: Db;
  now?: () => Date;
}

export function accountRoutes(app: FastifyInstance, options: AccountRoutesOptions): void {
  const { db } = options;
  const now = options.now ?? (() => new Date());

  app.get(ACCOUNTS_PATH, async (): Promise<AccountView[]> => listAccounts(db));

  app.put<{ Params: { id: string } }>(
    `${ACCOUNTS_PATH}/:id/label`,
    async (req, reply): Promise<AccountView | AccountErrorBody> => {
      try {
        return setAccountLabel(db, req.params.id, req.body, now());
      } catch (err) {
        if (!(err instanceof AccountError)) throw err;
        return reply.code(err.statusCode).send({ error: err.message } satisfies AccountErrorBody);
      }
    },
  );

  app.put<{ Params: { id: string } }>(
    `${ACCOUNTS_PATH}/:id/max-parallel`,
    async (req, reply): Promise<AccountView | AccountErrorBody> => {
      try {
        return setMaxParallel(db, req.params.id, req.body, now());
      } catch (err) {
        if (!(err instanceof AccountError)) throw err;
        return reply.code(err.statusCode).send({ error: err.message } satisfies AccountErrorBody);
      }
    },
  );

  // A `ui` route like the others here (no `config.auth`); the state-change guard covers the PUT.
  app.put<{ Params: { id: string } }>(
    `${ACCOUNTS_PATH}/:id/usable`,
    async (req, reply): Promise<AccountView | AccountErrorBody> => {
      try {
        return setAccountUsable(db, req.params.id, req.body, now());
      } catch (err) {
        if (!(err instanceof AccountError)) throw err;
        return reply.code(err.statusCode).send({ error: err.message } satisfies AccountErrorBody);
      }
    },
  );
}
