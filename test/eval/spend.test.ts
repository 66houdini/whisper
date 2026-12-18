import { describe, expect, it } from "vitest";
import { productionLeftN, testEnvLeftN } from "../../eval/spend";

describe("spend guards", () => {
  it("the production check refuses to start without a finite --cap", () => {
    expect(() => productionLeftN(undefined, 1811.27)).toThrow(/--cap/);
    expect(() => productionLeftN("abc", 1811.27)).toThrow(/--cap/);
    expect(productionLeftN("1830", 1811.27)).toBeCloseTo(18.73, 6);
  });

  it("the test-environment allowance is the cap less every logged run since M7 began", () => {
    const log = [
      "| Date (UTC) | Run | Estimated N | Reported N |",
      "|---|---|---|---|",
      "| 2026-12-15 20:20 | d1b118cf (end to end) | 197.06 | 114.03 |",
      "| 2026-12-15 23:40 | 14339b03 | 4.57 | 4.46 |",
      "| 2026-12-16 00:34 | 6da475f9 (M7 wer-compare) | 526.62 | 526.62 |",
      "| 2026-12-16 00:52 | bad587ab (M7 retrieval sentence) | 171.04 | 44.45 |",
      "**M6 (2026-12-15), approved up to 155 N.** prose with | pipes | 9.99 | 9.99",
    ].join("\n");
    expect(testEnvLeftN(870, log, "2026-12-15 23:30")).toBeCloseTo(870 - 4.46 - 526.62 - 44.45, 6);
  });
});
