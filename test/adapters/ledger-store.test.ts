import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { LedgerStore, type SqlLike } from "../../src/adapters/ledger-store";
import { fakeClock } from "../../src/core/clock";
import { DEFAULT_LEDGER_CONFIG } from "../../src/core/ledger-math";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

/** The subset of a Durable Object's SqlStorage the store uses, over Node's SQLite. */
function sqlOver(db: InstanceType<typeof DatabaseSync>): SqlLike & { writes: number } {
  const s = {
    writes: 0,
    exec(query: string, ...bindings: (string | number | null)[]) {
      if (/^\s*(INSERT|UPDATE|DELETE)/i.test(query)) s.writes++;
      const stmt = db.prepare(query);
      const rows = /^\s*SELECT/i.test(query) ? (stmt.all(...bindings) as Record<string, unknown>[]) : (stmt.run(...bindings), []);
      return { toArray: () => rows };
    },
  };
  return s;
}

describe("LedgerStore (the ledger Durable Object's state)", () => {
  it("persists after every call, and a fresh store on the same database resumes exactly (eviction)", async () => {
    const db = new DatabaseSync(":memory:");
    const clock = fakeClock(Date.UTC(2026, 11, 11, 10));
    const a = new LedgerStore(sqlOver(db), DEFAULT_LEDGER_CONFIG, clock);
    expect(await a.reserve({ id: "j:run1", pool: "ingest", apiKey: "k", amountMn: 50_000 })).toEqual({ ok: true, replay: false });
    expect(await a.beginAttempt({ attemptId: "t1", reservationId: "j:run1", model: "m", step: "s", attemptNo: 1, estimateMn: 10_000 })).toMatchObject({ ok: true });

    const b = new LedgerStore(sqlOver(db), DEFAULT_LEDGER_CONFIG, clock); // the object was evicted and restarted
    expect(await b.snapshot()).toEqual(await a.snapshot());
    expect(await b.reserve({ id: "j:run1", pool: "ingest", apiKey: "k", amountMn: 50_000 })).toEqual({ ok: true, replay: true });
    expect(await b.commitAttempt({ attemptId: "t1", actualMn: 9_000 })).toMatchObject({ ok: true, replay: false });
    expect(await b.reservationStatus("j:run1")).toBe("open");
    expect(await b.openReservations()).toEqual(["j:run1"]);
  });

  it("writes one row per call (well inside the Free plan's 100,000 rows written a day)", async () => {
    const sql = sqlOver(new DatabaseSync(":memory:"));
    const s = new LedgerStore(sql, DEFAULT_LEDGER_CONFIG, fakeClock(0));
    const before = sql.writes;
    await s.reserve({ id: "r", pool: "ingest", apiKey: "k", amountMn: 1_000 });
    await s.ingestAvailableMn();
    expect(sql.writes - before).toBe(2);
  });

  it("summarises the day for the budget endpoint", async () => {
    const s = new LedgerStore(sqlOver(new DatabaseSync(":memory:")), DEFAULT_LEDGER_CONFIG, fakeClock(Date.UTC(2026, 11, 11, 10)));
    await s.reserve({ id: "r", pool: "ingest", apiKey: "k", amountMn: 1_000_000 });
    expect(await s.summary()).toEqual({
      day: "2026-12-11",
      committedN: 0,
      ingestAvailableN: 6_700,
      ingestHeldN: 1_000,
      queryAvailableN: 2_000,
      openReservations: 1,
    });
  });
});
