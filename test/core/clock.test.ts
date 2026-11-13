import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { DAY_MS, fakeClock, nextUtcResetMs, utcDay } from "../../src/core/clock";

describe("utcDay", () => {
  it("is the UTC calendar day of a timestamp", () => {
    expect(utcDay(Date.UTC(2026, 10, 13, 23, 59, 59, 999))).toBe("2026-11-13");
    expect(utcDay(Date.UTC(2026, 10, 14))).toBe("2026-11-14");
  });
});

describe("nextUtcResetMs", () => {
  it("is the next 00:00 UTC", () => {
    expect(nextUtcResetMs(Date.UTC(2026, 10, 13, 12))).toBe(Date.UTC(2026, 10, 14));
  });

  it("at exactly midnight returns the following midnight", () => {
    expect(nextUtcResetMs(Date.UTC(2026, 10, 14))).toBe(Date.UTC(2026, 10, 15));
  });

  it("is strictly later, within a day, on a day boundary, and on a different day", () => {
    fc.assert(
      fc.property(fc.integer({ min: Date.UTC(2000, 0, 1), max: Date.UTC(2100, 0, 1) }), (t) => {
        const r = nextUtcResetMs(t);
        expect(r).toBeGreaterThan(t);
        expect(r - t).toBeLessThanOrEqual(DAY_MS);
        expect(r % DAY_MS).toBe(0);
        expect(utcDay(r)).not.toBe(utcDay(t));
      }),
    );
  });
});

describe("fakeClock", () => {
  it("starts where told, advances and can be set", () => {
    const c = fakeClock(5);
    expect(c.nowMs()).toBe(5);
    c.advance(10);
    expect(c.nowMs()).toBe(15);
    c.set(3);
    expect(c.nowMs()).toBe(3);
  });
});
