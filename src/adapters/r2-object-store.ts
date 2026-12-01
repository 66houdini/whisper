/** ObjectStore over R2: step outputs as JSON text, under the deterministic keys core chooses. */
import type { ObjectStore } from "../core/ports";
import type { R2Like } from "./bindings";

export class R2ObjectStore implements ObjectStore {
  constructor(private readonly bucket: R2Like) {}

  async put(key: string, value: string): Promise<void> {
    await this.bucket.put(key, value);
  }

  async get(key: string): Promise<string | null> {
    const o = await this.bucket.get(key);
    return o ? o.text() : null;
  }
}
