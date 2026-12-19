import { isTauriRuntime } from "./backend-runtime";

const DEMO_SESSION_KEY = "terminal-workspace-demo";

function readDemoWorkspace(): boolean {
  if (typeof window === "undefined" || !window.location || isTauriRuntime()) {
    return false;
  }
  const requested = new URLSearchParams(window.location.search).get("demo");
  if (requested === "1" || requested === "0") {
    window.sessionStorage.setItem(DEMO_SESSION_KEY, requested);
  }
  return window.sessionStorage.getItem(DEMO_SESSION_KEY) === "1";
}

// The browser demo is a separate tab-local workspace. Changing profiles
// requires a full navigation so running sessions and store objects cannot cross over.
export const demoWorkspace = readDemoWorkspace();

function recordContent(record: unknown) {
  return JSON.stringify(record, (_key, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)))
      : value
  );
}

/** Only remove exact built-ins. A reused ID or edited record is user data. */
export function withoutUntouchedSamples<T extends { id: string }>(records: T[], samples: T[]): T[] {
  if (demoWorkspace) return records;
  const sampleById = new Map(samples.map((record) => [record.id, recordContent(record)]));
  return records.filter((record) => !sampleById.has(record.id) || sampleById.get(record.id) !== recordContent(record));
}
