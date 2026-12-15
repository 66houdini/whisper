/**
 * Ledger copy-cost benchmark (M5): how long one changing ledger call takes, in Node on this machine,
 * as the number of open records grows. An estimate for where a Durable Object call would pass the
 * Free plan's 10 ms CPU limit; not a deployed measurement.
 */
import { createRequire } from "node:module";
import { LedgerStore, type StorageLike } from "../src/adapters/ledger-store";
import { fakeClock } from "../src/core/clock";
import { DEFAULT_LEDGER_CONFIG } from "../src/core/ledger-math";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

function storage(): StorageLike {
  const db = new DatabaseSync(":memory:");
  return {
    sql: {
      exec(q, ...b) {
        const st = db.prepare(q);
        const rows = /^\s*SELECT/i.test(q) ? (st.all(...b) as Record<string, unknown>[]) : (st.run(...b), []);
        return { toArray: () => rows };
      },
    },
    transactionSync(fn) {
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
}

async function main() {
  // A pool large enough to hold every record, so the benchmark measures size, not refusals.
  const cfg = { ...DEFAULT_LEDGER_CONFIG, capMn: 1e15, keyQuotaMn: 1e15 };
  for (const records of [100, 1_000, 5_000]) {
    const st = storage();
    const s = new LedgerStore(st, cfg, fakeClock(Date.UTC(2026, 11, 12, 9)));
    for (let i = 0; i < records / 2; i++) {
      await s.reserve({ id: `r${i}`, pool: "ingest", apiKey: `k${i % 4}`, amountMn: 10_000 });
      await s.beginAttempt({ attemptId: `a${i}`, reservationId: `r${i}`, model: "m", step: "s", attemptNo: 1, estimateMn: 100 });
    }
    const time = async (name: string, n: number, call: (i: number) => Promise<unknown>) => {
      const times: number[] = [];
      for (let i = 0; i < n; i++) {
        const t = performance.now();
        await call(i);
        times.push(performance.now() - t);
      }
      times.sort((x, y) => x - y);
      const q = (p: number) => times[Math.min(n - 1, Math.floor(n * p))]!.toFixed(2);
      console.log(`  ${name.padEnd(14)} median ${q(0.5)} ms, p95 ${q(0.95)} ms`);
    };
    console.log(`${records} open records:`);
    await time("beginAttempt", 200, (i) => s.beginAttempt({ attemptId: `b${i}`, reservationId: `r${i % (records / 2)}`, model: "m", step: "s", attemptNo: 2, estimateMn: 1 }));
    await time("commitAttempt", 200, (i) => s.commitAttempt({ attemptId: `b${i}`, actualMn: 1 }));
    await time("reserve", 200, (i) => s.reserve({ id: `n${i}`, pool: "ingest", apiKey: `k${i % 4}`, amountMn: 1 }));
    await time("release", 200, (i) => s.release({ id: `n${i}` }));
    await time("expireAttempts", 50, () => s.expireAttempts());
    await time("admissionView", 200, (i) => s.admissionView({ apiKeys: ["k0", "k1"], reservationIds: [`r${i}`] }));
    const bytes = JSON.stringify(await s.snapshot()).length;
    console.log(`  state ${(bytes / 1024).toFixed(0)} KB as JSON`);
  }
}

void main();
