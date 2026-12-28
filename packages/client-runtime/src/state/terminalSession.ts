import { ThreadId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type TerminalAttachStreamEvent,
  type TerminalMetadataStreamEvent,
  type TerminalSessionSnapshot,
  type TerminalSummary,
  DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
} from "@t3tools/contracts/terminal";
import {
  appendOutput,
  clearOutput,
  EMPTY_TERMINAL_OUTPUT_STATE,
  resetOutput,
  type TerminalOutputState,
} from "./terminalOutput.ts";
import type * as AsyncResult from "effect/reactivity/AsyncResult";

export {
  INITIAL_TERMINAL_OUTPUT_CURSOR,
  readTerminalOutputUpdate,
  terminalOutputReplay,
  terminalOutputText,
  type TerminalOutputCursor,
  type TerminalOutputState,
  type TerminalOutputUpdate,
} from "./terminalOutput.ts";
export { DEFAULT_MAX_TERMINAL_BUFFER_BYTES } from "@t3tools/contracts/terminal";

/** The PTY grid every renderer of a shared terminal draws. */
export interface TerminalGrid {
  readonly cols: number;
  readonly rows: number;
}

export interface TerminalSessionState {
  readonly summary: TerminalSummary | null;
  readonly pid: number | null;
  readonly supportsConditionalWrites: boolean;
  readonly output: TerminalOutputState;
  /** Null when the server predates shared terminal geometry. */
  readonly grid: TerminalGrid | null;
  readonly status: TerminalSessionSnapshot["status"] | "closed";
  readonly error: string | null;
  readonly hasRunningSubprocess: boolean;
  readonly updatedAt: string | null;
  readonly version: number;
  readonly lifecycleVersion: number;
  readonly attachGeneration: number;
  readonly sessionGeneration: string | null;
  readonly lastSequence: number | null;
}

export interface TerminalBufferState {
  readonly pid: number | null;
  readonly supportsConditionalWrites: boolean;
  readonly output: TerminalOutputState;
  readonly grid: TerminalGrid | null;
  readonly status: TerminalSessionSnapshot["status"] | "closed";
  readonly error: string | null;
  readonly updatedAt: string | null;
  readonly version: number;
  readonly lifecycleVersion: number;
  readonly attachGeneration: number;
  readonly sessionGeneration: string | null;
  readonly lastSequence: number | null;
}

export interface KnownTerminalSessionTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly terminalId: string;
}

export interface KnownTerminalSession {
  readonly target: KnownTerminalSessionTarget;
  readonly state: TerminalSessionState;
}

export function selectRunningSubprocessTerminalIds(
  sessions: ReadonlyArray<KnownTerminalSession>,
): ReadonlyArray<string> {
  return sessions
    .filter((session) => session.state.hasRunningSubprocess)
    .map((session) => session.target.terminalId);
}

export type ThreadArchiveConfirmation =
  | { readonly kind: "none" }
  | { readonly kind: "archive" }
  | {
      readonly kind: "running-terminals";
      readonly sessions: ReadonlyArray<KnownTerminalSession>;
    }
  | { readonly kind: "terminal-state-unavailable" };

/** Resolves which archive confirmation a client should present for the terminal state it has. */
export function resolveThreadArchiveConfirmation(input: {
  readonly settings: {
    readonly confirmThreadArchive: boolean;
    readonly confirmTerminalClose: boolean;
  };
  readonly sessions: ReadonlyArray<KnownTerminalSession> | null;
}): ThreadArchiveConfirmation {
  if (!input.settings.confirmTerminalClose) {
    return input.settings.confirmThreadArchive ? { kind: "archive" } : { kind: "none" };
  }
  if (input.sessions === null) return { kind: "terminal-state-unavailable" };
  const running = input.sessions.filter((session) => session.state.hasRunningSubprocess);
  if (running.length > 0) return { kind: "running-terminals", sessions: running };
  return input.settings.confirmThreadArchive ? { kind: "archive" } : { kind: "none" };
}

export const EMPTY_TERMINAL_BUFFER_STATE = Object.freeze<TerminalBufferState>({
  pid: null,
  supportsConditionalWrites: false,
  output: EMPTY_TERMINAL_OUTPUT_STATE,
  grid: null,
  status: "closed",
  error: null,
  updatedAt: null,
  version: 0,
  lifecycleVersion: 0,
  attachGeneration: 0,
  sessionGeneration: null,
  lastSequence: null,
});

export const EMPTY_TERMINAL_SESSION_STATE = Object.freeze<TerminalSessionState>({
  summary: null,
  pid: null,
  supportsConditionalWrites: false,
  output: EMPTY_TERMINAL_OUTPUT_STATE,
  grid: null,
  status: "closed",
  error: null,
  hasRunningSubprocess: false,
  updatedAt: null,
  version: 0,
  lifecycleVersion: 0,
  attachGeneration: 0,
  sessionGeneration: null,
  lastSequence: null,
});

let terminalAttachGeneration = 0;

/** A reinstalled attach stream must not reuse an old renderer's output cursor. */
export function nextTerminalAttachSeedState(): TerminalBufferState {
  return {
    ...EMPTY_TERMINAL_BUFFER_STATE,
    output: {
      ...EMPTY_TERMINAL_OUTPUT_STATE,
      generation: ++terminalAttachGeneration,
    },
  };
}

function nextSequence(current: number | null, sequence: number | undefined): number | null {
  if (sequence === undefined) return current;
  return current === null || sequence > current ? sequence : current;
}

function terminalBufferStateFromSnapshot(
  snapshot: TerminalSessionSnapshot,
  maxBufferBytes: number,
  current: TerminalBufferState = EMPTY_TERMINAL_BUFFER_STATE,
): TerminalBufferState {
  return {
    pid: snapshot.pid,
    supportsConditionalWrites: snapshot.supportsConditionalWrites === true,
    output: resetOutput(current.output, snapshot, maxBufferBytes),
    grid: nextGrid(current.grid, snapshot),
    status: snapshot.status,
    error: snapshot.error ?? null,
    updatedAt: snapshot.updatedAt,
    version: current.version + 1,
    lifecycleVersion: current.lifecycleVersion,
    attachGeneration: current.attachGeneration + 1,
    sessionGeneration: snapshot.sessionGeneration ?? null,
    lastSequence: snapshot.sequence ?? null,
  };
}

function nextGrid(
  current: TerminalGrid | null,
  source: { readonly cols?: number | undefined; readonly rows?: number | undefined },
): TerminalGrid | null {
  if (source.cols === undefined || source.rows === undefined) return current;
  return current?.cols === source.cols && current.rows === source.rows
    ? current
    : { cols: source.cols, rows: source.rows };
}

function latestTimestamp(left: string | null, right: string | null): string | null {
  if (left === null) return right;
  if (right === null) return left;
  return Date.parse(left) >= Date.parse(right) ? left : right;
}

export function combineTerminalSessionState(
  summary: TerminalSummary | null,
  buffer: TerminalBufferState,
): TerminalSessionState {
  return {
    summary,
    pid: buffer.pid,
    supportsConditionalWrites: buffer.supportsConditionalWrites,
    output: buffer.output,
    grid: buffer.grid,
    status: buffer.version > 0 ? buffer.status : (summary?.status ?? buffer.status),
    error: buffer.error,
    hasRunningSubprocess: summary?.hasRunningSubprocess ?? false,
    updatedAt: latestTimestamp(summary?.updatedAt ?? null, buffer.updatedAt),
    version: buffer.version,
    lifecycleVersion: buffer.lifecycleVersion,
    attachGeneration: buffer.attachGeneration,
    sessionGeneration: buffer.sessionGeneration,
    lastSequence: buffer.lastSequence,
  };
}

/** Turns a terminal metadata snapshot into the sessions belonging to one thread. */
function knownTerminalSessionsFromMetadata(
  metadata: ReadonlyArray<TerminalSummary> | null,
  environmentId: EnvironmentId,
  threadId: ThreadId,
): ReadonlyArray<KnownTerminalSession> | null {
  if (metadata === null) return null;
  return metadata
    .filter((summary) => summary.threadId === threadId)
    .map((summary) => ({
      target: {
        environmentId,
        threadId: ThreadId.make(summary.threadId),
        terminalId: summary.terminalId,
      },
      state: combineTerminalSessionState(summary, EMPTY_TERMINAL_BUFFER_STATE),
    }))
    .sort((left, right) =>
      left.target.terminalId.localeCompare(right.target.terminalId, undefined, { numeric: true }),
    );
}

/** Reads terminal metadata for archive confirmation, preserving unavailable cold-start state. */
export function knownTerminalSessionsFromMetadataResult(
  metadata: AsyncResult.AsyncResult<ReadonlyArray<TerminalSummary>, unknown>,
  environmentId: EnvironmentId,
  threadId: ThreadId,
): ReadonlyArray<KnownTerminalSession> | null {
  if (metadata._tag === "Initial") return null;
  return metadata._tag === "Success"
    ? knownTerminalSessionsFromMetadata(metadata.value, environmentId, threadId)
    : null;
}

export function applyTerminalAttachStreamEvent(
  current: TerminalBufferState,
  event: TerminalAttachStreamEvent,
  maxBufferBytes = DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
): TerminalBufferState {
  switch (event.type) {
    case "snapshot": {
      if (current.version === 0) {
        return terminalBufferStateFromSnapshot(event.snapshot, maxBufferBytes, current);
      }
      if (
        event.snapshot.incremental === true &&
        event.snapshot.sessionGeneration !== undefined &&
        current.sessionGeneration === event.snapshot.sessionGeneration
      ) {
        const alreadyApplied =
          event.snapshot.sequence !== undefined &&
          current.lastSequence !== null &&
          event.snapshot.sequence <= current.lastSequence;
        return {
          ...current,
          pid: event.snapshot.pid,
          supportsConditionalWrites: event.snapshot.supportsConditionalWrites === true,
          output:
            !alreadyApplied && event.snapshot.history.length > 0
              ? appendOutput(current.output, event.snapshot.history, maxBufferBytes)
              : current.output,
          grid: nextGrid(current.grid, event.snapshot),
          status: event.snapshot.status,
          error: event.snapshot.error ?? null,
          updatedAt: event.snapshot.updatedAt,
          version: current.version + 1,
          attachGeneration: current.attachGeneration + 1,
          sessionGeneration: event.snapshot.sessionGeneration,
          lastSequence: nextSequence(current.lastSequence, event.snapshot.sequence),
        };
      }
      // A later full snapshot is a new server attachment, as after a socket reconnect or eviction.
      // It starts a new generation because viewers replay their measured grid once per generation.
      const reattached = {
        ...current,
        output: { ...current.output, generation: ++terminalAttachGeneration },
      };
      return {
        ...terminalBufferStateFromSnapshot(event.snapshot, maxBufferBytes, reattached),
        lifecycleVersion: current.lifecycleVersion + 1,
      };
    }
    case "restarted":
      return {
        ...terminalBufferStateFromSnapshot(event.snapshot, maxBufferBytes, current),
        lifecycleVersion: current.lifecycleVersion + 1,
      };
    case "output":
      if (
        event.sequence !== undefined &&
        current.lastSequence !== null &&
        event.sequence <= current.lastSequence
      ) {
        return current;
      }
      return {
        ...current,
        output: appendOutput(current.output, event.data, maxBufferBytes),
        status: current.status === "closed" ? "running" : current.status,
        error: null,
        version: current.version + 1,
        lastSequence: nextSequence(current.lastSequence, event.sequence),
      };
    case "cleared":
      return {
        ...current,
        output: clearOutput(current.output, maxBufferBytes, event.pendingControlSequence),
        error: null,
        version: current.version + 1,
        // Clear rotates the server's generation; drop the old token until the next snapshot.
        sessionGeneration: null,
        lastSequence: null,
      };
    case "exited":
      return {
        ...current,
        status: "exited",
        error: null,
        version: current.version + 1,
      };
    case "closed":
      return {
        ...current,
        status: "closed",
        error: null,
        version: current.version + 1,
        sessionGeneration: null,
        lastSequence: null,
      };
    case "error":
      return {
        ...current,
        status: "error",
        error: event.message,
        version: current.version + 1,
      };
    case "activity": {
      const grid = nextGrid(current.grid, event);
      return grid === current.grid ? current : { ...current, grid };
    }
  }
}

export function applyTerminalMetadataStreamEvent(
  current: ReadonlyArray<TerminalSummary>,
  event: TerminalMetadataStreamEvent,
): ReadonlyArray<TerminalSummary> {
  if (event.type === "snapshot") {
    return event.terminals;
  }
  if (event.type === "remove") {
    return current.filter(
      (terminal) =>
        terminal.threadId !== event.threadId || terminal.terminalId !== event.terminalId,
    );
  }
  const next = current.filter(
    (terminal) =>
      terminal.threadId !== event.terminal.threadId ||
      terminal.terminalId !== event.terminal.terminalId,
  );
  return [...next, event.terminal];
}
