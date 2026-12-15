import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";
import { LedgerStore, type SqlLike, type StorageLike } from "../../src/adapters/ledger-store";
import { fakeClock } from "../../src/core/clock";
import { LocalLedger } from "../../src/core/ledger";
import { DEFAULT_LEDGER_CONFIG } from "../../src/core/ledger-math";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
type Db = InstanceType<typeof DatabaseSync>;

/** A Durable Object's storage (SQL plus transactionSync) over Node's SQLite, counting row writes. */
function storageOver(db: Db, opts: { failOn?: (query: string) => boolean } = {}): StorageLike & { writes: number; statements: string[] } {
  const s = {
    writes: 0,
    statements: [] as string[],
    sql: {
      exec(query: string, ...bindings: (string | number | null)[]) {
        if (opts.failOn?.(query)) throw new Error("SQLITE_TOOBIG");
        if (/^\s*(INSERT|UPDATE|DELETE)/i.test(query)) {
          s.writes++;
          s.statements.push(query.trim().split(/\s+/).slice(0, 3).join(" "));
        }
        const stmt = db.prepare(query);
        const rows = /^\s*SELECT/i.test(query) ? (stmt.all(...bindings) as Record<string, unknown>[]) : (stmt.run(...bindings), []);
        return { toArray: () => rows };
      },
    } satisfies SqlLike,
    transactionSync<T>(fn: () => T): T {
      db.exec("BEGIN");
      try {
        const r = fn();
        db.exec("COMMIT");
        return r;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  };
  return s;
}

const tables = (db: Db) => (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map((r) => r.name);

describe("LedgerStore (the ledger Durable Object's state)", () => {
  it("persists after every call, and a fresh store on the same database resumes exactly (eviction)", async () => {
    const db = new DatabaseSync(":memory:");
    const clock = fakeClock(Date.UTC(2026, 11, 11, 10));
    const a = new LedgerStore(storageOver(db), DEFAULT_LEDGER_CONFIG, clock);
    expect(await a.reserve({ id: "j:run1", pool: "ingest", apiKey: "k", amountMn: 50_000 })).toEqual({ ok: true, replay: false });
    expect(await a.beginAttempt({ attemptId: "t1", reservationId: "j:run1", model: "m", step: "s", attemptNo: 1, estimateMn: 10_000 })).toMatchObject({ ok: true });

    const b = new LedgerStore(storageOver(db), DEFAULT_LEDGER_CONFIG, clock); // the object was evicted and restarted
    expect(await b.snapshot()).toEqual(await a.snapshot());
    expect(await b.reserve({ id: "j:run1", pool: "ingest", apiKey: "k", amountMn: 50_000 })).toEqual({ ok: true, replay: true });
    expect(await b.commitAttempt({ attemptId: "t1", actualMn: 9_000 })).toMatchObject({ ok: true, replay: false });
    const c = new LedgerStore(storageOver(db), DEFAULT_LEDGER_CONFIG, clock);
    expect(await c.snapshot()).toEqual(await b.snapshot());
    expect(await c.reservationStatus("j:run1")).toBe("open");
  });

  it("writes only changed rows", async () => {
    const st = storageOver(new DatabaseSync(":memory:"));
    const s = new LedgerStore(st, DEFAULT_LEDGER_CONFIG, fakeClock(Date.UTC(2026, 11, 11, 10)));
    for (let i = 0; i < 50; i++) await s.reserve({ id: `r${i}`, pool: "ingest", apiKey: "k", amountMn: 1_000 });
    st.statements.length = 0;
    await s.beginAttempt({ attemptId: "a", reservationId: "r7", model: "m", step: "s", attemptNo: 1, estimateMn: 500 });
    expect(st.statements.length).toBeLessThanOrEqual(2); // the attempt row, and the meta row at most
    expect(st.statements.some((q) => /ledger_reservations/.test(q))).toBe(false);
    expect(st.statements.some((q) => /ledger_attempts/.test(q))).toBe(true);
  });

  it("a changing call serialises only the records it touched, however many are stored", async () => {
    const st = storageOver(new DatabaseSync(":memory:"));
    const cfg = { ...DEFAULT_LEDGER_CONFIG, capMn: 1e15, keyQuotaMn: 1e15 };
    const s = new LedgerStore(st, cfg, fakeClock(Date.UTC(2026, 11, 11, 10)));
    for (let i = 0; i < 500; i++) {
      await s.reserve({ id: `r${i}`, pool: "ingest", apiKey: `k${i % 4}`, amountMn: 1_000 });
      await s.beginAttempt({ attemptId: `a${i}`, reservationId: `r${i}`, model: "m", step: "s", attemptNo: 1, estimateMn: 10 });
    }
    const stringify = vi.spyOn(JSON, "stringify");
    const clone = vi.spyOn(globalThis, "structuredClone");
    try {
      await s.commitAttempt({ attemptId: "a7", actualMn: 10 }); // one attempt, one reservation, one key, the meta
      expect(stringify.mock.calls.length).toBeLessThanOrEqual(4);
      expect(clone).not.toHaveBeenCalled();
    } finally {
      stringify.mockRestore();
      clone.mockRestore();
    }
  });

  it("read-only calls write nothing", async () => {
    const st = storageOver(new DatabaseSync(":memory:"));
    const store = new LedgerStore(st, DEFAULT_LEDGER_CONFIG, fakeClock(Date.UTC(2026, 11, 11, 10)));
    await store.reserve({ id: "r1", pool: "ingest", apiKey: "k", amountMn: 1_000 });
    const before = st.writes;
    await store.reservationStatus("r1");
    await store.admissionView({ apiKeys: ["k"], reservationIds: ["r1"] });
    await store.openReservations();
    await store.ingestAvailableMn();
    await store.keyAvailableMn("k");
    await store.snapshot();
    await store.summary();
    expect(st.writes).toBe(before);
  });

  it("a call's rows are saved together or not at all, and the failed change is not kept in memory", async () => {
    const db = new DatabaseSync(":memory:");
    const clock = fakeClock(Date.UTC(2026, 11, 11, 10));
    let fail = false;
    // The reservation row is written first, then meta: failing on meta must roll back the reservation row too.
    const st = storageOver(db, { failOn: (q) => fail && /ledger_meta/.test(q) && /^\s*INSERT/i.test(q) });
    const store = new LedgerStore(st, DEFAULT_LEDGER_CONFIG, clock);
    await store.reserve({ id: "r1", pool: "ingest", apiKey: "k", amountMn: 1_000 });
    await store.beginAttempt({ attemptId: "a1", reservationId: "r1", model: "m", step: "s", attemptNo: 1, estimateMn: 500 });
    fail = true;
    await expect(store.commitAttempt({ attemptId: "a1", actualMn: 400 })).rejects.toThrow(/TOOBIG/);
    fail = false;
    const fresh = new LedgerStore(storageOver(db), DEFAULT_LEDGER_CONFIG, clock);
    expect((await fresh.snapshot()).attempts["a1"]!.status).toBe("open");
    expect((await store.snapshot()).attempts["a1"]!.status).toBe("open");
    // The same commit succeeds once storage works again.
    expect(await store.commitAttempt({ attemptId: "a1", actualMn: 400 })).toMatchObject({ ok: true, replay: false });
  });

  it("ledger-store: migrates the M4 single row, then drops it", async () => {
    const db = new DatabaseSync(":memory:");
    const clock = fakeClock(Date.UTC(2026, 11, 11, 10));
    const old = new LocalLedger(DEFAULT_LEDGER_CONFIG, clock);
    await old.reserve({ id: "done", pool: "ingest", apiKey: "k1", amountMn: 20_000 });
    await old.beginAttempt({ attemptId: "t1", reservationId: "done", model: "m", step: "s", attemptNo: 1, estimateMn: 5_000 });
    await old.commitAttempt({ attemptId: "t1", actualMn: 4_000 });
    await old.release({ id: "done" }); // a tombstone
    await old.reserve({ id: "open", pool: "query", apiKey: "k2", amountMn: 3_000 });
    await old.beginAttempt({ attemptId: "t2", reservationId: "open", model: "m", step: "s", attemptNo: 1, estimateMn: 1_000 });
    db.exec("CREATE TABLE ledger_state (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL)");
    db.prepare("INSERT INTO ledger_state (id, json) VALUES (1, ?)").run(JSON.stringify(old.exportState()));

    const s = new LedgerStore(storageOver(db), DEFAULT_LEDGER_CONFIG, clock);
    expect(await s.snapshot()).toEqual(old.exportState());
    expect(tables(db)).not.toContain("ledger_state");
    const again = new LedgerStore(storageOver(db), DEFAULT_LEDGER_CONFIG, clock);
    expect(await again.snapshot()).toEqual(old.exportState());
    // The tombstone survived: a released id is not reopened.
    expect(await again.reserve({ id: "done", pool: "ingest", apiKey: "k1", amountMn: 20_000 })).toEqual({ ok: false, reason: "released" });
  });

  it("a day rollover seen only by a read is saved by the next write", async () => {
    const db = new DatabaseSync(":memory:");
    const clock = fakeClock(Date.UTC(2026, 11, 11, 23));
    const s = new LedgerStore(storageOver(db), DEFAULT_LEDGER_CONFIG, clock);
    await s.reserve({ id: "r", pool: "ingest", apiKey: "k", amountMn: 1_000 });
    await s.beginAttempt({ attemptId: "a", reservationId: "r", model: "m", step: "s", attemptNo: 1, estimateMn: 500 });
    await s.commitAttempt({ attemptId: "a", actualMn: 500 });
    clock.advance(2 * 3_600_000);
    await s.summary(); // rolls over in memory only
    await s.reserve({ id: "r2", pool: "ingest", apiKey: "k", amountMn: 1_000 });
    const fresh = new LedgerStore(storageOver(db), DEFAULT_LEDGER_CONFIG, clock);
    expect(await fresh.snapshot()).toEqual(await s.snapshot());
    expect((await fresh.snapshot()).day).toBe("2026-12-12");
  });

  it("summarises the day for the budget endpoint", async () => {
    const s = new LedgerStore(storageOver(new DatabaseSync(":memory:")), DEFAULT_LEDGER_CONFIG, fakeClock(Date.UTC(2026, 11, 11, 10)));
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
