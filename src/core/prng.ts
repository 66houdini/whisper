/**
 * Seeded randomness. Nothing under src/core or sim/ uses ambient randomness: every random choice
 * comes from an Rng derived from one run seed, so any run can be reproduced exactly.
 */
export interface Rng {
  readonly seed: number;
  /** Uniform in [0, 1). */
  next(): number;
  /** Uniform integer in [min, max], inclusive. */
  int(min: number, max: number): number;
  chance(p: number): boolean;
  pick<T>(xs: readonly T[]): T;
  /**
   * An independent stream named by `label`. It depends only on this stream's seed and the label, not
   * on how far this stream has advanced, so adding a new consumer never shifts existing ones.
   */
  fork(label: string): Rng;
}

/** 32-bit FNV-1a, used only to mix fork labels into seeds. */
function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** mulberry32 by Tommy Ettinger: small, fast, and good enough for simulation. */
export function mulberry32(seed: number): Rng {
  const initial = seed >>> 0;
  let a = initial;
  const next = (): number => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    seed: initial,
    next,
    int: (min, max) => min + Math.floor(next() * (max - min + 1)),
    chance: (p) => next() < p,
    pick: <T>(xs: readonly T[]): T => {
      if (xs.length === 0) throw new RangeError("pick from an empty list");
      return xs[Math.floor(next() * xs.length)]!;
    },
    fork: (label) => mulberry32(fnv1a(`${initial}:${label}`)),
  };
}
