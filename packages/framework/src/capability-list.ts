import type {PodCapabilityId} from "./targets.ts";

// Read the host every time. Only reuse the parsed names for an identical
// payload, including hosts that change capabilities during the same session.
let previous: string | undefined;
let names: readonly PodCapabilityId[] = [];
export function includesCapability(raw: string, id: PodCapabilityId): boolean {
  if (previous !== undefined && raw === previous) return names.includes(id);
  const parsed = JSON.parse(raw) as PodCapabilityId[];
  const present = parsed.includes(id);
  if (typeof raw === "string" && raw.length <= 8192 && Array.isArray(parsed)) {
    previous = raw;
    names = parsed;
  }
  return present;
}
