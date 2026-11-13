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

  it("model IDs are Workers AI catalog IDs", () => {
    for (const id of Object.values(MODELS)) expect(id).toMatch(/^@cf\/[a-z0-9-]+\/[a-z0-9.-]+$/);
  });
});
