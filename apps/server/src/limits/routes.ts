import type { FastifyInstance } from 'fastify';
import { LIMITS_PATH, type AccountLimitView } from '@artscii/shared/limits';
import type { LimitGate } from './gate.ts';

/** `GET /api/limits`: every reported account with its state now. Read-only. */
export function limitRoutes(app: FastifyInstance, options: { limits: LimitGate }): void {
  app.get(LIMITS_PATH, async (): Promise<AccountLimitView[]> => options.limits.accounts());
}
