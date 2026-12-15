import { describe, expect, it } from "vitest";
import { onQueueMessage } from "../../src/core/admission";
import { CHUNKER_VERSION, vectorIdFor } from "../../src/core/ids";
import { reservationIdFor } from "../../src/core/ingest";
import { THREE, world } from "./world";

describe("per-key namespaces", () => {
  it("admission: two keys, same hash, two independent jobs", async () => {
    const w = world();
    const manifest = THREE();
    const a = await w.submit(manifest, "k1");
    const b = await w.submit(manifest, "k2");
    if (!a.ok || !b.ok) throw new Error("submit failed");
    expect(a.existing || b.existing).toBe(false);
    expect(a.jobId).not.toBe(b.jobId);
    // Same key again: deduplicated as before.
    const again = await w.submit(manifest, "k1");
    expect(again).toMatchObject({ ok: true, jobId: a.jobId, existing: true });

    expect(await onQueueMessage({ jobId: a.jobId }, w.admission)).toBe("started");
    expect(await onQueueMessage({ jobId: b.jobId }, w.admission)).toBe("started");
    const ja = (await w.jobs.get(a.jobId))!;
    const jb = (await w.jobs.get(b.jobId))!;
    expect(await w.ledger.reservationStatus(reservationIdFor(ja))).toBe("open");
    expect(await w.ledger.reservationStatus(reservationIdFor(jb))).toBe("open");
    const ids = (j: typeof ja) => j.manifest.chunks.map((_, i) => vectorIdFor(j.id, CHUNKER_VERSION, i));
    expect(ids(ja).filter((x) => ids(jb).includes(x))).toEqual([]);
  });
});
