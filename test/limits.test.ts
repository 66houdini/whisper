import { describe, expect, it } from "vitest";
import { LIMITS, MODELS } from "../config/limits";

describe("config/limits", () => {
  for (const [key, f] of Object.entries(LIMITS)) {
    it(`${key} is sourced`, () => {
      expect(f.sourceUrl).toMatch(/^https:\/\/developers\.cloudflare\.com\//);
      expect(f.checkedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(["verified", "unverified", "conflict"]).toContain(f.status);
      if (f.status !== "verified") expect(f.note).toBeTruthy();
    });
  }

  it("design-critical values", () => {
    expect(LIMITS["workersAi.neuronsPerDay"]!.value).toBe(10000);
    expect(LIMITS["workflows.stepsPerInstance"]!.value).toBe(1024);
    expect(LIMITS["workers.cpuMsPerRequest"]!.value).toBe(10);
    expect(LIMITS["embed.dimensions"]!.value).toBe(768);
  });

  it("records the M3 D1 and Workflows limits, checked on 2026-12-01", () => {
    const keys = ["d1.queriesPerInvocation", "d1.rowsReadPerDay", "d1.rowsWrittenPerDay", "d1.maxDbMb", "d1.maxBoundParams", "d1.maxStatementBytes", "workflows.defaultStepRetries", "workflows.createDuplicate"];
    for (const k of keys) {
      expect(LIMITS[k], k).toBeDefined();
      expect(LIMITS[k]!.checkedOn, k).toBe("2026-12-01");
    }
    expect(LIMITS["d1.queriesPerInvocation"]!.value).toBe(50);
  });

  it("model IDs are Workers AI catalog IDs", () => {
    for (const id of Object.values(MODELS)) expect(id).toMatch(/^@cf\/[a-z0-9-]+\/[a-z0-9.-]+$/);
  });
});
