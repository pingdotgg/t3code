import type { StudioTabStatus } from "@t3tools/contracts/studio";

import type { StudioFileSource, StudioFileWriteOutcome } from "./studioAutomationDispatch";
import type { StudioHostConnection } from "./studioHost";
import type { StudioSaveTarget } from "./studioDocumentLogic";

/** What a mounted app has told its tab: the part of a tab's status the app decides. */
export type StudioFrameStatus = Pick<
  StudioTabStatus,
  "appId" | "documentPath" | "dirty" | "files" | "api"
>;

/**
 * The Studio apps mounted in this window, by store scope (a tab's, or a Studio window's).
 * StudioPanel registers its live connection and status here; the agent-control host reads it to
 * run requests and to report the window's tabs.
 */
export interface StudioConnectionEntry {
  readonly connection: StudioHostConnection;
  readonly status: StudioFrameStatus;
  /** False while the app may still start its page API, so `status.api` false isn't final yet. */
  readonly apiSettled?: boolean;
}

const entries = new Map<string, StudioConnectionEntry>();
const listeners = new Set<() => void>();

const notify = () => {
  for (const listener of listeners) listener();
};

/** Sets or replaces a scope's entry; returns the unregister function. */
export function registerStudioConnection(scope: string, entry: StudioConnectionEntry): () => void {
  entries.set(scope, entry);
  notify();
  return () => {
    if (entries.get(scope) === entry) {
      entries.delete(scope);
      notify();
    }
  };
}

export function studioConnection(scope: string): StudioConnectionEntry | undefined {
  return entries.get(scope);
}

export function studioConnections(): ReadonlyMap<string, StudioConnectionEntry> {
  return entries;
}

export function subscribeStudioConnections(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Writes a file into the project through a scope's signed-save flow, without asking: agents' `saveTo`. */
export type StudioFileWriter = (
  target: StudioSaveTarget,
  bytes: ArrayBuffer,
  signal?: AbortSignal,
) => Promise<StudioFileWriteOutcome>;

const writers = new Map<string, StudioFileWriter>();

/** Set by each mounted app's document hook, so agent control saves through the same flow. */
export function registerStudioFileWriter(scope: string, writer: StudioFileWriter): () => void {
  writers.set(scope, writer);
  return () => {
    if (writers.get(scope) === writer) writers.delete(scope);
  };
}

export function studioFileWriter(scope: string): StudioFileWriter | undefined {
  return writers.get(scope);
}

/** Reads a workspace file's or chat attachment's bytes through a scope's document flow, for agent imports. */
export type StudioFileReader = (
  file: StudioFileSource,
  signal: AbortSignal,
) => Promise<ArrayBuffer>;

const readers = new Map<string, StudioFileReader>();

export function registerStudioFileReader(scope: string, reader: StudioFileReader): () => void {
  readers.set(scope, reader);
  return () => {
    if (readers.get(scope) === reader) readers.delete(scope);
  };
}

export function studioFileReader(scope: string): StudioFileReader | undefined {
  return readers.get(scope);
}

// A reload loses what an app has not saved. Not on desktop, where a prevented unload keeps the
// window open without a word.
if (typeof window !== "undefined" && window.desktopBridge === undefined) {
  window.addEventListener?.("beforeunload", (event) => {
    if ([...entries.values()].some((entry) => entry.status.dirty)) event.preventDefault();
  });
}

/**
 * How long after an agent's call a save still counts as that call's: an app hands over what a
 * command wrote at its next frame, after it answered.
 */
const AGENT_CALL_SAVE_GRACE_MS = 3_000;

/** Per scope: agent calls running, and when the last one's grace ends. */
const agentCalls = new Map<string, { running: number; until: number }>();

/** Marks `scope` as in an agent's call until the returned release runs, plus the grace. */
export function beginStudioAgentCall(scope: string): () => void {
  const calls = agentCalls.get(scope) ?? { running: 0, until: 0 };
  calls.running += 1;
  agentCalls.set(scope, calls);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    calls.running -= 1;
    calls.until = Date.now() + AGENT_CALL_SAVE_GRACE_MS;
  };
}

/** Whether an agent's call to `scope` runs now, or ended within the grace. */
export function studioAgentCallActive(scope: string): boolean {
  const calls = agentCalls.get(scope);
  if (calls === undefined) return false;
  if (calls.running > 0 || Date.now() < calls.until) return true;
  agentCalls.delete(scope);
  return false;
}
