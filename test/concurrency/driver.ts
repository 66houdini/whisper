/**
 * Concurrency driver (M5): many simulated jobs from several keys hit one ledger at once, with total
 * demand well above the ingest pool, and the driver checks the M1 guarantee after every response.
 *
 * What the checks prove, and no more (spec goal 2):
 * - accounting: committed + open holds <= the pool + overrunMn. Spend no hold covered is recorded,
 *   not prevented, so the pool can only be exceeded by recorded overrun. A ledger that admits past
 *   the pool breaks this.
 * - key: a key's used amount <= its quota + that key's own spend beyond its holds.
 * - refused-hold: a reservation the ledger refused holds nothing.
 * - cap (within-margin phase): total overrun stays inside the safety margin, so committed spend
 *   never passes the daily cap.
 * - total (at the end): the ledger's committed spend equals the driver's own record of accepted,
 *   non-replayed commits.
 *
 * The driver uses only the Ledger port, so it runs against an in-process ledger, the local Durable
 * Object and the deployed one alike. No Cloudflare types.
 */
import { DEFAULT_LEDGER_CONFIG, keyUsedMn, poolBudgetMn, reservedMn, type LedgerConfig, type LedgerState, type Pool } from "../../src/core/ledger-math";
import type { Ledger } from "../../src/core/ports";
import { mulberry32, type Rng } from "../../src/core/prng";

export interface DriverOptions {
  seed: number;
  jobs: number;
  keys: number;
  /** Concurrent workers, each driving one job at a time. */
  inFlight: number;
  /** "overrun": actual spend 0.5-1.5x each estimate. "within-margin": total overrun kept under the safety margin. */
  phase: "overrun" | "within-margin";
  /** The pool the jobs reserve from (M6 adds "query"). Default "ingest". */
  pool?: Pool;
}

export interface DriverReport {
  requests: number;
  checks: number;
  refusals: Record<string, number>;
  violations: string[];
  /** The ledger's committed spend in the driven pool at the end. */
  committedMn: number;
  /** The sum of the driver's accepted, non-replayed commits. */
  driverCommittedMn: number;
  overrunMn: number;
  demandMn: number;
  maxInFlight: number;
  /** The UTC day changed during the run; accounting across a rollover is not checked. */
  dayRolled: boolean;
}

/** The overrun budget the within-margin phase may spend: below the 300 N margin, with headroom. */
const WITHIN_MARGIN_OVERRUN_MN = 250_000;

export async function runDriver(ledger: Ledger, opts: DriverOptions, cfg: LedgerConfig = DEFAULT_LEDGER_CONFIG): Promise<DriverReport> {
  const rng = mulberry32(opts.seed);
  const poolName: Pool = opts.pool ?? "ingest";
  const pool = poolBudgetMn(cfg, poolName);
  const report: DriverReport = { requests: 0, checks: 0, refusals: {}, violations: [], committedMn: 0, driverCommittedMn: 0, overrunMn: 0, demandMn: 0, maxInFlight: 0, dayRolled: false };
  const refused = new Set<string>();
  let overrunBudget = WITHIN_MARGIN_OVERRUN_MN;
  let startDay: string | null = null;
  let active = 0;

  const call = async <T>(f: () => Promise<T>): Promise<T> => {
    active++;
    report.maxInFlight = Math.max(report.maxInFlight, active);
    try {
      report.requests++;
      return await f();
    } finally {
      active--;
    }
  };

  const violate = (msg: string) => {
    if (report.violations.length < 50) report.violations.push(msg);
  };

  const check = async (after: string) => {
    const s: LedgerState = await call(() => ledger.snapshot());
    report.checks++;
    startDay ??= s.day;
    if (s.day !== startDay) {
      report.dayRolled = true;
      return;
    }
    const used = s.committedMn[poolName] + reservedMn(s, poolName);
    if (used > pool + s.overrunMn) violate(`accounting after ${after}: committed+held ${used} > pool ${pool} + overrun ${s.overrunMn}`);
    const keys = new Set(Object.values(s.reservations).map((r) => r.apiKey));
    for (const k of keys) {
      const beyond = Object.values(s.reservations).filter((r) => r.apiKey === k).reduce((a, r) => a + r.beyondHoldMn, 0);
      const ku = keyUsedMn(s, k);
      if (ku > cfg.keyQuotaMn + beyond) violate(`key ${k} after ${after}: used ${ku} > quota ${cfg.keyQuotaMn} + beyond-hold ${beyond}`);
    }
    for (const id of refused) {
      const r = s.reservations[id];
      if (r && r.status === "open" && r.heldMn > 0) violate(`refused-hold after ${after}: ${id} holds ${r.heldMn}`);
    }
    if (opts.phase === "within-margin" && s.committedMn.ingest + s.committedMn.query > cfg.capMn) violate(`cap after ${after}: committed ${s.committedMn.ingest + s.committedMn.query} > cap ${cfg.capMn}`);
  };

  const refuse = (id: string, reason: string) => {
    report.refusals[reason] = (report.refusals[reason] ?? 0) + 1;
    if (reason === "insufficient_pool" || reason === "key_quota" || reason === "exceeds_daily_budget") refused.add(id);
  };

  // Jobs are drawn up front so the work is the same whatever the interleaving.
  const jobs = Array.from({ length: opts.jobs }, (_, i) => {
    const r = rng.fork(`job${i}`);
    const amountMn = r.int(Math.floor(pool / 100), Math.floor((pool * 6) / 100));
    report.demandMn += amountMn;
    return { id: `${poolName === "ingest" ? "cj" : "cq"}${opts.seed}-${i}`, apiKey: `key${i % opts.keys}`, amountMn, rng: r };
  });

  const runJob = async (job: { id: string; apiKey: string; amountMn: number; rng: Rng }) => {
    const { rng: r } = job;
    const res = await call(() => ledger.reserve({ id: job.id, pool: poolName, apiKey: job.apiKey, amountMn: job.amountMn }));
    if (!res.ok) {
      refuse(job.id, res.reason);
      await check(`refused ${job.id}`);
      return;
    }
    await check(`reserve ${job.id}`);
    if (r.chance(0.1)) {
      const again = await call(() => ledger.reserve({ id: job.id, pool: poolName, apiKey: job.apiKey, amountMn: job.amountMn }));
      if (!again.ok || !again.replay) violate(`replay: reserve ${job.id} replay was not a no-op`);
    }
    const attempts = r.int(1, 5);
    let estimatesLeft = job.amountMn;
    let leftOpen = false;
    for (let a = 0; a < attempts; a++) {
      const estimateMn = Math.floor(estimatesLeft / (attempts - a));
      estimatesLeft -= estimateMn;
      const attemptId = `${job.id}:t${a}`;
      const b = await call(() => ledger.beginAttempt({ attemptId, reservationId: job.id, model: "m", step: `s${a}`, attemptNo: 1, estimateMn }));
      if (!b.ok) {
        refuse(attemptId, b.reason);
        continue;
      }
      if (r.chance(0.05)) {
        leftOpen = true; // a lost response: the attempt stays open
        continue;
      }
      let actualMn = Math.floor(estimateMn * (0.5 + r.next()));
      if (opts.phase === "within-margin" && actualMn > estimateMn) {
        const extra = Math.min(actualMn - estimateMn, overrunBudget);
        overrunBudget -= extra;
        actualMn = estimateMn + extra;
      }
      const c = await call(() => ledger.commitAttempt({ attemptId, actualMn }));
      if (c.ok && !c.replay) report.driverCommittedMn += actualMn;
      else if (!c.ok) refuse(attemptId, c.reason);
      await check(`commit ${attemptId}`);
      if (r.chance(0.1)) {
        const again = await call(() => ledger.commitAttempt({ attemptId, actualMn }));
        if (!again.ok || !again.replay) violate(`replay: commit ${attemptId} replay was not a no-op`);
      }
    }
    const rel = await call(() => ledger.release({ id: job.id }));
    if (!rel.ok && !(leftOpen && rel.reason === "open_attempts")) refuse(job.id, rel.reason);
    await check(`release ${job.id}`);
  };

  let next = 0;
  const worker = async () => {
    while (next < jobs.length) await runJob(jobs[next++]!);
  };
  await Promise.all(Array.from({ length: opts.inFlight }, worker));

  const end = await call(() => ledger.snapshot());
  report.committedMn = end.committedMn[poolName];
  report.overrunMn = end.overrunMn;
  if (!report.dayRolled && report.committedMn !== report.driverCommittedMn) {
    violate(`total: ledger committed ${report.committedMn} != driver's accepted commits ${report.driverCommittedMn}`);
  }
  return report;
}
