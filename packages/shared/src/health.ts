// Sample domain module. Each unit adds its own file next to this one and imports it as
// `@artscii/shared/<domain>`; there is no index file to edit.

export const HEALTH_PATH = '/api/health';

export interface Health {
  status: 'ok';
  service: 'artscii-server';
}

export const HEALTHY: Health = { status: 'ok', service: 'artscii-server' };

export function isHealth(value: unknown): value is Health {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return v.status === 'ok' && v.service === 'artscii-server';
}
