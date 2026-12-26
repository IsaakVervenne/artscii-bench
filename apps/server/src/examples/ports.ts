import { createServer } from 'node:net';

const LOOPBACK = ['127.0.0.1', '::1'];

function canListen(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    // Only a port that is taken counts: a machine without IPv6 answers EADDRNOTAVAIL for ::1.
    server.once('error', (e: NodeJS.ErrnoException) => resolve(e.code !== 'EADDRINUSE'));
    server.listen({ port, host, exclusive: true }, () => server.close(() => resolve(true)));
  });
}

/** The settings among `ports` whose port something else on this machine already uses. */
export async function takenPorts(ports: Record<string, number>): Promise<string[]> {
  const taken: string[] = [];
  for (const [name, port] of Object.entries(ports)) {
    const free = await Promise.all(LOOPBACK.map((host) => canListen(port, host)));
    if (free.includes(false)) taken.push(`${name}=${port}`);
  }
  return taken;
}
