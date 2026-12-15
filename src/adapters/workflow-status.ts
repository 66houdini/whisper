/** Workflow instance status for the sweep (M5), over the Workflows binding. */
import type { InstanceStatus } from "../core/admission";

const KNOWN_STATUSES = new Set<InstanceStatus>(["queued", "running", "paused", "errored", "terminated", "complete", "waiting", "waitingForPause", "unknown"]);

/**
 * Two binding calls per instance (get, then status), so a sweep page of 20 makes 40: calls to Cloudflare
 * services, within the 1,000 per invocation. A get that throws (most often: no such instance) reads as
 * "unknown", which only re-issues an idempotent start. A status that cannot be read, or one this code
 * does not know, reads as "running": the job is left alone until a later sweep.
 */
export async function instanceStatuses(binding: { get(id: string): Promise<{ status(): Promise<{ status: string }> }> }, ids: string[]): Promise<InstanceStatus[]> {
  return Promise.all(
    ids.map(async (id): Promise<InstanceStatus> => {
      let instance;
      try {
        instance = await binding.get(id);
      } catch {
        return "unknown";
      }
      try {
        const { status } = await instance.status();
        return KNOWN_STATUSES.has(status as InstanceStatus) ? (status as InstanceStatus) : "running";
      } catch (e) {
        console.error(JSON.stringify({ event: "workflow_status_failed", id, message: e instanceof Error ? e.message : String(e) }));
        return "running";
      }
    }),
  );
}
