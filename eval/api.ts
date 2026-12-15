/** The production API target, loaded as `pnpm cli` loads it. Never printed. */
import { existsSync, readFileSync } from "node:fs";
import type { ApiTarget } from "../cli/whisper";

export function apiTarget(): ApiTarget {
  if (process.env["WHISPER_URL"] && process.env["WHISPER_KEY"]) return { url: process.env["WHISPER_URL"], token: process.env["WHISPER_KEY"] };
  if (existsSync(".whisper.json")) return JSON.parse(readFileSync(".whisper.json", "utf8")) as ApiTarget;
  throw new Error("set WHISPER_URL and WHISPER_KEY, or create .whisper.json");
}

export async function apiGet<T>(api: ApiTarget, path: string): Promise<T> {
  const res = await fetch(`${api.url}${path}`, { headers: { authorization: `Bearer ${api.token}` } });
  if (!res.ok) throw new Error(`GET ${path}: HTTP ${res.status}`);
  return (await res.json()) as T;
}
