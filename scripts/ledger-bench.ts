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
    const times: number[] = [];
    for (let i = 0; i < 200; i++) {
      const t = performance.now();
      await s.beginAttempt({ attemptId: `b${i}`, reservationId: `r${i % (records / 2)}`, model: "m", step: "s", attemptNo: 2, estimateMn: 1 });
      times.push(performance.now() - t);
    }
    times.sort((a, b) => a - b);
    const bytes = JSON.stringify(await s.snapshot()).length;
    console.log(`${records} open records: median ${times[100]!.toFixed(2)} ms, p95 ${times[190]!.toFixed(2)} ms per changing call; state ${(bytes / 1024).toFixed(0)} KB as JSON`);
  }
}

void main();
