import { describe, expect, it } from "vitest";
import { checkProductionJobs, faithfulnessPicks, matchReturned } from "../../eval/real-path";

const corpusJobs = ["j_a", "j_b", "j_c", "j_d"];

describe("real-path check", () => {
  it("real-path check refuses when production jobs differ from the corpus", () => {
    const ready = (id: string) => ({ id, state: "ready" });
    expect(checkProductionJobs(corpusJobs.map(ready), corpusJobs)).toEqual({ ok: true });
    expect(checkProductionJobs([...corpusJobs.map(ready), ready("j_extra")], corpusJobs).ok).toBe(false);
    expect(checkProductionJobs(corpusJobs.slice(1).map(ready), corpusJobs).ok).toBe(false);
    expect(checkProductionJobs([...corpusJobs.slice(1).map(ready), { id: "j_a", state: "transcribing" }], corpusJobs).ok).toBe(false);
  });

  it("maps a returned chunk to the offline sentence chunk with the same job and times", () => {
    const chunks = [
      { gid: 0, item: "a", chunk: { index: 0, text: "x", startSec: 0, endSec: 10.5, tokenCount: 1 } },
      { gid: 1, item: "b", chunk: { index: 0, text: "y", startSec: 0, endSec: 9.25, tokenCount: 1 } },
    ];
    const jobOf = { a: "j_a", b: "j_b" };
    expect(matchReturned({ jobId: "j_b", startSec: 0, endSec: 9.249 }, chunks, jobOf)).toBe(1);
    expect(matchReturned({ jobId: "j_b", startSec: 3, endSec: 9.25 }, chunks, jobOf)).toBeNull();
  });

  it("faithfulness picks the first three answerable questions of each item by id, plus three more from the item with the most book words", () => {
    const qs = ["a", "b"].flatMap((item) => Array.from({ length: 7 }, (_, i) => ({ id: `${item}-0${i + 1}`, item, kind: "answerable" as const })));
    expect(faithfulnessPicks(qs, "b").map((q) => q.id)).toEqual(["a-01", "a-02", "a-03", "b-01", "b-02", "b-03", "b-04", "b-05", "b-06"]);
  });
});
