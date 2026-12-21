import { useSyncExternalStore } from "react";

export type McpAppToolDecision = "allow" | "deny";

export interface McpAppToolDecisionEntry {
  readonly server: string;
  readonly tool: string;
  readonly decision: McpAppToolDecision;
}

const STORAGE_KEY = "cue:mcp-app-tool-decisions";

const listeners = new Set<() => void>();
let cachedRaw: string | null | undefined;
let cachedDecisions: ReadonlyMap<string, McpAppToolDecision> = new Map();
let cachedEntries: ReadonlyArray<McpAppToolDecisionEntry> = [];

function decisionKey(server: string, tool: string): string {
  return JSON.stringify([server, tool]);
}

function parseDecisionKey(key: string): readonly [string, string] | null {
  try {
    const parsed: unknown = JSON.parse(key);
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "string" &&
      typeof parsed[1] === "string" &&
      parsed[0].length > 0 &&
      parsed[1].length > 0
    ) {
      return [parsed[0], parsed[1]];
    }
  } catch {
    return null;
  }
  return null;
}

function readStorage():
  | { readonly available: true; readonly raw: string | null }
  | { readonly available: false } {
  if (typeof globalThis.localStorage === "undefined") return { available: false };
  if (typeof globalThis.localStorage.getItem !== "function") return { available: false };
  try {
    return { available: true, raw: globalThis.localStorage.getItem(STORAGE_KEY) };
  } catch {
    return { available: false };
  }
}

function syncFromStorage(): ReadonlyMap<string, McpAppToolDecision> {
  const result = readStorage();
  if (!result.available) return cachedDecisions;
  if (result.raw === cachedRaw) return cachedDecisions;
  cachedRaw = result.raw;
  const next = new Map<string, McpAppToolDecision>();
  const entries: Array<McpAppToolDecisionEntry> = [];
  if (result.raw !== null) {
    try {
      const parsed: unknown = JSON.parse(result.raw);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [key, value] of Object.entries(parsed)) {
          if (value !== "allow" && value !== "deny") continue;
          const parts = parseDecisionKey(key);
          if (parts === null) continue;
          const normalizedKey = decisionKey(parts[0], parts[1]);
          next.set(normalizedKey, value);
          entries.push({ server: parts[0], tool: parts[1], decision: value });
        }
      }
    } catch {
      // Ignore corrupt localStorage entries.
    }
  }
  entries.sort(
    (left, right) => left.server.localeCompare(right.server) || left.tool.localeCompare(right.tool),
  );
  cachedDecisions = next;
  cachedEntries = entries;
  return cachedDecisions;
}

function writeDecisions(next: ReadonlyMap<string, McpAppToolDecision>): void {
  const serialized = next.size === 0 ? null : JSON.stringify(Object.fromEntries(next.entries()));
  if (
    typeof globalThis.localStorage !== "undefined" &&
    typeof globalThis.localStorage.setItem === "function" &&
    typeof globalThis.localStorage.removeItem === "function"
  ) {
    try {
      if (serialized === null) globalThis.localStorage.removeItem(STORAGE_KEY);
      else globalThis.localStorage.setItem(STORAGE_KEY, serialized);
    } catch {
      // Fall back to in-memory cache when storage is unavailable.
    }
  }
  cachedRaw = serialized;
  cachedDecisions = next;
  const entries: Array<McpAppToolDecisionEntry> = [];
  for (const [key, decision] of next) {
    const parts = parseDecisionKey(key);
    if (parts !== null) entries.push({ server: parts[0], tool: parts[1], decision });
  }
  entries.sort(
    (left, right) => left.server.localeCompare(right.server) || left.tool.localeCompare(right.tool),
  );
  cachedEntries = entries;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (typeof window !== "undefined") {
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === STORAGE_KEY) {
        syncFromStorage();
        listener();
      }
    };
    window.addEventListener("storage", onStorage);
    return () => {
      listeners.delete(listener);
      window.removeEventListener("storage", onStorage);
    };
  }
  return () => {
    listeners.delete(listener);
  };
}

function getEntriesSnapshot(): ReadonlyArray<McpAppToolDecisionEntry> {
  syncFromStorage();
  return cachedEntries;
}

export function readMcpAppToolDecision(
  server: string,
  tool: string,
): McpAppToolDecision | undefined {
  return syncFromStorage().get(decisionKey(server, tool));
}

function setMcpAppToolDecision(server: string, tool: string, decision: McpAppToolDecision): void {
  const next = new Map(syncFromStorage());
  next.set(decisionKey(server, tool), decision);
  writeDecisions(next);
}

export function revokeMcpAppToolDecision(server: string, tool: string): void {
  const key = decisionKey(server, tool);
  const current = syncFromStorage();
  if (!current.has(key)) return;
  const next = new Map(current);
  next.delete(key);
  writeDecisions(next);
}

export function clearMcpAppToolDecisions(): void {
  if (syncFromStorage().size === 0) return;
  writeDecisions(new Map());
}

export function useMcpAppToolDecisions(): ReadonlyArray<McpAppToolDecisionEntry> {
  return useSyncExternalStore(subscribe, getEntriesSnapshot, getEntriesSnapshot);
}

export interface McpAppToolPromptResult {
  readonly confirmed: boolean;
  readonly remembered: boolean;
}

type InFlightPromptOutcome =
  | { readonly kind: "remembered"; readonly allowed: boolean }
  | { readonly kind: "declined-burst" }
  | { readonly kind: "approved-once" };

const inFlightPrompts = new Map<string, Promise<InFlightPromptOutcome>>();

/**
 * Checks stored decisions and coalesces concurrent approval bursts for the same
 * `(server, tool)` so multiple widgets mounting or pinging at once only prompt once.
 */
export async function authorizeMcpAppToolCall(
  server: string,
  tool: string,
  prompt: () => Promise<McpAppToolPromptResult>,
): Promise<boolean> {
  const key = decisionKey(server, tool);
  while (true) {
    const remembered = readMcpAppToolDecision(server, tool);
    if (remembered !== undefined) return remembered === "allow";

    const existing = inFlightPrompts.get(key);
    if (existing !== undefined) {
      const outcome = await existing;
      if (outcome.kind === "remembered") return outcome.allowed;
      if (outcome.kind === "declined-burst") return false;
      // One-time allow only approves the prompt the user saw; re-check for this caller.
      continue;
    }

    let resolveOutcome!: (outcome: InFlightPromptOutcome) => void;
    const gate = new Promise<InFlightPromptOutcome>((resolve) => {
      resolveOutcome = resolve;
    });
    inFlightPrompts.set(key, gate);
    try {
      const result = await prompt();
      if (result.remembered) {
        setMcpAppToolDecision(server, tool, result.confirmed ? "allow" : "deny");
        resolveOutcome({ kind: "remembered", allowed: result.confirmed });
        return result.confirmed;
      }
      if (!result.confirmed) {
        resolveOutcome({ kind: "declined-burst" });
        return false;
      }
      resolveOutcome({ kind: "approved-once" });
      return true;
    } catch (error) {
      resolveOutcome({ kind: "declined-burst" });
      throw error;
    } finally {
      if (inFlightPrompts.get(key) === gate) {
        inFlightPrompts.delete(key);
      }
    }
  }
}

export function resetMcpAppToolDecisionsForTests(): void {
  inFlightPrompts.clear();
  writeDecisions(new Map());
}
