import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLauncherDirectory } from '../batches/directory.ts';
import type { Db } from '../db/database.ts';
import { migratedTestDb } from '../jobs/test-helpers.ts';
import { createRemoteHosts } from './remote-hosts.ts';

let db: Db;
let cleanup: () => void;

beforeEach(() => {
  ({ db, cleanup } = migratedTestDb('artscii-host-list-'));
});
afterEach(() => cleanup());

describe('createRemoteHosts', () => {
  it('shows a host offline, not broken, when its runner renews a lease before it reports health', async () => {
    // A server restart while the runner works on a job: the next call is a heartbeat, not a hello.
    const directory = createLauncherDirectory({ db });
    const remote = createRemoteHosts({ db, directory });
    remote.noteContact('notebook');

    const [host] = await directory.launchHosts();
    expect(host).toMatchObject({ id: 'notebook', online: false });
    expect(host!.problem).toContain('working on a job');
  });

  it('shows the last reported health while the runner keeps in touch', async () => {
    const directory = createLauncherDirectory({ db });
    const remote = createRemoteHosts({ db, directory });
    remote.noteHealth('notebook', {
      hostId: 'notebook',
      ok: true,
      t3Version: '1.2.3',
      checkedAt: new Date().toISOString(),
      problem: null,
    });

    const [host] = await directory.launchHosts();
    expect(host).toMatchObject({ id: 'notebook', online: true, t3Version: '1.2.3' });
  });
});
