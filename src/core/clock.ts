/** Time is always injected. Nothing under src/core reads the ambient clock. */
export interface Clock {
  nowMs(): number;
}

export interface FakeClock extends Clock {
  advance(ms: number): void;
  set(ms: number): void;
}

export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;

/** UTC calendar day of a timestamp, as "YYYY-MM-DD". The Workers AI allocation is keyed by this. */
export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** The first 00:00 UTC strictly after `ms`: when the daily Neuron allocation next resets. */
export function nextUtcResetMs(ms: number): number {
  return (Math.floor(ms / DAY_MS) + 1) * DAY_MS;
}

export function fakeClock(startMs: number): FakeClock {
  let now = startMs;
  return {
    nowMs: () => now,
    advance: (ms) => {
      now += ms;
    },
    set: (ms) => {
      now = ms;
    },
  };
}
