import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { mulberry32 } from "../../src/core/prng";

describe("mulberry32", () => {
  it("matches the reference algorithm's first outputs for seed 1", () => {
    const r = mulberry32(1);
    expect([r.next(), r.next(), r.next()]).toEqual([0.6270739405881613, 0.002735721180215478, 0.5274470399599522]);
  });

  it("is deterministic per seed and differs between seeds", () => {
    const a = mulberry32(42);
    const b = mulberry32(42);
    const c = mulberry32(43);
    const xs = Array.from({ length: 5 }, () => a.next());
    expect(Array.from({ length: 5 }, () => b.next())).toEqual(xs);
    expect(Array.from({ length: 5 }, () => c.next())).not.toEqual(xs);
  });

  it("fork gives an independent, reproducible stream without advancing the parent", () => {
    const p = mulberry32(9);
    const f1 = p.fork("faults");
    const f2 = mulberry32(9).fork("faults");
    expect([f1.next(), f1.next()]).toEqual([f2.next(), f2.next()]);
    expect(p.next()).toBe(mulberry32(9).next());
    expect(mulberry32(9).fork("a").next()).not.toBe(mulberry32(9).fork("b").next());
    expect(mulberry32(9).fork("a").fork("b").next()).not.toBe(mulberry32(9).fork("b").fork("a").next());
  });

  it("int stays in range and next stays in [0, 1)", () => {
    fc.assert(
      fc.property(fc.integer(), fc.integer({ min: -1000, max: 1000 }), fc.integer({ min: 0, max: 1000 }), (seed, min, span) => {
        const r = mulberry32(seed);
        for (let i = 0; i < 20; i++) {
          const v = r.int(min, min + span);
          expect(Number.isInteger(v)).toBe(true);
          expect(v).toBeGreaterThanOrEqual(min);
          expect(v).toBeLessThanOrEqual(min + span);
          const x = r.next();
          expect(x).toBeGreaterThanOrEqual(0);
          expect(x).toBeLessThan(1);
        }
      }),
    );
  });

  it("chance and pick behave at the edges", () => {
    const r = mulberry32(3);
    for (let i = 0; i < 100; i++) {
      expect(r.chance(0)).toBe(false);
      expect(r.chance(1)).toBe(true);
      expect(["only"]).toContain(r.pick(["only"]));
    }
    expect(() => r.pick([])).toThrow();
  });
});
