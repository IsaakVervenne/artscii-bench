/** A clock for tests: time moves only when the test advances it or code under test sleeps. */
export interface FakeClock {
  now: () => Date;
  advance: (ms: number) => void;
  /** Advances the clock instead of waiting, so a polling loop runs its whole course at once. */
  sleep: (ms: number) => Promise<void>;
}

export function createFakeClock(start = '2026-11-26T10:00:00.000Z'): FakeClock {
  let t = Date.parse(start);
  return {
    now: () => new Date(t),
    advance: (ms) => {
      t += ms;
    },
    sleep: async (ms) => {
      t += ms;
    },
  };
}
