/** What is left of M7's spend caps, worked out from recorded spend rather than hand-kept constants. */

/** The production check's allowance: the owner-approved cap given as --cap=<N>, less what M7 has spent. Refuses a missing cap. */
export function productionLeftN(capArg: string | undefined, spentN: number): number {
  const cap = capArg === undefined ? Number.NaN : Number(capArg);
  if (!Number.isFinite(cap)) throw new Error("pass the owner-approved production cap as --cap=<N>; the check will not run without one");
  return cap - spentN;
}

/** The test environment's allowance: the cap less the Reported N of every row in docs/integration-spend.md dated at or after `since` (UTC, "YYYY-MM-DD HH:MM"). */
export function testEnvLeftN(capN: number, spendLog: string, since: string): number {
  let spent = 0;
  for (const line of spendLog.split(/\r?\n/)) {
    const m = /^\| (\d{4}-\d\d-\d\d \d\d:\d\d) \|[^|]*\|[^|]*\| ([\d.]+) \|\s*$/.exec(line);
    if (m && m[1]! >= since) spent += Number(m[2]);
  }
  return capN - spent;
}
