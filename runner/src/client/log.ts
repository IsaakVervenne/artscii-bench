import type { Log } from './loop.ts';

/** One JSON line per event, for journald or the Windows log file. An error keeps its message only. */
export function jsonLog(write: (line: string) => void = (l) => process.stdout.write(l)): Log {
  const out = (level: string) => (obj: object, msg: string) => {
    const fields: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj)) {
      fields[key] = value instanceof Error ? value.message : value;
    }
    write(`${JSON.stringify({ level, time: new Date().toISOString(), msg, ...fields })}\n`);
  };
  return { info: out('info'), warn: out('warn'), error: out('error') };
}
