import { createServer, type Server } from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { takenPorts } from './ports.ts';

let server: Server | undefined;
afterEach(
  () => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())),
);

describe('takenPorts', () => {
  it('names a port in use, and not once it is free', async () => {
    const busy = createServer();
    server = busy;
    await new Promise<void>((resolve) => busy.listen(0, '127.0.0.1', resolve));
    const { port } = busy.address() as AddressInfo;
    expect(await takenPorts({ PORT: port })).toEqual([`PORT=${port}`]);
    await new Promise<void>((resolve) => busy.close(() => resolve()));
    server = undefined;
    expect(await takenPorts({ PORT: port })).toEqual([]);
  });
});
