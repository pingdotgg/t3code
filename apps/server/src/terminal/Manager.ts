// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto digest is effectful; a sync hash keeps historyPath a plain function.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- an aborted executable probe must not wait for the child to exit a stalled mount.
import * as NodeChildProcess from "node:child_process";

import { withTerminalLease } from "../workspace/workspaceLease.ts";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ResourceMonitorProcessTableEntry } from "@t3tools/contracts/resourceTelemetry";
import { ClaudeSettings, CodexSettings } from "@t3tools/contracts/settings";
import {
  DEFAULT_TERMINAL_ID,
  DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
  isTerminalInterrupt,
  retainTerminalSnapshotHistory,
  TERMINAL_SEQUENCE_GROUND,
  TERMINAL_BRACKETED_PASTE_END,
  TERMINAL_BRACKETED_PASTE_START,
  terminalSequenceEnd,
  terminalSequenceStateAfter,
  TerminalCwdError,
  TerminalCwdNotDirectoryError,
  TerminalCwdNotFoundError,
  TerminalCwdStatError,
  TerminalError,
  TerminalHistoryError,
  TerminalNotRunningError,
  TerminalProcessChangedError,
  TerminalProviderInstanceNotFoundError,
  TerminalProviderEnvironmentError,
  TerminalResizeError,
  TerminalSessionLookupError,
  TerminalWriteError,
  type TerminalAttachInput,
  type TerminalAttachStreamEvent,
  type TerminalClearInput,
  type TerminalCloseInput,
  type TerminalEvent,
  type TerminalMetadataStreamEvent,
  type TerminalOpenInput,
  type TerminalObserveInput,
  type TerminalResizeInput,
  type TerminalSessionSnapshot,
  type TerminalSessionStatus,
  type TerminalSummary,
  type TerminalWriteInput,
} from "@t3tools/contracts/terminal";
import { makeKeyedCoalescingWorker } from "@t3tools/shared/KeyedCoalescingWorker";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { AgentScope } from "@t3tools/shared/AgentScope";
import { stripAppImageRuntimeEnv } from "@t3tools/shared/appImageRuntimeEnv";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution, mergePathEntries } from "@t3tools/shared/shell";

import { acpRegistryManagedBinaryDirectories } from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import { getTerminalLabel } from "@t3tools/shared/terminalLabels";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import { writeTerminalBrowserCommand } from "./browserCommand.ts";
import {
  mergeProviderInstanceEnvironment,
  withVendorCliInstallPath,
} from "@t3tools/provider-core/server/instanceEnvironment";
import {
  resolveCodexHomeLayout,
  withCodexSqliteHome,
} from "../provider/Drivers/CodexHomeLayout.ts";
import { makeClaudeEnvironment } from "../provider/Drivers/ClaudeHome.ts";
import type { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import * as ServerSettings from "../serverSettings.ts";
import { increment, terminalSessionsTotal } from "../observability/Metrics.ts";
import { expandHomeVariable } from "@t3tools/provider-core/server/pathExpansion";
import * as ProcessRunner from "../processRunner.ts";
import * as WindowsProcessTable from "../process/windowsProcessTable.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as NativeTelemetryClient from "../resourceTelemetry/NativeTelemetryClient.ts";
import { lineEditorReading, waitForShellQuiet } from "./shellReadiness.ts";
import { terminalOutputStream } from "./OutputProtocol.ts";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";

export {
  TerminalCwdError,
  TerminalCwdNotDirectoryError,
  TerminalCwdNotFoundError,
  TerminalCwdStatError,
  TerminalError,
  TerminalHistoryError,
  TerminalNotRunningError,
  TerminalProviderInstanceNotFoundError,
  TerminalProviderEnvironmentError,
  TerminalResizeError,
  TerminalSessionLookupError,
  TerminalWriteError,
};

const DEFAULT_HISTORY_LINE_LIMIT = 5_000;
const DEFAULT_HISTORY_BYTE_LIMIT = 8 * 1024 * 1024;
// eCryptfs permits 143-byte names.
const MAX_HISTORY_FILENAME_BYTES = 143;
const MAX_HISTORY_CHUNK_LENGTH = 16 * 1024;
// Reading a full history for the cursor position would block every client.
const CURSOR_HISTORY_LENGTH = 64 * 1024;
const MAX_OUTPUT_DELTA_ENTRIES = 4_096;
const DEFAULT_PERSIST_DEBOUNCE_MS = 250;
const DEFAULT_SUBPROCESS_POLL_INTERVAL_MS = 1_000;
const MAX_SUBPROCESS_POLL_INTERVAL_MS = 60_000;
const SHELL_PREPARATION_TIMEOUT = "15 seconds";
// A short per-candidate limit bounds the fallback search across the finite candidate list.
const SHELL_LOOKUP_TIMEOUT = "2 seconds";
// `ps` and WMI can take seconds on a loaded host and their tables are still
// valid then; the timeout only ends a query that is truly stuck.
const PROCESS_TABLE_QUERY_TIMEOUT = "15 seconds";
// closeIdle queries while holding the thread lock, so it keeps a short budget
// rather than stalling other operations on that thread behind a slow table.
const CLOSE_IDLE_QUERY_TIMEOUT = { posix: "1 second", win32: "1500 millis" } as const;
// Discover children started without terminal input or output.
const QUIET_SUBPROCESS_SNAPSHOT_EVERY_TICKS = 30;
// Bounds how late a steady command's silent exit or new child is seen.
const STEADY_SUBPROCESS_SNAPSHOT_EVERY_TICKS = 5;
const DEFAULT_PROCESS_KILL_GRACE_MS = 1_000;
const DEFAULT_MAX_RETAINED_INACTIVE_SESSIONS = 128;
const MAX_PENDING_TERMINAL_METADATA_CHANGES = 256;
const DEFAULT_OPEN_COLS = 120;
const DEFAULT_OPEN_ROWS = 30;
// The tmux/screen/Zellij keys name the multiplexer pane that launched the server,
// so inheriting them points multiplexer-aware tools at that unrelated pane.
const TERMINAL_ENV_BLOCKLIST = new Set([
  "PORT",
  "ELECTRON_RENDERER_PORT",
  "ELECTRON_RUN_AS_NODE",
  "TMUX",
  "TMUX_PANE",
  "STY",
  "WINDOW",
  "ZELLIJ",
  "ZELLIJ_SESSION_NAME",
  "ZELLIJ_PANE_ID",
]);
const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
const MAX_TERMINAL_LABEL_LENGTH = 128;
const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);
const decodeCodexSettings = Schema.decodeUnknownOption(CodexSettings);

class TerminalSubprocessCheckError extends Schema.TaggedError<TerminalSubprocessCheckError>()(
  "TerminalSubprocessCheckError",
  {
    cause: Schema.optional(Schema.Defect()),
    command: Schema.Literals(["powershell", "ps", "resource-monitor"]),
    exitCode: Schema.optional(Schema.NullOr(Schema.Number)),
    timedOut: Schema.optional(Schema.Boolean),
    stdoutTruncated: Schema.optional(Schema.Boolean),
  },
) {
  override get message(): string {
    const details = [
      this.exitCode !== undefined && this.exitCode !== null ? `exit code ${this.exitCode}` : null,
      this.timedOut ? "timed out" : null,
      this.stdoutTruncated ? "output truncated" : null,
    ]
      .filter((detail) => detail !== null)
      .join(", ");
    return `Failed to inspect terminal subprocesses with ${this.command}${details.length > 0 ? ` (${details})` : ""}`;
  }
}

class TerminalProcessSignalError extends Schema.TaggedError<TerminalProcessSignalError>()(
  "TerminalProcessSignalError",
  {
    cause: Schema.optional(Schema.Defect()),
    signal: Schema.Literals(["SIGTERM", "SIGKILL"]),
    terminalPid: Schema.Number,
  },
) {
  override get message(): string {
    return `Failed to send ${this.signal} to terminal process ${this.terminalPid}`;
  }
}

export class TerminalCwdRecovery extends Context.Reference<
  (error: TerminalCwdNotFoundError) => Effect.Effect<void, TerminalCwdNotFoundError>
>("t3/terminal/TerminalCwdRecovery", { defaultValue: () => (error) => Effect.fail(error) }) {}

export class TerminalManager extends Context.Service<
  TerminalManager,
  {
    /** `closeOnInterrupt` closes what a cancelled open started before another open can reuse it. */
    readonly open: (
      input: TerminalOpenInput,
      options?: { readonly closeOnInterrupt?: boolean },
    ) => Effect.Effect<TerminalSessionSnapshot, TerminalError>;

    readonly getShell: (input: TerminalObserveInput) => Effect.Effect<string, TerminalError>;

    /**
     * Attached viewers share one PTY sized to the smallest of them, so a narrow client
     * still sees the whole TUI. Streams and resizes with the same `viewerId` (one client
     * connection) count as one viewer; streams without one are each their own viewer.
     */
    readonly attachStream: (
      input: TerminalAttachInput,
      listener: (event: TerminalAttachStreamEvent) => Effect.Effect<void>,
      registerCleanup?: (stop: () => void) => void,
      viewerId?: string,
    ) => Effect.Effect<() => void, TerminalError>;

    /**
     * The `terminal.attach` RPC stream. Overflow recovery swaps the inner subscription, so
     * `viewerId` and the size it reported stay attached until the whole stream ends.
     */
    readonly attachOutputStream: (
      input: TerminalAttachInput,
      viewerId: string,
    ) => Stream.Stream<TerminalAttachStreamEvent, TerminalError>;

    readonly observeStream: (
      input: TerminalObserveInput,
      listener: (event: TerminalAttachStreamEvent) => Effect.Effect<void>,
      registerCleanup?: (stop: () => void) => void,
    ) => Effect.Effect<() => void, TerminalError>;

    readonly resyncStream: (
      input: TerminalObserveInput,
      listener: (event: TerminalAttachStreamEvent) => Effect.Effect<void>,
      registerCleanup?: (stop: () => void) => void,
    ) => Effect.Effect<() => void, TerminalError>;

    /**
     * Attached viewers share one reply owner per PTY until it detaches or falls behind. Marked replies
     * from other or detached viewer IDs are dropped; identity-free writes do not claim ownership.
     */
    readonly write: (
      input: TerminalWriteInput,
      viewerId?: string,
    ) => Effect.Effect<void, TerminalError>;

    /** Checks permission after any wait. Returns true only when input reaches the PTY. */
    readonly writeAuthorized: (
      input: Pick<TerminalWriteInput, "threadId" | "terminalId" | "data" | "expectedPid">,
      canWrite: Effect.Effect<boolean>,
    ) => Effect.Effect<boolean, TerminalError>;

    readonly resize: (
      input: TerminalResizeInput,
      viewerId?: string,
    ) => Effect.Effect<void, TerminalError>;

    readonly clear: (input: TerminalClearInput) => Effect.Effect<void, TerminalError>;

    /** Omit terminalId to close all sessions for the thread. */
    readonly close: (
      input: TerminalCloseInput & { readonly expectedPid?: number },
    ) => Effect.Effect<void, TerminalError>;

    readonly closeOnSettle: (input: { readonly threadId: string }) => Effect.Effect<void>;

    readonly closeIdle: (input: {
      readonly threadId: string;
      readonly terminalId?: string;
      readonly expectedPid?: number;
    }) => Effect.Effect<void>;

    readonly hasActiveSubprocess: (input: { readonly threadId: string }) => Effect.Effect<boolean>;

    readonly subscribe: (
      listener: (event: TerminalEvent) => Effect.Effect<void>,
      registerCleanup?: (stop: () => void) => void,
    ) => Effect.Effect<() => void>;

    readonly listMetadata: Effect.Effect<ReadonlyArray<TerminalSummary>>;

    readonly subscribeMetadata: (
      listener: (event: TerminalMetadataStreamEvent) => Effect.Effect<void>,
    ) => Effect.Effect<() => void>;
  }
>()("t3/terminal/Manager/TerminalManager") {}

interface TerminalSubprocessInspectResult {
  readonly hasRunningSubprocess: boolean;
  readonly childCommand: string | null;
  readonly processIds: ReadonlyArray<number>;
}

interface TerminalSubprocessInspector {
  (
    terminalPid: number,
    shell: string | null,
  ): Effect.Effect<TerminalSubprocessInspectResult, TerminalSubprocessCheckError>;
}

const resizePtyProcess = (
  session: TerminalSessionState,
  process: PtyAdapter.PtyProcess,
  cols: number,
  rows: number,
) =>
  Effect.try({
    try: () => process.resize(cols, rows),
    catch: (cause) =>
      new TerminalResizeError({
        threadId: session.threadId,
        terminalId: session.terminalId,
        terminalPid: process.pid,
        cols,
        rows,
        cause,
      }),
  });

export interface ShellCandidate {
  shell: string;
  args?: string[];
}

interface TerminalStartInput {
  readonly cwd: string;
  readonly worktreePath?: string | null;
  readonly cols: number;
  readonly rows: number;
}

interface TerminalOutputDeltaEntry {
  readonly sequence: number;
  readonly data: string;
  readonly byteLength: number;
  readonly pendingAfter: boolean;
}

type ShellStartupResult = "ready" | "cancelled" | "closed";
const newShellStartup = () => ({
  ready: Deferred.makeUnsafe<ShellStartupResult>(),
  waiting: 0,
});

interface TerminalSessionState {
  threadId: string;
  terminalId: string;
  cwd: string;
  worktreePath: string | null;
  status: TerminalSessionStatus;
  pid: number | null;
  history: BoundedTerminalHistory;
  sessionGeneration: string;
  outputDeltas: Array<TerminalOutputDeltaEntry | undefined>;
  outputDeltaHead: number;
  outputDeltaBytes: number;
  outputDeltaBaseSequence: number;
  outputDeltaEvictedThroughSequence: number;
  outputDeltaBasePending: boolean;
  outputDeltaTrailingHighSurrogate: boolean;
  pendingHistoryControlSequence: PendingHistorySequence;
  /** Recent queries history omits, by output sequence, for a viewer that missed them. */
  omittedQueries: Array<{ readonly sequence: number; readonly data: string }>;
  pendingProcessEvents: Array<PendingProcessEvent | undefined>;
  pendingProcessEventIndex: number;
  processEventDrainRunning: boolean;
  exitCode: number | null;
  exitSignal: number | null;
  updatedAt: string;
  eventSequence: number;
  inputCount: number;
  cols: number;
  rows: number;
  process: PtyAdapter.PtyProcess | null;
  shell: string | null;
  shellStartup: ReturnType<typeof newShellStartup> | null;
  unsubscribeData: (() => void) | null;
  unsubscribeExit: (() => void) | null;
  hasRunningSubprocess: boolean;
  childCommandLabel: string | null;
  runtimeEnv: Record<string, string> | null;
  /** Inherited variables the shell must not see, such as an instance secret that did not resolve. */
  runtimeUnsetEnv: ReadonlyArray<string>;
  stopOnSettle: boolean;
  startupError: string | null;
}

interface TerminalGrid {
  readonly cols: number;
  readonly rows: number;
}

/** One client connection attached to a terminal, possibly through several streams. */
interface TerminalViewer {
  streams: number;
  grid: TerminalGrid | null;
  answersQueries: boolean;
  /** Output streams that overflowed and have not resumed; such a viewer misses queries. */
  behindStreams: number;
  /** Where its output stream left off; a reply from it answers the queries up to there. */
  delivered?: DeliveredOutput | undefined;
}

interface PersistHistoryRequest {
  history: BoundedTerminalHistory;
  immediate: boolean;
}

type PendingProcessEvent =
  | { type: "output"; data: string }
  | { type: "exit"; event: PtyAdapter.PtyExitEvent };

type DrainProcessEventAction =
  | { type: "idle" }
  | {
      type: "output";
      threadId: string;
      terminalId: string;
      sequence: number;
      history: BoundedTerminalHistory | null;
      data: string;
      asksCursor: boolean;
    }
  | {
      type: "exit";
      process: PtyAdapter.PtyProcess | null;
      threadId: string;
      terminalId: string;
      sequence: number;
      exitCode: number | null;
      exitSignal: number | null;
    };

interface TerminalManagerState {
  sessions: Map<string, TerminalSessionState>;
  killFibers: Map<PtyAdapter.PtyProcess, Fiber.Fiber<void, never>>;
}

type TerminalMetadataChange = {
  readonly type: "changed" | "removed";
  readonly threadId: string;
  readonly terminalId: string;
};

function truncateTerminalWireLabel(value: string): string {
  if (value.length <= MAX_TERMINAL_LABEL_LENGTH) return value;
  return value.slice(0, MAX_TERMINAL_LABEL_LENGTH).replace(/\p{Surrogate}$/u, "");
}

function normalizeChildCommandName(raw: string, platform: NodeJS.Platform): string | null {
  let trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (
    (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
    (trimmed.startsWith("(") && trimmed.endsWith(")"))
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  // Process names and macOS `comm` paths can contain spaces ("Google Chrome").
  const separators = platform === "win32" ? /[\\/]/ : /\//;
  const base = (trimmed.split(separators).at(-1) ?? trimmed).trim();
  const withoutExe =
    platform === "win32" && base.toLowerCase().endsWith(".exe") ? base.slice(0, -4) : base;
  return withoutExe.length > 0 ? withoutExe : null;
}

function terminalWireLabel(session: TerminalSessionState): string {
  if (session.hasRunningSubprocess && session.childCommandLabel) {
    const trimmed = session.childCommandLabel.trim();
    if (trimmed.length > 0) {
      return truncateTerminalWireLabel(trimmed);
    }
  }
  return truncateTerminalWireLabel(getTerminalLabel(session.terminalId));
}

function snapshot(
  session: TerminalSessionState,
  supportsSnapshotSequenceState = false,
  maxHistoryBytes?: number,
): TerminalSessionSnapshot {
  return {
    threadId: session.threadId,
    terminalId: session.terminalId,
    cwd: session.cwd,
    worktreePath: session.worktreePath,
    status: session.status,
    pid: session.pid,
    supportsConditionalWrites: true,
    ...snapshotHistory(session, supportsSnapshotSequenceState, maxHistoryBytes),
    exitCode: session.exitCode,
    exitSignal: session.exitSignal,
    label: terminalWireLabel(session),
    updatedAt: session.updatedAt,
    sequence: session.eventSequence,
    sessionGeneration: session.sessionGeneration,
    cols: session.cols,
    rows: session.rows,
    ...(session.startupError === null ? {} : { error: session.startupError }),
  };
}

function incrementalSnapshotHistory(
  session: TerminalSessionState,
  afterSequence: number | undefined,
  sessionGeneration: string | undefined,
  maxHistoryBytes: number | undefined,
): string | null {
  if (
    afterSequence === undefined ||
    sessionGeneration === undefined ||
    sessionGeneration !== session.sessionGeneration ||
    afterSequence < session.outputDeltaBaseSequence ||
    afterSequence < session.outputDeltaEvictedThroughSequence ||
    afterSequence > session.eventSequence ||
    session.pendingHistoryControlSequence.length > 0 ||
    session.outputDeltaTrailingHighSurrogate
  ) {
    return null;
  }
  if (afterSequence === session.eventSequence) {
    return "";
  }
  let pendingAtBoundary = session.outputDeltaBasePending;
  let pendingAtTail = pendingAtBoundary;
  let totalBytes = 0;
  const maxBytes = maxHistoryBytes ?? Infinity;
  const chunks: string[] = [];
  for (let index = session.outputDeltaHead; index < session.outputDeltas.length; index += 1) {
    const entry = session.outputDeltas[index];
    if (!entry) continue;
    if (entry.sequence <= afterSequence) {
      pendingAtBoundary = entry.pendingAfter;
      pendingAtTail = entry.pendingAfter;
      continue;
    }
    if (pendingAtBoundary) {
      return null;
    }
    totalBytes += entry.byteLength;
    if (totalBytes > maxBytes) {
      return null;
    }
    pendingAtTail = entry.pendingAfter;
    if (entry.data.length > 0) {
      chunks.push(entry.data);
    }
  }
  if (pendingAtTail) {
    return null;
  }
  return chunks.join("");
}

function snapshotForAttach(
  session: TerminalSessionState,
  input: {
    readonly supportsSnapshotSequenceState?: boolean | undefined;
    readonly afterSequence?: number | undefined;
    readonly sessionGeneration?: string | undefined;
    readonly maxHistoryBytes?: number | undefined;
  },
): TerminalSessionSnapshot {
  const delta = incrementalSnapshotHistory(
    session,
    input.afterSequence,
    input.sessionGeneration,
    input.maxHistoryBytes,
  );
  if (delta === null) {
    return snapshot(session, input.supportsSnapshotSequenceState, input.maxHistoryBytes);
  }
  return {
    threadId: session.threadId,
    terminalId: session.terminalId,
    cwd: session.cwd,
    worktreePath: session.worktreePath,
    status: session.status,
    pid: session.pid,
    supportsConditionalWrites: true,
    history: delta,
    exitCode: session.exitCode,
    exitSignal: session.exitSignal,
    label: terminalWireLabel(session),
    updatedAt: session.updatedAt,
    sequence: session.eventSequence,
    sessionGeneration: session.sessionGeneration,
    incremental: true,
    cols: session.cols,
    rows: session.rows,
    ...(session.startupError === null ? {} : { error: session.startupError }),
  };
}

function summary(session: TerminalSessionState): TerminalSummary {
  return {
    threadId: session.threadId,
    terminalId: session.terminalId,
    cwd: session.cwd,
    worktreePath: session.worktreePath,
    status: session.status,
    pid: session.pid,
    exitCode: session.exitCode,
    exitSignal: session.exitSignal,
    hasRunningSubprocess: session.hasRunningSubprocess,
    label: terminalWireLabel(session),
    updatedAt: session.updatedAt,
  };
}

function shouldPublishTerminalMetadataEvent(event: TerminalEvent): boolean {
  switch (event.type) {
    case "started":
    case "restarted":
    case "exited":
    case "error":
    case "activity":
      return true;
    // Close and eviction queue removals together with the state change.
    case "closed":
    case "output":
    case "cleared":
      return false;
  }
}

function terminalEventToAttachEvent(event: TerminalEvent): TerminalAttachStreamEvent {
  switch (event.type) {
    case "started":
      return {
        type: "snapshot",
        snapshot: event.snapshot,
      };
    case "output":
    case "exited":
    case "closed":
    case "error":
    case "cleared":
    case "restarted":
    case "activity":
      return event;
  }
}

function isDuplicateAttachSnapshotEvent(
  event: TerminalEvent,
  initialSnapshot: TerminalSessionSnapshot,
) {
  return typeof event.sequence === "number" && typeof initialSnapshot.sequence === "number"
    ? event.sequence <= initialSnapshot.sequence
    : event.type === "started" &&
        event.snapshot.threadId === initialSnapshot.threadId &&
        event.snapshot.terminalId === initialSnapshot.terminalId &&
        event.snapshot.updatedAt <= initialSnapshot.updatedAt;
}

function advanceEventSequence(session: TerminalSessionState): {
  readonly updatedAt: string;
  readonly sequence: number;
} {
  const updatedAt = DateTime.formatIso(DateTime.nowUnsafe());
  session.eventSequence += 1;
  session.updatedAt = updatedAt;
  return { updatedAt, sequence: session.eventSequence };
}

function recordOmittedQueries(session: TerminalSessionState, sequence: number, data: string) {
  const queries = [...session.omittedQueries, { sequence, data }];
  let length = queries.reduce((total, query) => total + query.data.length, 0);
  while (length > MAX_OMITTED_QUERIES_LENGTH) length -= queries.shift()!.data.length;
  session.omittedQueries = queries;
}

/**
 * Where the end of the history leaves the cursor, counted from its last absolute move, or from the
 * bottom row when that is too far back. Relative moves are not followed and lines from before a
 * resize keep their old rows. Null inside a full-screen program.
 */
function cursorPositionReport(session: TerminalSessionState): string | null {
  const history = session.history.suffix(CURSOR_HISTORY_LENGTH);
  const isCut = history.length === CURSOR_HISTORY_LENGTH;
  if (history.lastIndexOf("\u001b[?1049h") > history.lastIndexOf("\u001b[?1049l")) return null;
  let text = history.replace(/\u001b\[\?1049h[^]*?\u001b\[\?1049l/g, "");
  // The start of a full-screen program may be cut off.
  if (isCut) text = text.replace(/^[^]*\u001b\[\?1049l/, "");
  const move = /^[^]*\u001b\[(\d*)(?:;(\d*))?H/.exec(text);
  let row = Math.min(Number(move ? move[1] : isCut && session.rows) || 1, session.rows);
  let column = Math.min(Number(move?.[2]) || 1, session.cols);
  const output = text
    .slice(move?.[0].length)
    .replace(/\u001b(?:\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\[[ -?]*[@-~]|[ -/]*[0-Z\\^-~])/g, "");
  for (const char of output) {
    if (char === "\n") row += 1;
    else if (char === "\r") column = 1;
    else if (char === "\t") column = Math.min(column + 8 - ((column - 1) % 8), session.cols);
    else if (char >= " " && !/\p{M}/u.test(char)) {
      const width =
        /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\uff00-\uff60]|\p{Emoji_Presentation}/u.test(
          char,
        )
          ? 2
          : 1;
      if (column + width > session.cols + 1) {
        row += 1;
        column = 1;
      }
      column += width;
    }
  }
  return `\u001b[${Math.min(row, session.rows)};${Math.min(column, session.cols)}R`;
}

/**
 * Where a viewer's own output left off, so a later snapshot can resend queries it never got.
 * `generation` is null after a clear, which starts a generation the client is never told.
 */
interface DeliveredOutput {
  readonly sequence: number;
  readonly generation: string | null;
}

function omittedQueriesFor(
  session: TerminalSessionState,
  delivered: DeliveredOutput | undefined,
  snapshot: TerminalSessionSnapshot,
): string {
  if (
    delivered === undefined ||
    snapshot.sequence === undefined ||
    snapshot.sessionGeneration !== session.sessionGeneration ||
    (delivered.generation !== null && delivered.generation !== session.sessionGeneration)
  ) {
    return "";
  }
  const through = snapshot.sequence;
  return session.omittedQueries
    .filter((query) => query.sequence > delivered.sequence && query.sequence <= through)
    .map((query) => query.data)
    .join("");
}

function terminalActivityMark(session: TerminalSessionState): number {
  return session.eventSequence + session.inputCount;
}

interface QuietTerminalSession {
  readonly process: PtyAdapter.PtyProcess | null;
  readonly mark: number;
  readonly processKey: string | null;
  readonly idleSnapshots: number;
}

function finishShellStartup(session: TerminalSessionState, result: ShellStartupResult): void {
  const startup = session.shellStartup;
  session.shellStartup = result === "cancelled" ? newShellStartup() : null;
  if (startup) Deferred.doneUnsafe(startup.ready, Effect.succeed(result));
}

function cleanupProcessHandles(session: TerminalSessionState): void {
  finishShellStartup(session, "closed");
  session.unsubscribeData?.();
  session.unsubscribeData = null;
  session.unsubscribeExit?.();
  session.unsubscribeExit = null;
}

function enqueueProcessEvent(
  session: TerminalSessionState,
  expectedPid: number,
  event: PendingProcessEvent,
): boolean {
  if (!session.process || session.status !== "running" || session.pid !== expectedPid) {
    return false;
  }

  session.pendingProcessEvents.push(event);
  if (session.processEventDrainRunning) {
    return false;
  }

  session.processEventDrainRunning = true;
  return true;
}

function defaultShellResolver(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string {
  if (platform === "win32") {
    return "pwsh.exe";
  }
  return env.SHELL ?? "bash";
}

const normalizeShellCommand = Effect.fn("terminal.normalizeShellCommand")(function* (
  value: string | undefined,
  platform: NodeJS.Platform,
) {
  if (!value) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;

  if (platform === "win32") {
    return trimmed;
  }

  const quoted = /^(['"])(.*?)\1(?:\s|$)/.exec(trimmed);
  if (quoted) return quoted[2] || null;

  if (trimmed.startsWith("/") && /\s/.test(trimmed)) {
    const fs = yield* FileSystem.FileSystem;
    const ends = [...trimmed.matchAll(/\s+/g)].map((match) => match.index);
    // Unquoted paths are ambiguous; prefer the longest existing file over flag syntax.
    for (const end of [trimmed.length, ...ends.reverse()]) {
      const candidate = trimmed.slice(0, end);
      const info = yield* fs
        .stat(candidate)
        .pipe(Effect.catchTags({ PlatformError: () => Effect.succeed(null) }));
      if (info?.type === "File") return candidate;
    }
  }

  return trimmed.split(/\s+(?=-)/)[0]?.replace(/^['"]|['"]$/g, "") || null;
});

function basenameForPlatform(command: string, platform: NodeJS.Platform): string {
  const parts = command
    .split(platform === "win32" ? /[\\/]+/ : /\/+/)
    .filter((part) => part.length > 0);
  return parts.at(-1) ?? command;
}

function joinWindowsPath(...parts: ReadonlyArray<string>): string {
  return parts
    .map((part, index) => {
      if (index === 0) return part.replace(/[\\/]+$/g, "");
      return part.replace(/^[\\/]+|[\\/]+$/g, "");
    })
    .filter((part) => part.length > 0)
    .join("\\");
}

// PowerShell decodes native output with the console code page (often OEM 437), mangling UTF-8.
const POWERSHELL_UTF8_SETUP =
  "[Console]::OutputEncoding = $OutputEncoding = [System.Text.UTF8Encoding]::new()";

function shellCandidateFromCommand(
  command: string | null,
  platform: NodeJS.Platform,
): ShellCandidate | null {
  if (!command || command.length === 0) return null;
  const shellName = basenameForPlatform(command, platform).toLowerCase();
  if (platform === "win32" && (shellName === "pwsh.exe" || shellName === "powershell.exe")) {
    return { shell: command, args: ["-NoLogo", "-NoExit", "-Command", POWERSHELL_UTF8_SETUP] };
  }
  if (platform === "win32" && (shellName === "bash.exe" || shellName === "bash")) {
    return { shell: command, args: ["--login", "-i"] };
  }
  // macOS terminals start login shells so ~/.zprofile and ~/.bash_profile load.
  if (platform === "darwin" && shellName === "zsh") {
    return { shell: command, args: ["-l", "-o", "nopromptsp"] };
  }
  if (platform !== "win32" && shellName === "zsh") {
    return { shell: command, args: ["-o", "nopromptsp"] };
  }
  if (platform === "darwin" && shellName === "bash") {
    return { shell: command, args: ["-l"] };
  }
  return { shell: command };
}

function windowsSystemRoot(env: NodeJS.ProcessEnv): string {
  return env.SystemRoot?.trim() || env.windir?.trim() || "C:\\Windows";
}

function windowsPowerShellPath(env: NodeJS.ProcessEnv): string {
  return joinWindowsPath(
    windowsSystemRoot(env),
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
}

function windowsCmdPath(env: NodeJS.ProcessEnv): string {
  return joinWindowsPath(windowsSystemRoot(env), "System32", "cmd.exe");
}

function formatShellCandidate(candidate: ShellCandidate): string {
  if (!candidate.args || candidate.args.length === 0) return candidate.shell;
  return `${candidate.shell} ${candidate.args.join(" ")}`;
}

function uniqueShellCandidates(candidates: Array<ShellCandidate | null>): ShellCandidate[] {
  const seen = new Set<string>();
  const ordered: ShellCandidate[] = [];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const key = formatShellCandidate(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    ordered.push(candidate);
  }
  return ordered;
}

// Preparation can wait on a stalled filesystem while startup holds the terminal locks.
const withShellPreparationTimeout = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  duration: Duration.Input = SHELL_PREPARATION_TIMEOUT,
) =>
  effect.pipe(
    Effect.interruptible,
    Effect.timeoutOrElse({
      duration,
      orElse: () => Effect.fail(new Cause.TimeoutError("Terminal shell preparation timed out.")),
    }),
  );

const probeShellExecutable = (paths: ReadonlyArray<string>) =>
  Effect.promise(
    (signal) =>
      new Promise<string | undefined>((resolve) => {
        // Keep filesystem checks off the server's libuv pool. Pass paths as data to the probe.
        NodeChildProcess.execFile(
          "/bin/sh",
          [
            "-c",
            'for file do if [ -f "$file" ] && [ -x "$file" ]; then printf "%s" "$file"; exit 0; fi; done; exit 1',
            "terminal-shell-probe",
            ...paths.filter((path) => !path.includes("\0")),
          ],
          { env: {}, signal, killSignal: "SIGKILL" },
          (error, stdout) => resolve(error ? undefined : stdout),
        ).unref();
      }),
  );

const resolveShellCandidates = Effect.fn("terminal.resolveShellCandidates")(function* (
  shellResolver: () => string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  terminalShell: string | undefined,
) {
  // This is an executable path, not a command line; spaces belong to the path.
  const name = terminalShell?.trim();
  // Windows node-pty checks the exact file name on PATH without appending .exe.
  const configured = shellCandidateFromCommand(
    platform === "win32" && name && !/[:.\\/]/.test(name) ? `${name}.exe` : name || null,
    platform,
  );
  const requested = shellCandidateFromCommand(
    yield* normalizeShellCommand(shellResolver(), platform),
    platform,
  );

  if (platform === "win32") {
    return uniqueShellCandidates([
      configured,
      requested,
      shellCandidateFromCommand("pwsh.exe", platform),
      shellCandidateFromCommand(windowsPowerShellPath(env), platform),
      shellCandidateFromCommand("powershell.exe", platform),
      shellCandidateFromCommand(env.ComSpec ?? null, platform),
      shellCandidateFromCommand(windowsCmdPath(env), platform),
      shellCandidateFromCommand("cmd.exe", platform),
    ]);
  }

  return uniqueShellCandidates([
    configured,
    requested,
    shellCandidateFromCommand(yield* normalizeShellCommand(env.SHELL, platform), platform),
    shellCandidateFromCommand("/bin/zsh", platform),
    shellCandidateFromCommand("/bin/bash", platform),
    shellCandidateFromCommand("/bin/sh", platform),
    shellCandidateFromCommand("zsh", platform),
    shellCandidateFromCommand("bash", platform),
    shellCandidateFromCommand("sh", platform),
  ]);
});

function isRetryableShellSpawnError(error: PtyAdapter.PtySpawnError): boolean {
  const queue: unknown[] = [error];
  const seen = new Set<unknown>();
  const messages: string[] = [];

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || seen.has(current)) {
      continue;
    }
    seen.add(current);

    if (typeof current === "string") {
      messages.push(current);
      continue;
    }

    if (current instanceof Error) {
      messages.push(current.message);
      if (current.cause) {
        queue.push(current.cause);
      }
      continue;
    }

    if (typeof current === "object") {
      const value = current as { message?: unknown; cause?: unknown };
      if (typeof value.message === "string") {
        messages.push(value.message);
      }
      if (value.cause) {
        queue.push(value.cause);
      }
    }
  }

  const message = messages.join(" ").toLowerCase();
  return (
    message.includes("posix_spawnp failed") ||
    message.includes("enoent") ||
    message.includes("not found") ||
    message.includes("file not found") ||
    message.includes("no such file")
  );
}

interface TerminalProcessTableSnapshot {
  readonly childrenByParent: ReadonlyMap<number, ReadonlyArray<number>>;
  readonly commandById: ReadonlyMap<number, string>;
}

// Idles at least four times as long as the last fallback query took, so a slow
// process table never keeps the poll loop busy most of the time.
function subprocessSnapshotPollDelayMs(
  pollIntervalMs: number,
  failureCount: number,
  queryElapsedMs: number,
): number {
  return Math.min(
    Math.max(pollIntervalMs * 2 ** failureCount, queryElapsedMs * 4),
    MAX_SUBPROCESS_POLL_INTERVAL_MS,
  );
}

function parsePosixProcessTable(stdout: string): TerminalProcessTableSnapshot {
  const childrenByParent = new Map<number, number[]>();
  const commandById = new Map<number, string>();
  for (const line of stdout.split(/\r?\n/g)) {
    // The final comm column can contain spaces; only the first two tokens are structural.
    const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
    commandById.set(pid, (match[3] ?? "").trim());
    const children = childrenByParent.get(ppid) ?? [];
    children.push(pid);
    childrenByParent.set(ppid, children);
  }
  return { childrenByParent, commandById };
}

function processTableSnapshotFromProcesses(
  processes: ReadonlyArray<ResourceMonitorProcessTableEntry>,
): TerminalProcessTableSnapshot {
  const childrenByParent = new Map<number, number[]>();
  const commandById = new Map<number, string>();
  for (const process of processes) {
    const { pid, ppid: parentPid, name } = process;
    if (!Number.isInteger(pid) || !Number.isInteger(parentPid)) continue;
    commandById.set(pid, name.trim());
    const children = childrenByParent.get(parentPid) ?? [];
    children.push(pid);
    childrenByParent.set(parentPid, children);
  }
  return { childrenByParent, commandById };
}

// A root with one of these names is still an interactive shell, e.g. after `.bashrc` runs `exec zsh`.
const INTERACTIVE_SHELL_NAMES = new Set([
  "bash",
  "zsh",
  "fish",
  "sh",
  "dash",
  "ksh",
  "mksh",
  "tcsh",
  "csh",
  "nu",
]);

function deriveSubprocessInspectResult(
  snapshot: TerminalProcessTableSnapshot,
  terminalPid: number,
  shell: string | null,
  platform: NodeJS.Platform,
  foregroundProcessGroup?: number | null,
): TerminalSubprocessInspectResult {
  const commandName = (pid: number) =>
    normalizeChildCommandName(snapshot.commandById.get(pid) ?? "", platform);
  const shellName = commandName(terminalPid);
  // `exec <command>` replaces the shell, leaving the command itself as the root.
  const rootIsCommand =
    platform !== "win32" &&
    shell !== null &&
    shellName !== null &&
    shellName !== normalizeChildCommandName(shell, platform) &&
    !INTERACTIVE_SHELL_NAMES.has(shellName.replace(/^-/, ""));
  // Async prompt themes fork childless shell helpers that are not user commands;
  // a foreground job owns the terminal's process group, and an unknown one counts as foreground.
  // Windows never forks, so a shell-named child there is a nested shell.
  const childPid = rootIsCommand
    ? terminalPid
    : (snapshot.childrenByParent.get(terminalPid) ?? []).find(
        (pid) =>
          platform === "win32" ||
          shellName === null ||
          commandName(pid) !== shellName ||
          (snapshot.childrenByParent.get(pid)?.length ?? 0) > 0 ||
          (foregroundProcessGroup !== undefined && foregroundProcessGroup !== terminalPid),
      );
  if (childPid === undefined) {
    return { hasRunningSubprocess: false, childCommand: null, processIds: [] };
  }
  const processIds = new Set<number>([terminalPid]);
  const pending = [terminalPid];
  while (pending.length > 0) {
    const parentPid = pending.pop();
    if (parentPid === undefined) continue;
    for (const pid of snapshot.childrenByParent.get(parentPid) ?? []) {
      if (processIds.has(pid)) continue;
      processIds.add(pid);
      pending.push(pid);
    }
  }
  const normalized = commandName(childPid);
  return {
    hasRunningSubprocess: true,
    childCommand: normalized ? truncateTerminalWireLabel(normalized) : null,
    processIds: [...processIds],
  };
}

/** A process's stdin and process group, and its terminal's foreground group; null when unknown. */
export interface ProcessStdin {
  readonly stdin: string | null;
  readonly group: number | null;
  readonly foregroundGroup: number | null;
}

// Field 8 of /proc/<pid>/stat is the tty's foreground process group; comm (field 2) may hold spaces or parens.
function parseProcStatForegroundProcessGroup(stat: string): number | null {
  const tpgid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[5]);
  return Number.isInteger(tpgid) ? tpgid : null;
}

const POSIX_PS_ABSOLUTE_PATHS = ["/bin/ps", "/usr/bin/ps"] as const;

// Resolve ps once; bare-name spawns repeatedly probe long PATHs during one-second polling.
const resolvePosixPsCommand = Effect.fn("terminal.resolvePosixPsCommand")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  for (const candidate of POSIX_PS_ABSOLUTE_PATHS) {
    const exists = yield* fileSystem.exists(candidate).pipe(Effect.orElseSucceed(() => false));
    if (exists) return candidate;
  }
  return "ps";
});

const posixProcessTableSnapshot = Effect.fn("terminal.posixProcessTableSnapshot")(function* (
  psCommand: string,
  timeout: Duration.Input,
  pollSemaphore: Semaphore.Semaphore,
): Effect.fn.Return<
  TerminalProcessTableSnapshot,
  TerminalSubprocessCheckError,
  ProcessRunner.ProcessRunner
> {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const result = yield* processRunner
    .run({
      command: psCommand,
      pollSemaphore,
      args: ["-eo", "pid=,ppid=,comm="],
      timeout,
      maxOutputBytes: 524_288,
      outputMode: "truncate",
      timeoutBehavior: "timedOutResult",
    })
    .pipe(
      Effect.mapError(
        (cause) =>
          new TerminalSubprocessCheckError({
            cause,
            command: "ps",
          }),
      ),
    );
  if (result.code !== 0 || result.timedOut || result.stdoutTruncated) {
    // Reject partial tables; treating them as authoritative would clear process ids and mark terminals idle.
    return yield* new TerminalSubprocessCheckError({
      command: "ps",
      exitCode: result.code,
      timedOut: result.timedOut,
      stdoutTruncated: result.stdoutTruncated,
    });
  }
  return parsePosixProcessTable(result.stdout);
});

const windowsProcessTableSnapshot = Effect.fn("terminal.windowsProcessTableSnapshot")(function* (
  timeout: Duration.Input,
): Effect.fn.Return<
  TerminalProcessTableSnapshot,
  TerminalSubprocessCheckError,
  ProcessRunner.ProcessRunner
> {
  const native = yield* WindowsProcessTable.readWindowsProcessTableNative();
  if (native !== null) {
    return processTableSnapshotFromProcesses(native);
  }
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const powershell = windowsPowerShellPath(yield* HostProcess.Environment);
  const command =
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name -ErrorAction Stop | ForEach-Object { Write-Output "$($_.ProcessId)|$($_.ParentProcessId)|$($_.Name)" }';
  const result = yield* processRunner
    .run({
      command: powershell,
      args: ["-NoProfile", "-NonInteractive", "-Command", command],
      timeout,
      maxOutputBytes: 262_144,
      outputMode: "truncate",
      timeoutBehavior: "timedOutResult",
    })
    .pipe(
      Effect.mapError(
        (cause) => new TerminalSubprocessCheckError({ cause, command: "powershell" }),
      ),
    );
  if (result.code !== 0 || result.timedOut || result.stdoutTruncated) {
    return yield* new TerminalSubprocessCheckError({
      command: "powershell",
      exitCode: result.code,
      timedOut: result.timedOut,
      stdoutTruncated: result.stdoutTruncated,
    });
  }
  const processes = result.stdout.split(/\r?\n/g).flatMap((line) => {
    const [pidRaw, ppidRaw, name = ""] = line.trim().split("|", 3);
    const pid = Number(pidRaw);
    const ppid = Number(ppidRaw);
    return Number.isInteger(pid) && pid > 0 && Number.isInteger(ppid) ? [{ pid, ppid, name }] : [];
  });
  return processTableSnapshotFromProcesses(processes);
});

interface TerminalHistoryChunk {
  data: string;
  byteLength: number;
  lineBreaks: number;
}

interface TerminalHistoryPersistenceCursor {
  readonly generation: number;
  readonly offset: number;
  readonly fileBytes: number;
}

function countLineBreaks(data: string): number {
  let lineBreaks = 0;
  for (let index = data.indexOf("\n"); index !== -1; index = data.indexOf("\n", index + 1)) {
    lineBreaks += 1;
  }
  return lineBreaks;
}

export class BoundedTerminalHistory {
  private readonly maxLines: number;
  private readonly maxBytes: number;
  private chunks: Array<TerminalHistoryChunk | undefined> = [];
  private start = 0;
  private byteLength = 0;
  private lineBreaks = 0;
  // Reading the old string's tail on each append can force chunk concatenation.
  private lastCodeUnit: number | undefined;
  // The terminal parser's state at the first retained code unit, which is where a replay starts.
  private sequenceState = TERMINAL_SEQUENCE_GROUND;
  private cachedValue: string | null = "";
  private generation = 0;
  private appendedLength = 0;

  constructor(maxLines: number, initial: string, maxBytes = DEFAULT_HISTORY_BYTE_LIMIT) {
    this.maxLines = maxLines;
    this.maxBytes = maxBytes;
    this.append(initial);
  }

  append(text: string): void {
    if (text.length === 0) return;
    this.appendedLength += text.length;
    this.cachedValue = null;
    if (this.maxBytes <= 0 || this.maxLines <= 0) {
      this.clear();
      if (this.maxBytes > 0 && text.endsWith("\n")) this.appendChunk("\n");
      return;
    }

    let offset = 0;
    const previous = this.chunks.at(-1);
    const lastCode = this.lastCodeUnit;
    const firstCode = text.charCodeAt(0);
    if (
      previous &&
      lastCode !== undefined &&
      lastCode >= 0xd800 &&
      lastCode <= 0xdbff &&
      firstCode >= 0xdc00 &&
      firstCode <= 0xdfff
    ) {
      // Joining a split surrogate changes its UTF-8 size from 3 to 4 bytes.
      // The previous flush may have encoded the lone surrogate as a replacement character.
      this.generation += 1;
      previous.data += text[0];
      previous.byteLength += 1;
      this.byteLength += 1;
      this.lastCodeUnit = firstCode;
      offset = 1;
      this.trim();
    }

    while (offset < text.length) {
      let end = Math.min(offset + MAX_HISTORY_CHUNK_LENGTH, text.length);
      const before = text.charCodeAt(end - 1);
      const after = text.charCodeAt(end);
      if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) {
        end -= 1;
      }
      const data = text.slice(offset, end);
      // Detach small chunks from large input strings so evicted prefixes can be collected.
      this.appendChunk(
        text.length > MAX_HISTORY_CHUNK_LENGTH
          ? Buffer.from(data, "utf16le").toString("utf16le")
          : data,
      );
      this.trim();
      offset = end;
    }
  }

  private appendChunk(data: string): void {
    const byteLength = Buffer.byteLength(data);
    const lineBreaks = countLineBreaks(data);
    const previous = this.chunks.at(-1);
    if (previous && previous.data.length + data.length <= MAX_HISTORY_CHUNK_LENGTH) {
      previous.data += data;
      previous.byteLength += byteLength;
      previous.lineBreaks += lineBreaks;
    } else {
      this.chunks.push({ data, byteLength, lineBreaks });
    }
    this.byteLength += byteLength;
    this.lineBreaks += lineBreaks;
    this.lastCodeUnit = data.charCodeAt(data.length - 1);
    this.cachedValue = null;
  }

  private discardChunk(): void {
    const first = this.chunks[this.start]!;
    this.sequenceState = terminalSequenceStateAfter(this.sequenceState, first.data);
    this.byteLength -= first.byteLength;
    this.lineBreaks -= first.lineBreaks;
    this.chunks[this.start++] = undefined;
  }

  private trimChunk(offset: number, byteLength: number, lineBreaks: number): void {
    const first = this.chunks[this.start]!;
    if (offset === first.data.length) {
      this.discardChunk();
      return;
    }
    this.sequenceState = terminalSequenceStateAfter(this.sequenceState, first.data, 0, offset);
    first.data = first.data.slice(offset);
    first.byteLength -= byteLength;
    first.lineBreaks -= lineBreaks;
    this.byteLength -= byteLength;
    this.lineBreaks -= lineBreaks;
  }

  private trim(): void {
    const trailingNewline = this.lastCodeUnit === 10;
    let linesToDrop = this.lineBreaks + (trailingNewline ? 0 : 1) - this.maxLines;
    while (linesToDrop > 0) {
      const first = this.chunks[this.start]!;
      if (first.lineBreaks < linesToDrop) {
        linesToDrop -= first.lineBreaks;
        this.discardChunk();
        continue;
      }
      let offset = 0;
      for (let line = 0; line < linesToDrop; line += 1) {
        offset = first.data.indexOf("\n", offset) + 1;
      }
      this.trimChunk(offset, Buffer.byteLength(first.data.slice(0, offset)), linesToDrop);
      linesToDrop = 0;
    }

    while (this.byteLength > this.maxBytes) {
      const first = this.chunks[this.start]!;
      const bytesToDrop = this.byteLength - this.maxBytes;
      if (first.byteLength <= bytesToDrop) {
        this.discardChunk();
        continue;
      }
      if (first.byteLength === first.data.length && first.lineBreaks === 0) {
        this.trimChunk(bytesToDrop, bytesToDrop, 0);
        continue;
      }
      let offset = 0;
      let bytes = 0;
      let lineBreaks = 0;
      while (bytes < bytesToDrop) {
        const codePoint = first.data.codePointAt(offset)!;
        bytes += codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
        offset += codePoint <= 0xffff ? 1 : 2;
        if (codePoint === 10) lineBreaks += 1;
      }
      this.trimChunk(offset, bytes, lineBreaks);
    }
    // A cut inside a control sequence would replay the rest of it as text.
    while (this.sequenceState !== TERMINAL_SEQUENCE_GROUND && this.start < this.chunks.length) {
      const first = this.chunks[this.start]!;
      const dropped = first.data.slice(0, terminalSequenceEnd(this.sequenceState, first.data));
      this.trimChunk(dropped.length, Buffer.byteLength(dropped), countLineBreaks(dropped));
    }
    if (
      this.start === this.chunks.length ||
      (this.start > 2_048 && this.start * 2 >= this.chunks.length)
    ) {
      this.chunks = this.chunks.slice(this.start);
      this.start = 0;
      if (this.chunks.length === 0) this.lastCodeUnit = undefined;
    }
  }

  clear(): void {
    this.generation += 1;
    this.appendedLength = 0;
    this.chunks = [];
    this.start = 0;
    this.byteLength = 0;
    this.lineBreaks = 0;
    this.lastCodeUnit = undefined;
    this.sequenceState = TERMINAL_SEQUENCE_GROUND;
    this.cachedValue = "";
  }

  /** The final `length` UTF-16 code units, or everything when there are fewer. */
  suffix(length: number): string {
    const parts: string[] = [];
    for (let index = this.chunks.length - 1; length > 0 && index >= this.start; index -= 1) {
      const part = this.chunks[index]!.data.slice(-length);
      parts.push(part);
      length -= part.length;
    }
    return parts.toReversed().join("");
  }

  persistenceUpdate(previous?: TerminalHistoryPersistenceCursor) {
    const offset = this.appendedLength;
    let data: string | undefined;
    if (previous?.generation === this.generation) {
      const added = this.suffix(offset - previous.offset);
      if (added.length === offset - previous.offset) data = added;
    }
    // Keep the on-disk log bounded while amortizing compaction across new output.
    // Readers already cap the plain-text tail by bytes and lines.
    const append =
      data !== undefined &&
      previous !== undefined &&
      previous.fileBytes + Buffer.byteLength(data) <= this.maxBytes * 2;
    const output = append && data !== undefined ? data : this.value();
    return {
      data: output,
      append,
      cursor: {
        generation: this.generation,
        offset,
        fileBytes: (append ? previous.fileBytes : 0) + Buffer.byteLength(output),
      },
    };
  }

  private sequenceStateAt(endChunk: number): number {
    let startChunk = this.start;
    let state = this.sequenceState;
    for (let index = endChunk - 1; index >= this.start; index -= 1) {
      const data = this.chunks[index]!.data;
      const escape = data.lastIndexOf("\u001b");
      if (escape >= 0) {
        state = terminalSequenceStateAfter(TERMINAL_SEQUENCE_GROUND, data, escape);
        startChunk = index + 1;
        break;
      }
    }
    for (
      let index = startChunk;
      index < endChunk && state !== TERMINAL_SEQUENCE_GROUND;
      index += 1
    ) {
      state = terminalSequenceStateAfter(state, this.chunks[index]!.data);
    }
    return state;
  }

  /** Return at least the final `maxBytes` UTF-8 bytes without flattening earlier chunks. */
  tail(maxBytes: number): { readonly history: string; readonly prefixState: number } {
    if (this.cachedValue !== null || this.byteLength <= maxBytes) {
      return { history: this.value(), prefixState: this.sequenceState };
    }
    if (maxBytes <= 0) {
      return { history: "", prefixState: this.sequenceStateAt(this.chunks.length) };
    }
    let collected = 0;
    let firstKept = this.chunks.length;
    while (firstKept > this.start && collected < maxBytes) {
      firstKept -= 1;
      collected += this.chunks[firstKept]!.byteLength;
    }
    if (firstKept === this.start) {
      return { history: this.value(), prefixState: this.sequenceState };
    }
    const prefixState = this.sequenceStateAt(firstKept);
    const history = this.chunks
      .slice(firstKept)
      .map((chunk) => chunk!.data)
      .join("");
    return { history, prefixState };
  }

  value(): string {
    if (this.cachedValue !== null) return this.cachedValue;
    this.cachedValue = this.chunks
      .slice(this.start)
      .map((chunk) => chunk!.data)
      .join("");
    return this.cachedValue;
  }
}

// Pop beyond Ghostty's eight-entry Kitty stacks on both screens before clearing
// flags. A 1047 round trip preserves the main cursor, text, and scrollback. 1049 would
// also save the cursor, and Ghostty keeps every blank row above a saved cursor on shrink.
const INHERITED_INPUT_RESET =
  "\u001b[?1047h\u001b[<100u\u001b[=0;1u\u001b[?1047l" +
  "\u001b[?1;9;66;67;1000;1002;1003;1004;1005;1006;1015;2004l" +
  "\u001b[?25;1035;1036h\u001b[<100u\u001b[=0;1u\u001b[>4m";

function neutralizeInheritedHistory(history: string, maxLines: number, maxBytes: number): string {
  // Scan exactly the cold replay window, reserving the entire longest reset so
  // neither the server nor the client can trim away the entry after we choose its exit.
  const resetBytes = history.includes("\u001b")
    ? Buffer.byteLength(INHERITED_INPUT_RESET + "\u001b7\u001b[?1049l")
    : 0;
  history = new BoundedTerminalHistory(
    // The suffix occupies the empty line after a trailing newline, too.
    resetBytes > 0 && history.endsWith("\n") ? maxLines - 1 : maxLines,
    history,
    Math.max(0, maxBytes - resetBytes),
  ).value();
  if (!history.includes("\u001b")) return history;
  // An unconditional 1049 reset restores a stale saved cursor on the main
  // screen. The exit must match the inherited screen's cursor-save behavior.
  let alternateScreen: number | undefined;
  for (const match of history.matchAll(/\u001b(?:\[\?([0-9;]+)([hl])|(c))/gu)) {
    if (match[3]) alternateScreen = undefined;
    for (const parameter of (match[1] ?? "").split(";")) {
      const mode = Number(parameter);
      if (mode === 47 || mode === 1047 || mode === 1049) {
        alternateScreen = match[2] === "h" ? (alternateScreen ?? mode) : undefined;
      }
    }
  }
  // A client may trim away the entry, leaving us on main: save its current
  // cursor before exiting. On alternate this saves only the alternate cursor.
  const leaveAlternateScreen =
    alternateScreen === undefined ? "" : `\u001b7\u001b[?${alternateScreen}l`;
  return history + leaveAlternateScreen + INHERITED_INPUT_RESET;
}

function isCsiFinalByte(codePoint: number): boolean {
  return codePoint >= 0x40 && codePoint <= 0x7e;
}

function isControlSequenceCancel(codePoint: number): boolean {
  return codePoint === 0x18 || codePoint === 0x1a;
}

function isStrippableCsiFinalByte(codePoint: number): boolean {
  return (
    codePoint === 0x6e ||
    codePoint === 0x52 ||
    codePoint === 0x63 ||
    codePoint === 0x70 ||
    codePoint === 0x79 ||
    codePoint === 0x71 ||
    codePoint === 0x75
  );
}

// Inside a CSI Ghostty executes 0x00-0x0F and ignores DEL and 0x10-0x1F, which it would
// print in ground state. None join the parameters; only executed ones survive a strip.
function executedCsiControls(input: string, contentStart: number, cursor: number): string {
  return input.slice(contentStart, cursor).replace(/[^\x00-\x0f]+/g, "");
}

function shouldStripCsiSequence(body: string, finalByte: string): boolean {
  if (finalByte === "n") {
    return true;
  }
  if (finalByte === "R" && /^[0-9;?]*$/.test(body)) {
    return true;
  }
  if (finalByte === "c" && /^[>=0-9;?]*$/.test(body)) {
    return true;
  }
  // Strip DECRQM/DECRPM query traffic to prevent echoed replies during replay; $ guards preserve setters.
  if ((finalByte === "p" || finalByte === "y") && /^[0-9;?]*\$$/.test(body)) {
    return true;
  }
  // XTVERSION query (>q). DECSCUSR (space-intermediate q) stays.
  if (finalByte === "q" && /^>[0-9;]*$/.test(body)) {
    return true;
  }
  // Kitty keyboard protocol query/reply (?u). Restore-cursor (bare u) stays.
  if (finalByte === "u" && body.startsWith("?")) {
    return true;
  }
  return false;
}

// Strip DECRQSS/XTGETTCAP query traffic; replaying queries triggers fresh replies without visual value.
function shouldStripDcsSequence(content: string): boolean {
  return /^[01]?[$+][qr]/.test(content);
}

// Ghostty reports colours as `rgb:rrrr/gggg/bbbb`; a lone shorter `rgb:` value only sets one.
const LONE_SHORT_RGB_SETTER =
  /^\d+;rgb:(?![\da-f]{4}\/[\da-f]{4}\/[\da-f]{4}$)[\da-f]{1,4}\/[\da-f]{1,4}\/[\da-f]{1,4}$/i;

function shouldStripOscSequence(content: string): boolean {
  return /^(10|11|12);(?:\?|rgb:)/.test(content) && !LONE_SHORT_RGB_SETTER.test(content);
}

// An OSC 4 whose every colour is "?" reports palette entries and sets none. Ghostty skips C0
// controls inside an OSC, runs one that CAN or SUB ends, and reads the pairs past empty fields.
function isOscPaletteQuery(content: string): boolean {
  if (!/^[\0-\x1f]*4/.test(content) || !content.includes("?")) return false;
  const [code, ...pairs] = content
    .replace(/[\0-\x1f]+/g, "")
    .split(";")
    .filter((field) => field !== "");
  return (
    code === "4" && pairs.length > 1 && pairs.every((field, at) => at % 2 === 0 || field === "?")
  );
}

function stripStringTerminator(value: string): string {
  if (value.endsWith("\u001b\\")) {
    return value.slice(0, -2);
  }
  const lastCharacter = value.at(-1);
  if (lastCharacter === "\u0007" || lastCharacter === "\u009c") {
    return value.slice(0, -1);
  }
  return value;
}

interface C1Effect {
  /** ESC form of the sequence the code point starts, or "" when it returns to ground. */
  readonly next: string;
  /** Its 0x9A byte ran DECID, which replies with device attributes. */
  readonly query: boolean;
  /** What replays its visible effect from ground. */
  readonly safe: string;
}

// Outside ground and OSC, libghostty parses a code point's UTF-8 bytes one at a time: 0x80-0x9F
// act as C1 controls, the rest are dropped. Bytes left over after a return to ground print U+FFFD.
function c1Effect(codePoint: number): C1Effect | undefined {
  // A lone surrogate is encoded as U+FFFD, whose bytes are all dropped.
  if (codePoint >= 0xd800 && codePoint <= 0xdfff) return undefined;
  let next: string | undefined;
  let query = false;
  let safe = "";
  for (let shift = codePoint > 0xffff ? 12 : codePoint > 0x7ff ? 6 : 0; shift >= 0; shift -= 6) {
    const byte = 0x80 | ((codePoint >> shift) & 0x3f);
    if (next === "") {
      safe += "\ufffd";
    } else if (next?.startsWith("\u001b]")) {
      next += "\ufffd";
    } else if (byte === 0x9b) {
      next = "\u001b[";
    } else if (byte === 0x9d) {
      next = "\u001b]";
    } else if (byte === 0x90) {
      next = "\u001bP";
    } else if (byte === 0x98 || byte === 0x9e || byte === 0x9f) {
      next = "\u001b_";
    } else if (byte < 0xa0) {
      next = "";
      query = byte === 0x9a;
      // Any other C1 control but ST runs as ESC plus the byte less 0x40.
      safe = query || byte === 0x9c ? "" : `\u001b${String.fromCharCode(byte - 0x40)}`;
    }
  }
  return next === undefined ? undefined : { next, query, safe };
}

// BEL ends only OSC; inside DCS, PM and APC it is payload. Non-ASCII is the reverse: libghostty
// keeps it inside OSC, while a C1 byte in it ends the other strings.
function findStringEnd(
  input: string,
  start: number,
  isOsc: boolean,
): { end: number; c1?: { effect: C1Effect; index: number } } | null {
  for (let index = start; index < input.length; index += 1) {
    const codePoint = input.charCodeAt(index);
    if ((isOsc && codePoint === 0x07) || isControlSequenceCancel(codePoint)) {
      return { end: index + 1 };
    }
    // Like xterm.js, an ESC that does not start ST ends the string and begins the next sequence.
    if (codePoint === 0x1b) {
      if (index + 1 >= input.length) return null;
      return { end: input.charCodeAt(index + 1) === 0x5c ? index + 2 : index };
    }
    if (codePoint >= 0x80 && !isOsc) {
      const fullCodePoint = input.codePointAt(index) ?? codePoint;
      const end = index + (fullCodePoint > 0xffff ? 2 : 1);
      const effect = c1Effect(fullCodePoint);
      if (effect) return { end, c1: { effect, index } };
      index = end - 1;
    }
  }
  return null;
}

function isEscapeIntermediateByte(codePoint: number): boolean {
  return codePoint >= 0x20 && codePoint <= 0x2f;
}

function isEscapeFinalByte(codePoint: number): boolean {
  return codePoint >= 0x30 && codePoint <= 0x7e;
}

function findEscapeSequenceEndIndex(input: string, start: number): number | null {
  let cursor = start;
  while (cursor < input.length && isEscapeIntermediateByte(input.charCodeAt(cursor))) {
    cursor += 1;
  }
  if (cursor >= input.length) {
    return null;
  }
  // A second ESC restarts the sequence, so leave it for the next pass.
  if (input.charCodeAt(cursor) === 0x1b) {
    return cursor;
  }
  return isEscapeFinalByte(input.charCodeAt(cursor)) ? cursor + 1 : start + 1;
}

// libghostty prints UTF-8 C1 code points (U+0080-U+009F) as text, so only ESC starts a sequence.
// Most output only colours text: a chunk whose every sequence is a whole CSI that history keeps
// passes through as it came.
const UNKEPT_SEQUENCE_START = /\u001b(?!\[[\x20-\x3f]*[\x40-\x7e](?<![nRcpyqu]))/;

// Clients keep this much output and drop a sequence their trim cuts through, so none of them
// could replay a longer string or CSI whole.
const MAX_HELD_SEQUENCE_LENGTH = DEFAULT_MAX_TERMINAL_BUFFER_BYTES;
// ESC and four intermediates: libghostty ignores every intermediate past the fourth.
const MAX_HELD_ESCAPE_LENGTH = 5;
const MAX_OMITTED_QUERIES_LENGTH = 4096;
const CURSOR_QUERY = "\u001b[6n";
// Leads the held text of a string or CSI that outgrew its limit and stays out of history. Only its
// introducer is still held, with a final ESC or high surrogate that may begin its end. Other held
// text starts with ESC.
const OVERSIZED_SEQUENCE = "\u0018";
// Stands in for the ESC of an oversized sequence, which ended any string history left open.
const STRING_TERMINATOR = "\u001b\\";

// Bound the unfinished sequence in snapshots so it cannot push history out of the client's budget.
const MAX_SNAPSHOT_SEQUENCE_LENGTH = 4_096;

// History leaves out the sequence the terminal is still inside. A client that starts from a
// snapshot needs it, or it prints the rest of the sequence as text.
function unfinishedSequenceReplay(held: string): string {
  if (held.startsWith(OVERSIZED_SEQUENCE)) return held.slice(1);
  if (held.length <= MAX_SNAPSHOT_SEQUENCE_LENGTH) return held;
  const introducer = held.slice(0, 2);
  const tail = /[\u001b\ud800-\udbff]$/.exec(held)?.[0] ?? "";
  if (introducer === "\u001b[") {
    // The scanner has already handled bytes that end a CSI. Only intermediates, parameters,
    // and executed non-NUL controls affect its replay.
    const body = held
      .slice(2, held.length - tail.length)
      .replace(/[^\x01-\x0f\x20-\x3f]+/g, "")
      .replace(/\r{2,}/g, "\r");
    const budget = MAX_SNAPSHOT_SEQUENCE_LENGTH - introducer.length - tail.length;
    if (body.length <= budget) return introducer + body + tail;
    // Controls execute as they arrive, independently of the parameters dispatched at the end.
    const parameters = body.replace(/[^\x20-\x3f]+/g, "");
    const replayParameters = parameters.length <= budget ? parameters : "";
    const controls = body.replace(/[^\x01-\x0f]+/g, "");
    const controlsToSkip = Math.max(0, controls.length - (budget - replayParameters.length));
    return introducer + replayParameters + controls.slice(controlsToSkip) + tail;
  }
  return introducer + tail;
}

function snapshotHistory(
  session: TerminalSessionState,
  supportsSnapshotSequenceState: boolean,
  maxHistoryBytes?: number,
) {
  const held = String(session.pendingHistoryControlSequence);
  const oversized = held.startsWith(OVERSIZED_SEQUENCE);
  const { history, prefixState } =
    maxHistoryBytes === undefined
      ? { history: session.history.value(), prefixState: TERMINAL_SEQUENCE_GROUND }
      : session.history.tail(maxHistoryBytes);
  // A long CSI compacts into a faithful replay, so only strings and oversized prefixes are omitted.
  const base =
    !supportsSnapshotSequenceState ||
    (!oversized && (held.length <= MAX_SNAPSHOT_SEQUENCE_LENGTH || held.startsWith("\u001b[")))
      ? { history: history + unfinishedSequenceReplay(held) }
      : (() => {
          const state = terminalSequenceStateAfter(
            TERMINAL_SEQUENCE_GROUND,
            held,
            oversized ? 1 : 0,
          );
          // The omitted prefix's ESC may also have ended the preceding string in history.
          const closedHistory =
            terminalSequenceStateAfter(prefixState, history) === TERMINAL_SEQUENCE_GROUND
              ? history
              : history + STRING_TERMINATOR;
          return state === TERMINAL_SEQUENCE_GROUND
            ? { history: closedHistory }
            : { history: closedHistory, historySequenceState: state };
        })();
  if (maxHistoryBytes === undefined) {
    return base;
  }
  const retained = retainTerminalSnapshotHistory(base.history, maxHistoryBytes, prefixState);
  return {
    ...base,
    ...(supportsSnapshotSequenceState ? retained : { history: retained.history }),
  };
}

// An OSC, DCS, PM or APC string still waiting for its end, kept as the chunks it arrived in.
// Joining them on every chunk would copy all the held text each time, because reading a
// concatenated string makes V8 flatten it.
class HeldString {
  private readonly chunks: string[];
  // oxlint-disable-next-line no-unused-private-class-members -- `append` reads it through the union it narrows
  private readonly isOsc: boolean;
  // oxlint-disable-next-line no-unused-private-class-members -- `append` reads it through the union it narrows
  private lastCodeUnit: string;
  length: number;

  private constructor(held: string) {
    this.chunks = [held];
    this.isOsc = held.charCodeAt(1) === 0x5d;
    this.lastCodeUnit = held.slice(-1);
    this.length = held.length;
  }

  /** Holds `data` in `held` when the string goes on past it, as the full scan would. */
  static append(held: PendingHistorySequence, data: string): HeldString | undefined {
    const string =
      typeof held !== "string" ? held : /^\u001b[\]P^_]/.test(held) ? new HeldString(held) : null;
    if (
      string === null ||
      string.length + data.length > MAX_HELD_SEQUENCE_LENGTH ||
      // Only the held text's final code unit, an ESC or a high surrogate, can begin an end.
      findStringEnd(string.lastCodeUnit + data, 0, string.isOsc) !== null
    ) {
      return undefined;
    }
    if (data.length > 0) {
      string.chunks.push(data);
      string.lastCodeUnit = data.slice(-1);
      string.length += data.length;
    }
    return string;
  }

  toString(): string {
    const text = this.chunks.join("");
    this.chunks.splice(0, this.chunks.length, text);
    return text;
  }
}

/** Held text of an unfinished sequence. A `HeldString` passed in is reused for the result. */
export type PendingHistorySequence = string | HeldString;

/** `omitted` collects the complete control sequences history leaves out, such as queries. */
export function sanitizeTerminalHistoryChunk(
  pending: PendingHistorySequence,
  data: string,
  omitted?: string[],
): { visibleText: string; pendingControlSequence: PendingHistorySequence } {
  if (pending.length === 0 && !UNKEPT_SEQUENCE_START.test(data)) {
    return { visibleText: data, pendingControlSequence: "" };
  }
  const heldString = HeldString.append(pending, data);
  if (heldString) return { visibleText: "", pendingControlSequence: heldString };
  const pendingControlSequence = String(pending);

  const resumesOversized = pendingControlSequence.startsWith(OVERSIZED_SEQUENCE);
  const held = resumesOversized ? pendingControlSequence.slice(1) : pendingControlSequence;
  const input = `${held}${data}`;
  // Only the held text's final code unit, an ESC or a high surrogate, can begin an end split
  // across chunks.
  const pendingScanStart = Math.max(0, held.length - 1);
  let visibleText = "";
  let keptStart = 0;
  let index = 0;
  // Set when a C1 code point began the sequence at `index`: the ESC form that stands in for it.
  let c1Introducer = "";

  const flushKept = (end: number) => {
    if (end > keptStart) {
      visibleText += input.slice(keptStart, end);
    }
  };

  const replaceSpan = (start: number, nextIndex: number, value: string) => {
    flushKept(start);
    visibleText += value;
    keptStart = nextIndex;
  };

  while (index < input.length) {
    const codePoint = input.charCodeAt(index);

    if (c1Introducer.length > 0 || codePoint === 0x1b) {
      // Empty for a sequence the input introduces itself, which starts with ESC at `index`.
      const prefix = c1Introducer;
      c1Introducer = "";
      const oversized = resumesOversized && index === 0;
      const contentStart = prefix.length > 0 ? index : index + 2;
      const nextCodePoint = (prefix || input).charCodeAt(prefix.length > 0 ? 1 : index + 1);
      if (Number.isNaN(nextCodePoint)) {
        flushKept(index);
        return { visibleText, pendingControlSequence: input.slice(index) };
      }

      if (nextCodePoint === 0x5b) {
        // A held CSI has not ended, so only its last code unit is scanned again.
        let cursor = index === 0 ? Math.max(contentStart, pendingScanStart) : contentStart;
        while (cursor < input.length) {
          const cursorCodePoint = input.charCodeAt(cursor);
          const cancelled = isControlSequenceCancel(cursorCodePoint);
          if (cancelled || isCsiFinalByte(cursorCodePoint)) {
            const strip =
              oversized ||
              (!cancelled &&
                isStrippableCsiFinalByte(cursorCodePoint) &&
                shouldStripCsiSequence(
                  input.slice(contentStart, cursor).replace(/[^\x20-\x7e]+/g, ""),
                  input[cursor] ?? "",
                ));
            const end = cursor + 1;
            if (!strip) {
              if (prefix.length > 0) {
                replaceSpan(index, end, prefix + input.slice(index, end));
              }
            } else {
              if (!oversized && omitted) {
                // History keeps the executed controls, so the replay copy must not run them again.
                const query = input.slice(index, end).replace(/[\x00-\x0f]/g, "");
                omitted.push(prefix + query);
              }
              replaceSpan(index, end, executedCsiControls(input, contentStart, cursor));
            }
            index = end;
            break;
          }
          if (cursorCodePoint >= 0x80) {
            const fullCodePoint = input.codePointAt(cursor) ?? cursorCodePoint;
            const end = cursor + (fullCodePoint > 0xffff ? 2 : 1);
            const c1 = c1Effect(fullCodePoint);
            if (c1) {
              // The CSI ends here undispatched, so it is kept only when the terminal is back in
              // ground with nothing to answer.
              if (!oversized && c1.next.length === 0 && !c1.query) {
                if (prefix.length > 0) {
                  replaceSpan(index, end, prefix + input.slice(index, end));
                }
              } else {
                replaceSpan(index, end, executedCsiControls(input, contentStart, cursor) + c1.safe);
              }
              c1Introducer = c1.next;
              index = end;
              break;
            }
            cursor = end;
            continue;
          }
          // An ESC abandons the CSI and starts the next sequence, which may be stripped.
          if (cursorCodePoint === 0x1b) {
            replaceSpan(index, cursor, executedCsiControls(input, contentStart, cursor));
            index = cursor;
            break;
          }
          cursor += 1;
        }
        if (cursor >= input.length) {
          const unfinished = prefix + input.slice(index);
          if (oversized || unfinished.length > MAX_HELD_SEQUENCE_LENGTH) {
            // The terminal has run these controls already, so history takes them as they come.
            replaceSpan(
              index,
              input.length,
              (oversized ? "" : STRING_TERMINATOR) +
                executedCsiControls(input, contentStart, cursor),
            );
            const endStart = /[\ud800-\udbff]$/.exec(unfinished)?.[0] ?? "";
            return {
              visibleText,
              pendingControlSequence: `${OVERSIZED_SEQUENCE}\u001b[${endStart}`,
            };
          }
          flushKept(index);
          return { visibleText, pendingControlSequence: unfinished };
        }
        continue;
      }

      if (
        nextCodePoint === 0x5d ||
        nextCodePoint === 0x50 ||
        nextCodePoint === 0x5e ||
        nextCodePoint === 0x5f
      ) {
        const stringEnd = findStringEnd(
          input,
          Math.max(contentStart, pendingScanStart),
          nextCodePoint === 0x5d,
        );
        if (stringEnd === null) {
          const unfinished = prefix + input.slice(index);
          if (oversized || unfinished.length > MAX_HELD_SEQUENCE_LENGTH) {
            replaceSpan(index, input.length, oversized ? "" : STRING_TERMINATOR);
            const endStart = /[\u001b\ud800-\udbff]$/.exec(unfinished)?.[0] ?? "";
            return {
              visibleText,
              pendingControlSequence: OVERSIZED_SEQUENCE + unfinished.slice(0, 2) + endStart,
            };
          }
          flushKept(index);
          return { visibleText, pendingControlSequence: unfinished };
        }
        const { end, c1 } = stringEnd;
        const content = stripStringTerminator(
          prefix.slice(2) + input.slice(contentStart, c1?.index ?? end),
        );
        // ST ends what the query's ESC cut short and leaves ground state, as the query does when it
        // has its own terminator. Without one, the query ends at the next ESC, which history may
        // strip, so ST would not replay the same and the query stays.
        if (
          !oversized &&
          nextCodePoint === 0x5d &&
          isOscPaletteQuery(content) &&
          /[\x07\x18\x1a]$|\x1b\\$/.test(input.slice(index, end))
        ) {
          omitted?.push(prefix + input.slice(index, end));
          replaceSpan(index, end, "\u001b\\");
          index = end;
          continue;
        }
        const strip =
          oversized ||
          (nextCodePoint === 0x5d && shouldStripOscSequence(content)) ||
          (nextCodePoint === 0x50 && shouldStripDcsSequence(content));
        if (c1 === undefined || (!strip && c1.effect.next.length === 0 && !c1.effect.query)) {
          if (!strip) {
            if (prefix.length > 0) {
              replaceSpan(index, end, prefix + input.slice(index, end));
            }
          } else {
            if (
              !oversized &&
              (nextCodePoint === 0x50 || content.includes("?")) &&
              /[\x07\x18\x1a]$|\x1b\\$/.test(input.slice(index, end))
            ) {
              // Only dispatched queries: a colour setter would repaint the viewer, and a string an
              // ESC cut short would leave its parser inside the string.
              omitted?.push(prefix + input.slice(index, end));
            }
            replaceSpan(index, end, "");
          }
        } else {
          // ST stands in for a code point that cannot be replayed as it came.
          const closed = strip ? "" : `${prefix}${input.slice(index, c1.index)}\u009c`;
          replaceSpan(index, end, closed + c1.effect.safe);
          c1Introducer = c1.effect.next;
        }
        index = end;
        continue;
      }

      const escapeSequenceEndIndex = findEscapeSequenceEndIndex(input, index + 1);
      if (escapeSequenceEndIndex === null) {
        flushKept(index);
        return {
          visibleText,
          pendingControlSequence: input.slice(index, index + MAX_HELD_ESCAPE_LENGTH),
        };
      }
      // ESC Z (DECID) is the legacy primary device attributes query.
      if (nextCodePoint === 0x5a) {
        omitted?.push(input.slice(index, escapeSequenceEndIndex));
        replaceSpan(index, escapeSequenceEndIndex, "");
      }
      index = escapeSequenceEndIndex;
      continue;
    }

    const nextSequenceStart = input.indexOf("\u001b", index + 1);
    index = nextSequenceStart === -1 ? input.length : nextSequenceStart;
  }

  flushKept(input.length);
  return { visibleText, pendingControlSequence: c1Introducer };
}

function legacySafeThreadId(threadId: string): string {
  return threadId.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function encodedHistoryThreadPart(threadId: string): string {
  return `terminal_${Base64Url.encode(threadId)}`;
}

function hashId(id: string): string {
  return NodeCrypto.createHash("sha256").update(id).digest("base64url");
}

// "." is outside the base64url alphabet, so a hashed name can never collide with an encoded one.
function hashedHistoryThreadPart(threadId: string): string {
  return `terminal_sha256.${hashId(threadId)}`;
}

function joinHistoryFileName(threadPart: string, terminalPart: string | null): string {
  return terminalPart === null ? `${threadPart}.log` : `${threadPart}_${terminalPart}.log`;
}

function toSessionKey(threadId: string, terminalId: string): string {
  return `${threadId}\u0000${terminalId}`;
}

function shouldExcludeTerminalEnvKey(key: string): boolean {
  const normalizedKey = key.toUpperCase();
  if (normalizedKey.startsWith("T3CODE_")) {
    return true;
  }
  if (normalizedKey.startsWith("VITE_")) {
    return true;
  }
  return TERMINAL_ENV_BLOCKLIST.has(normalizedKey);
}

// `npx t3` exports the launching Node's own prefix as npm_config_prefix. In a terminal it makes nvm
// refuse to switch, or sends global installs to that Node. Any other prefix is the user's choice.
function launcherNpmPrefix(
  baseEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | undefined {
  if (platform === "win32") return undefined;
  const execPath = baseEnv.npm_node_execpath;
  if (!execPath) return undefined;
  // Homebrew's Node runs from <prefix>/Cellar/<formula>/<version>/bin/node.
  return execPath.replace(/(?:\/Cellar\/[^/]+\/[^/]+)?\/bin\/node$/u, "");
}

// Unset names are applied as a set (case-insensitively on Windows), so order and duplicates
// must not count as a change to the shell environment.
function normalizedRuntimeUnsetEnv(
  unsetEnv: ReadonlyArray<string> | undefined,
  platform: NodeJS.Platform,
): ReadonlyArray<string> {
  if (!unsetEnv || unsetEnv.length === 0) return [];
  const names = unsetEnv.map((name) => (platform === "win32" ? name.toUpperCase() : name));
  return [...new Set(names)].toSorted();
}

function createTerminalSpawnEnv(
  baseEnv: NodeJS.ProcessEnv,
  runtimeEnv: Record<string, string> | null | undefined,
  runtimeUnsetEnv: ReadonlyArray<string>,
  platform: NodeJS.Platform,
  home: string,
  threadId: string,
  browserCommand: string | undefined,
): NodeJS.ProcessEnv {
  const envName = (key: string) => (platform === "win32" ? key.toUpperCase() : key);
  const unset = new Set(runtimeUnsetEnv.map(envName));
  const npmPrefix = launcherNpmPrefix(baseEnv, platform);
  const spawnEnv: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (shouldExcludeTerminalEnvKey(key)) continue;
    if (key === "npm_config_prefix" && value === npmPrefix) continue;
    if (unset.has(envName(key))) continue;
    if (platform === "win32") {
      const normalizedKey = key.toUpperCase();
      if (normalizedKey === "TERM_PROGRAM" || normalizedKey === "TERM_PROGRAM_VERSION") continue;
    }
    spawnEnv[key] = value;
  }
  // The server inherits its launcher's identity (e.g. Apple_Terminal); shells
  // and tools inside the integrated terminal should see T3 Code instead.
  spawnEnv.TERM_PROGRAM = "t3code";
  spawnEnv.TERM_PROGRAM_VERSION = packageJson.version;
  if (runtimeEnv) {
    for (const [key, value] of Object.entries(runtimeEnv)) {
      const existingKey =
        platform === "win32"
          ? Object.keys(spawnEnv).find((candidate) => candidate.toLowerCase() === key.toLowerCase())
          : undefined;
      spawnEnv[existingKey ?? key] = expandHomeVariable(
        platform === "win32" ? key.toUpperCase() : key,
        value,
        home,
      );
    }
  }
  spawnEnv[PortScanner.AGENT_THREAD_ENV] = threadId;
  // A BROWSER the user or provider set, even an empty one, wins over T3's browser,
  // and so does a provider instance that removes BROWSER.
  if (
    browserCommand !== undefined &&
    !unset.has("BROWSER") &&
    !Object.hasOwn(spawnEnv, "BROWSER")
  ) {
    spawnEnv.BROWSER = browserCommand;
  }
  if (!spawnEnv.COLORTERM && runtimeEnv?.COLORTERM === undefined) {
    spawnEnv.COLORTERM = "truecolor";
  }
  // fish 4.1+ can wait 10s at startup for a DA1 reply before a renderer can answer.
  // Skip the query unless the user or provider already chose `query-term` or `no-query-term`.
  const fishFeaturesKey =
    platform === "win32"
      ? (Object.keys(spawnEnv).find((candidate) => candidate.toLowerCase() === "fish_features") ??
        "fish_features")
      : "fish_features";
  const fishFeatures = spawnEnv[fishFeaturesKey];
  if (!fishFeatures?.includes("query-term")) {
    spawnEnv[fishFeaturesKey] = fishFeatures ? `${fishFeatures},no-query-term` : "no-query-term";
  }
  // node-pty writes every key it gets, so the keys the AppImage cleanup blanks are left out.
  return Object.fromEntries(
    Object.entries(stripAppImageRuntimeEnv(spawnEnv)).filter(([, value]) => value !== undefined),
  );
}

interface LaunchEnvironmentUnset {
  readonly unsetEnv?: ReadonlyArray<string>;
}

function normalizedRuntimeEnv(
  env: Record<string, string> | undefined,
): Record<string, string> | null {
  if (!env) return null;
  const entries = Object.entries(env);
  if (entries.length === 0) return null;
  return Object.fromEntries(entries.toSorted(([left], [right]) => left.localeCompare(right)));
}

interface TerminalManagerOptions {
  logsDir: string;
  historyLineLimit?: number;
  historyByteLimit?: number;
  ptyAdapter: PtyAdapter.PtyAdapter["Service"];
  shellResolver?: () => string;
  env?: NodeJS.ProcessEnv;
  managedBinaryCacheDir?: string;
  managedBinaryToolsDir?: string;
  /** What integrated terminals get as BROWSER unless they already have one. */
  browserCommand?: string;
  subprocessInspector?: TerminalSubprocessInspector;
  processTable?: Effect.Effect<
    ReadonlyArray<ResourceMonitorProcessTableEntry>,
    TerminalSubprocessCheckError
  >;
  foregroundProcessGroup?: (terminalPid: number) => Effect.Effect<number | null>;
  canonicalInput?: (process: PtyAdapter.PtyProcess) => Effect.Effect<boolean | undefined>;
  processStdin?: (processIds: ReadonlyArray<number>) => Effect.Effect<ReadonlyArray<ProcessStdin>>;
  subprocessPollIntervalMs?: number;
  processKillGraceMs?: number;
  maxRetainedInactiveSessions?: number;
  registerTerminalProcesses?: (input: {
    readonly threadId: string;
    readonly terminalId: string;
    readonly processIds: ReadonlyArray<number>;
  }) => Effect.Effect<void>;
  unregisterTerminal?: (input: {
    readonly threadId: string;
    readonly terminalId: string;
  }) => Effect.Effect<void>;
  resolveProviderInstanceEnvironment?: (
    providerInstanceId: string,
    env: Record<string, string> | undefined,
  ) => Effect.Effect<
    ProviderInstanceTerminalEnvironment,
    TerminalProviderInstanceNotFoundError | TerminalProviderEnvironmentError
  >;
}

interface ProviderInstanceTerminalEnvironment {
  readonly env: Record<string, string>;
  /**
   * Names the instance sets from a secret reference. Terminals are not given secret values, and
   * the host's value of the same name must not stand in for the instance's, so they are unset.
   */
  readonly unset: ReadonlyArray<string>;
}

export const resolveProviderInstanceTerminalEnvironment = Effect.fn(
  "terminal.resolveProviderInstanceTerminalEnvironment",
)(function* (input: {
  readonly deriveProviderInstanceConfigMap: typeof deriveProviderInstanceConfigMap;
  readonly serverSettings: ServerSettings.ServerSettingsService["Service"];
  readonly path: Path.Path;
  readonly rawProviderInstanceId: string;
  readonly env: Record<string, string> | undefined;
}) {
  const providerInstanceId = ProviderInstanceId.make(input.rawProviderInstanceId);
  const settings = yield* input.serverSettings.getSettings.pipe(
    Effect.mapError((cause) => new TerminalProviderEnvironmentError({ providerInstanceId, cause })),
  );
  const instance = input.deriveProviderInstanceConfigMap(settings)[providerInstanceId];
  if (instance === undefined) {
    return yield* new TerminalProviderInstanceNotFoundError({ providerInstanceId });
  }

  let resolved = yield* mergeProviderInstanceEnvironment(instance.environment, input.env ?? {});
  let vendorCli = instance.driver === "antigravity";
  if (instance.driver === "codex") {
    const config = decodeCodexSettings(instance.config ?? {});
    if (Option.isSome(config)) {
      vendorCli = config.value.setupMode !== "managed";
      // The terminal overlays `resolved` on the host env; decide as the driver does, on both.
      const effective = yield* mergeProviderInstanceEnvironment(instance.environment, {
        ...(yield* HostProcess.Environment),
        ...input.env,
      });
      const environmentHome = effective.CODEX_HOME?.trim();
      const layout = yield* resolveCodexHomeLayout(
        // Only a shadow needs the shared home; a direct terminal keeps an inherited CODEX_HOME as is.
        !config.value.homePath.trim() && config.value.shadowHomePath.trim() && environmentHome
          ? { ...config.value, homePath: environmentHome }
          : config.value,
      ).pipe(Effect.provideService(Path.Path, input.path));
      const sqliteHome = withCodexSqliteHome(layout, effective).CODEX_SQLITE_HOME;
      if (layout.effectiveHomePath)
        resolved = {
          ...resolved,
          ...(sqliteHome !== effective.CODEX_SQLITE_HOME ? { CODEX_SQLITE_HOME: sqliteHome } : {}),
          CODEX_HOME: layout.effectiveHomePath,
        };
    }
  } else if (instance.driver === "claudeAgent") {
    vendorCli = true;
    const config = decodeClaudeSettings(instance.config ?? {});
    if (Option.isSome(config)) {
      resolved = yield* makeClaudeEnvironment(config.value, resolved).pipe(
        Effect.provideService(Path.Path, input.path),
      );
    }
  }
  if (vendorCli) {
    // A sign-in terminal must find a CLI Set up just installed; Anthropic's installer leaves PATH
    // alone. The terminal overlays this env on the host's, so start from the host PATH.
    const windows = (yield* HostProcess.Platform) === "win32";
    const isPath = (name: string) => (windows ? name.toUpperCase() === "PATH" : name === "PATH");
    const hostEnvironment = yield* HostProcess.Environment;
    const hostPath = Object.entries(hostEnvironment).filter(([name]) => isPath(name));
    const hasPath = Object.keys(resolved).some(isPath);
    // Install folders follow the env Set up installed with (host plus instance), not the request's.
    resolved = yield* withVendorCliInstallPath(
      hasPath ? resolved : { ...Object.fromEntries(hostPath), ...resolved },
      yield* mergeProviderInstanceEnvironment(instance.environment, hostEnvironment),
    );
  }

  return {
    env: Object.fromEntries(
      Object.entries(resolved).filter((entry): entry is [string, string] => entry[1] !== undefined),
    ),
    unset: (instance.environment ?? []).flatMap((variable) =>
      typeof variable.value === "string" ? [] : [variable.name],
    ),
  } satisfies ProviderInstanceTerminalEnvironment;
});

/** @public */
export const make = Effect.fn("TerminalManager.make")(function* (
  deriveConfigMap: typeof deriveProviderInstanceConfigMap,
) {
  const config = yield* ServerConfig.ServerConfig;
  const { terminalLogsDir, providerStatusCacheDir, baseDir } = config;
  const ptyAdapter = yield* PtyAdapter.PtyAdapter;
  const portDiscovery = yield* PortScanner.PortDiscovery;
  const nativeTelemetry = yield* NativeTelemetryClient.NativeTelemetryClient;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const path = yield* Path.Path;
  const resolveProviderInstanceEnvironment = Effect.fn(
    "terminal.resolveProviderInstanceEnvironment",
  )((rawProviderInstanceId: string, env: Record<string, string> | undefined) =>
    resolveProviderInstanceTerminalEnvironment({
      deriveProviderInstanceConfigMap: deriveConfigMap,
      serverSettings,
      path,
      rawProviderInstanceId,
      env,
    }),
  );
  const browserCommand = yield* writeTerminalBrowserCommand(config).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("terminal BROWSER command unavailable", { cause }).pipe(
        Effect.as(undefined),
      ),
    ),
  );
  return yield* makeWithOptions({
    logsDir: terminalLogsDir,
    ptyAdapter,
    processTable: nativeTelemetry.processTable.pipe(
      Effect.mapError(
        (cause) => new TerminalSubprocessCheckError({ cause, command: "resource-monitor" }),
      ),
    ),
    managedBinaryCacheDir: providerStatusCacheDir,
    managedBinaryToolsDir: path.join(baseDir, "tools"),
    ...(browserCommand === undefined ? {} : { browserCommand }),
    registerTerminalProcesses: portDiscovery.registerTerminalProcesses,
    unregisterTerminal: portDiscovery.unregisterTerminal,
    resolveProviderInstanceEnvironment,
  });
});

export const makeWithOptions = Effect.fn("TerminalManager.makeWithOptions")(function* (
  options: TerminalManagerOptions,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const context = yield* Effect.context<never>();
  const runFork = Effect.runForkWith(context);

  const logsDir = options.logsDir;
  const historyLineLimit = options.historyLineLimit ?? DEFAULT_HISTORY_LINE_LIMIT;
  const historyByteLimit = options.historyByteLimit ?? DEFAULT_HISTORY_BYTE_LIMIT;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const agentScope = yield* AgentScope;
  const resolveExecutable = yield* SpawnExecutableResolution;
  // Inherit the full environment minus createTerminalSpawnEnv's blocklist; allowlists silently drop user tooling variables.
  const baseEnv = options.env ?? process.env;
  const shellResolver = options.shellResolver ?? (() => defaultShellResolver(platform, baseEnv));
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const resolveLaunchInputEnvironment = Effect.fn("terminal.resolveLaunchInputEnvironment")(
    function* <Input extends TerminalOpenInput | TerminalAttachInput>(
      input: Input,
    ): Effect.fn.Return<
      Input & LaunchEnvironmentUnset,
      TerminalProviderInstanceNotFoundError | TerminalProviderEnvironmentError
    > {
      if (input.providerInstanceId === undefined) return input;
      const resolver = options.resolveProviderInstanceEnvironment;
      if (resolver === undefined) {
        return yield* new TerminalProviderInstanceNotFoundError({
          providerInstanceId: ProviderInstanceId.make(input.providerInstanceId),
        });
      }
      const { env, unset } = yield* resolver(input.providerInstanceId, input.env);
      const resolved: Input = { ...input, env };
      return Object.assign(resolved, { unsetEnv: unset });
    },
  );
  // Share one process table per poll; per-terminal scans can exhaust PIDs on busy hosts.
  // Timed on success and failure so the poll loop can pace the next query.
  const posixPsCommand = platform === "win32" ? undefined : yield* resolvePosixPsCommand();
  const psSemaphore = yield* Semaphore.make(1);
  const fallbackProcessTableSnapshot = (timeout: Duration.Input) =>
    (posixPsCommand === undefined
      ? windowsProcessTableSnapshot(timeout)
      : posixProcessTableSnapshot(posixPsCommand, timeout, psSemaphore)
    ).pipe(
      Effect.provideService(ProcessRunner.ProcessRunner, processRunner),
      Effect.result,
      Effect.timed,
      Effect.map(([elapsed, snapshot]) => ({
        snapshot,
        queryElapsedMs: Duration.toMillis(elapsed),
      })),
    );
  // `fallbackTimeout` only bounds the ps/WMI fallback; a native process table
  // or custom inspector is unaffected.
  const fetchProcessTableSnapshot = (
    fallbackTimeout: Duration.Input,
  ): Effect.Effect<{
    readonly snapshot: Result.Result<TerminalProcessTableSnapshot, TerminalSubprocessCheckError>;
    readonly snapshotSucceeded: boolean;
    readonly queryElapsedMs: number;
  }> =>
    options.processTable
      ? options.processTable.pipe(
          Effect.map((entries) => ({
            snapshot: Result.succeed(processTableSnapshotFromProcesses(entries)),
            snapshotSucceeded: true,
            queryElapsedMs: 0,
          })),
          Effect.catch(() =>
            fallbackProcessTableSnapshot(fallbackTimeout).pipe(
              Effect.map((fallback) => ({ ...fallback, snapshotSucceeded: false })),
            ),
          ),
        )
      : fallbackProcessTableSnapshot(fallbackTimeout).pipe(
          Effect.map((fallback) => ({
            ...fallback,
            snapshotSucceeded: Result.isSuccess(fallback.snapshot),
          })),
        );
  const foregroundProcessGroup =
    options.foregroundProcessGroup ??
    ((terminalPid: number) =>
      platform === "linux"
        ? fileSystem.readFileString(`/proc/${terminalPid}/stat`).pipe(
            Effect.map(parseProcStatForegroundProcessGroup),
            Effect.orElseSucceed(() => null),
          )
        : processRunner
            .run({
              command: posixPsCommand ?? "ps",
              args: ["-o", "tpgid=", "-p", String(terminalPid)],
              timeout: CLOSE_IDLE_QUERY_TIMEOUT.posix,
              timeoutBehavior: "timedOutResult",
            })
            .pipe(
              Effect.map((result) => {
                const tpgid = Number(result.stdout.trim());
                return result.code === 0 && !result.timedOut && Number.isInteger(tpgid) && tpgid > 0
                  ? tpgid
                  : null;
              }),
              Effect.orElseSucceed(() => null),
            ));
  // Whether the kernel still line-buffers the terminal's input, which no PTY library reports.
  const canonicalInput =
    options.canonicalInput ??
    ((process: PtyAdapter.PtyProcess) =>
      process.device === undefined
        ? Effect.undefined
        : processRunner
            .run({
              command: "stty",
              args: [platform === "linux" ? "-F" : "-f", process.device, "-a"],
              timeout: CLOSE_IDLE_QUERY_TIMEOUT.posix,
              timeoutBehavior: "timedOutResult",
            })
            .pipe(
              Effect.map((result) => {
                const flags =
                  result.code === 0 && !result.timedOut ? result.stdout.split(/[\s;]+/) : [];
                return flags.includes("-icanon")
                  ? false
                  : flags.includes("icanon")
                    ? true
                    : undefined;
              }),
              Effect.orElseSucceed(() => undefined),
            ));
  const customSubprocessInspector = options.subprocessInspector;
  const acquireSubprocessInspector = (
    fallbackTimeout: Duration.Input,
  ): Effect.Effect<{
    readonly inspector: Result.Result<TerminalSubprocessInspector, TerminalSubprocessCheckError>;
    readonly snapshotSucceeded: boolean;
    readonly queryElapsedMs: number;
  }> =>
    customSubprocessInspector !== undefined
      ? Effect.succeed({
          inspector: Result.succeed(customSubprocessInspector),
          snapshotSucceeded: true,
          queryElapsedMs: 0,
        })
      : Effect.map(
          fetchProcessTableSnapshot(fallbackTimeout),
          ({ snapshot, snapshotSucceeded, queryElapsedMs }) => ({
            inspector: Result.map(
              snapshot,
              (table): TerminalSubprocessInspector =>
                (terminalPid, shell) => {
                  const result = deriveSubprocessInspectResult(table, terminalPid, shell, platform);
                  // Only shell-named childless children are ambiguous; read the foreground group for those alone.
                  if (
                    result.hasRunningSubprocess ||
                    platform === "win32" ||
                    (table.childrenByParent.get(terminalPid)?.length ?? 0) === 0
                  ) {
                    return Effect.succeed(result);
                  }
                  return Effect.map(foregroundProcessGroup(terminalPid), (group) =>
                    deriveSubprocessInspectResult(table, terminalPid, shell, platform, group),
                  );
                },
            ),
            snapshotSucceeded,
            queryElapsedMs,
          }),
        );
  const processStdin =
    options.processStdin ??
    ((processIds: ReadonlyArray<number>) =>
      platform === "linux"
        ? Effect.forEach(processIds, (pid) =>
            Effect.all([
              fileSystem.readLink(`/proc/${pid}/fd/0`),
              fileSystem.readFileString(`/proc/${pid}/stat`),
            ]).pipe(
              Effect.map(([stdin, stat]): ProcessStdin => {
                const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
                return { stdin, group: Number(fields[2]), foregroundGroup: Number(fields[5]) };
              }),
              // A process that exited since the snapshot reads nothing.
              Effect.orElseSucceed(() => null),
            ),
          ).pipe(Effect.map((entries) => entries.filter((entry) => entry !== null)))
        : Effect.all([
            processRunner.run({
              command: posixPsCommand ?? "ps",
              args: ["-o", "pid=,pgid=,tpgid=", "-p", processIds.join(",")],
              timeout: CLOSE_IDLE_QUERY_TIMEOUT.posix,
              timeoutBehavior: "timedOutResult",
            }),
            processRunner.run({
              command: "lsof",
              args: ["-a", "-d", "0", "-Fn", "-p", processIds.join(",")],
              timeout: CLOSE_IDLE_QUERY_TIMEOUT.posix,
              timeoutBehavior: "timedOutResult",
            }),
          ]).pipe(
            Effect.map(([ps, lsof]) => {
              const groups = new Map<number, [number, number]>();
              for (const line of ps.timedOut ? [] : ps.stdout.split("\n")) {
                const [pid, group, foregroundGroup] = line.trim().split(/\s+/).map(Number);
                if (pid !== undefined && group !== undefined && foregroundGroup !== undefined) {
                  groups.set(pid, [group, foregroundGroup]);
                }
              }
              const stdins = new Map<number, string>();
              let pid = 0;
              for (const line of lsof.timedOut ? [] : lsof.stdout.split("\n")) {
                if (line.startsWith("p")) pid = Number(line.slice(1));
                else if (line.startsWith("n")) stdins.set(pid, line.slice(1));
              }
              return processIds.map((id): ProcessStdin => ({
                stdin: stdins.get(id) ?? null,
                group: groups.get(id)?.[0] ?? null,
                foregroundGroup: groups.get(id)?.[1] ?? null,
              }));
            }),
            Effect.orElseSucceed(() =>
              processIds.map(() => ({ stdin: null, group: null, foregroundGroup: null })),
            ),
          ));
  // Only a foreground program reading the terminal holds a script. Without job control, as in a
  // bash rc file, a background job's stdin is /dev/null; with it, the job has its own group.
  const readsTerminal = (processIds: ReadonlyArray<number>, device: string) =>
    Effect.map(processStdin(processIds), (entries) =>
      entries.some(
        ({ stdin, group, foregroundGroup }) =>
          (stdin === null || stdin === device) &&
          (group === null || foregroundGroup === null || group === foregroundGroup),
      ),
    );
  // A silent startup child can appear between polls. Only a fresh, successful check rules it out.
  const startupShellBusy = (process: PtyAdapter.PtyProcess, shell: string | null) =>
    acquireSubprocessInspector(PROCESS_TABLE_QUERY_TIMEOUT).pipe(
      Effect.flatMap(({ inspector }) => Effect.fromResult(inspector)),
      Effect.flatMap((inspect) => inspect(process.pid, shell)),
      Effect.flatMap((result) => {
        const device = process.device;
        if (!result.hasRunningSubprocess || platform === "win32" || device === undefined) {
          return Effect.succeed(result.hasRunningSubprocess);
        }
        const children = result.processIds.filter((pid) => pid !== process.pid);
        return children.length === 0 ? Effect.succeed(true) : readsTerminal(children, device);
      }),
      Effect.orElseSucceed(() => true),
    );
  const subprocessPollIntervalMs =
    options.subprocessPollIntervalMs ?? DEFAULT_SUBPROCESS_POLL_INTERVAL_MS;
  const processKillGraceMs = options.processKillGraceMs ?? DEFAULT_PROCESS_KILL_GRACE_MS;
  const maxRetainedInactiveSessions =
    options.maxRetainedInactiveSessions ?? DEFAULT_MAX_RETAINED_INACTIVE_SESSIONS;
  const registerTerminalProcesses = options.registerTerminalProcesses ?? (() => Effect.void);
  const unregisterTerminal = options.unregisterTerminal ?? (() => Effect.void);

  yield* fileSystem.makeDirectory(logsDir, { recursive: true }).pipe(Effect.orDie);

  const managerId = NodeCrypto.randomUUID();
  const deltaByteLimit = Math.min(historyByteLimit, DEFAULT_MAX_TERMINAL_BUFFER_BYTES);
  let sessionGenerationCounter = 0;
  const nextSessionGeneration = () => `${managerId}:${++sessionGenerationCounter}`;
  const resetSessionGeneration = (session: TerminalSessionState) => {
    session.sessionGeneration = nextSessionGeneration();
    session.outputDeltas = [];
    session.outputDeltaHead = 0;
    session.outputDeltaBytes = 0;
    session.outputDeltaBaseSequence = session.eventSequence;
    session.outputDeltaEvictedThroughSequence = session.eventSequence;
    session.outputDeltaBasePending = session.pendingHistoryControlSequence.length > 0;
    session.outputDeltaTrailingHighSurrogate = false;
    session.omittedQueries = [];
  };
  const recordOutputDelta = (
    session: TerminalSessionState,
    sequence: number,
    data: string,
    pendingAfter: boolean,
  ) => {
    const byteLength = Buffer.byteLength(data);
    const lastUnit = data.length > 0 ? data.charCodeAt(data.length - 1) : 0;
    const endsWithHighSurrogate =
      data.length > 0
        ? lastUnit >= 0xd800 && lastUnit <= 0xdbff
        : session.outputDeltaTrailingHighSurrogate;
    session.outputDeltaTrailingHighSurrogate = endsWithHighSurrogate;
    const boundaryUnsafe = pendingAfter || endsWithHighSurrogate;
    if (byteLength > deltaByteLimit) {
      session.outputDeltas = [];
      session.outputDeltaHead = 0;
      session.outputDeltaBytes = 0;
      session.outputDeltaEvictedThroughSequence = sequence;
      session.outputDeltaBasePending = boundaryUnsafe;
      return;
    }
    session.outputDeltas.push({
      sequence,
      data,
      byteLength,
      pendingAfter: boundaryUnsafe,
    });
    session.outputDeltaBytes += byteLength;
    while (
      session.outputDeltaHead < session.outputDeltas.length &&
      (session.outputDeltaBytes > deltaByteLimit ||
        session.outputDeltas.length - session.outputDeltaHead > MAX_OUTPUT_DELTA_ENTRIES)
    ) {
      const evicted = session.outputDeltas[session.outputDeltaHead]!;
      session.outputDeltas[session.outputDeltaHead] = undefined;
      session.outputDeltaHead += 1;
      session.outputDeltaBytes -= evicted.byteLength;
      session.outputDeltaEvictedThroughSequence = evicted.sequence;
      session.outputDeltaBasePending = evicted.pendingAfter;
    }
    if (session.outputDeltaHead * 2 >= session.outputDeltas.length) {
      session.outputDeltas = session.outputDeltas.slice(session.outputDeltaHead);
      session.outputDeltaHead = 0;
    }
  };
  const managerStateRef = yield* SynchronizedRef.make<TerminalManagerState>({
    sessions: new Map(),
    killFibers: new Map(),
  });
  // Keep close markers in memory so unknown IDs recover after a server restart.
  const closedSessionKeys = new Set<string>();
  const reservedSessions = new Set<TerminalSessionState>();
  const threadLocks = yield* KeyedLock.make<string>();
  const terminalEventListeners = new Set<(event: TerminalEvent) => Effect.Effect<void>>();
  const sessionEventListeners = new Map<
    string,
    Set<(event: TerminalEvent) => Effect.Effect<void>>
  >();
  const metadataListeners = new Set<(change: TerminalMetadataChange) => void>();
  const enqueueMetadataChange = (change: TerminalMetadataChange) => {
    for (const listener of metadataListeners) listener(change);
  };
  const sessionStarted = yield* Latch.make();
  const workerScope = yield* Scope.make("sequential");
  yield* Effect.addFinalizer(() => Scope.close(workerScope, Exit.void));

  const clock = yield* Clock.Clock;
  const pasteIdleMillis = 15_000;
  const pasteEndOverlap = TERMINAL_BRACKETED_PASTE_END.length - 1;
  const activePastes = new WeakMap<
    PtyAdapter.PtyProcess,
    {
      readonly owner: string;
      readonly finished: Deferred.Deferred<void>;
      lastWrite: number;
      readonly bracketed: boolean;
      trailingData: string;
    }
  >();

  const releasePaste = (process: PtyAdapter.PtyProcess | null) => {
    if (process === null) return;
    const paste = activePastes.get(process);
    if (!paste) return;
    activePastes.delete(process);
    Deferred.doneUnsafe(paste.finished, Effect.void);
  };

  // A terminal nobody reads raw yet keeps this many bytes of an input line and drops the rest
  // (Linux N_TTY, MAX_CANON elsewhere), so a longer command typed into a starting shell is cut.
  const canonicalLineBytes = platform === "win32" ? undefined : platform === "linux" ? 4095 : 1023;
  const exceedsCanonicalLine = (data: string) =>
    canonicalLineBytes !== undefined &&
    // A UTF-16 code unit is at most three UTF-8 bytes, so keystrokes skip the scan.
    data.length * 3 > canonicalLineBytes &&
    data.split(/[\r\n]/).some((line) => Buffer.byteLength(line) > canonicalLineBytes);
  // `true` once a shell reads raw; a Deferred while a write watches for that, which resolves
  // `false` when the shell is still reading whole lines at the deadline.
  const firstInputs = new WeakMap<PtyAdapter.PtyProcess, Deferred.Deferred<boolean> | true>();
  // Shells whose first input already started a watch, so later short input skips it.
  const watchedInputs = new WeakSet<PtyAdapter.PtyProcess>();
  // A held line resolves `true` once written; input typed after a failed one is dropped with it.
  const heldLines = new WeakMap<
    PtyAdapter.PtyProcess,
    {
      readonly written: Deferred.Deferred<boolean>;
      readonly cancel: Deferred.Deferred<void>;
      cancelled?: boolean;
    }
  >();
  // Output that keeps arriving would otherwise start a probe as soon as the last one ends.
  const rawInputProbeSpacing = "250 millis";
  // Long enough for slow startup files; a shell with no line editor never reads raw.
  const rawInputWait = "60 seconds";

  const watchRawInput = Effect.fnUntraced(function* (
    session: TerminalSessionState,
    process: PtyAdapter.PtyProcess,
  ) {
    const raw = Deferred.makeUnsafe<boolean>();
    firstInputs.set(process, raw);
    watchedInputs.add(process);
    let changed = Deferred.makeUnsafe<void>();
    const wake = () => Deferred.doneUnsafe(changed, Effect.void);
    // A line editor enters raw mode and then draws its prompt, so output is when to look again;
    // the interval covers one that draws nothing.
    const stopData = process.onData(wake);
    let exited = false;
    const stopExit = process.onExit(() => {
      exited = true;
      wake();
    });
    yield* Effect.gen(function* () {
      while (!exited && session.process === process && session.status === "running") {
        const next = Deferred.makeUnsafe<void>();
        changed = next;
        if ((yield* canonicalInput(process)) !== true) return;
        yield* Deferred.await(next).pipe(Effect.timeoutOption("1 second"));
        if (!exited) yield* Effect.sleep(rawInputProbeSpacing);
      }
    }).pipe(
      Effect.timeoutOption(rawInputWait),
      Effect.onExit((exit) =>
        Effect.sync(() => {
          stopData();
          stopExit();
          const ready = Exit.isSuccess(exit) && Option.isSome(exit.value);
          // A write that gave up leaves the next overlong one to look again.
          if (ready) firstInputs.set(process, true);
          else firstInputs.delete(process);
          Deferred.doneUnsafe(raw, Effect.succeed(ready));
        }),
      ),
      Effect.forkIn(workerScope),
    );
    return raw;
  });

  const publishEvent =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (event: TerminalEvent) {
      if (shouldPublishTerminalMetadataEvent(event)) {
        enqueueMetadataChange({
          type: "changed",
          threadId: event.threadId,
          terminalId: event.terminalId,
        });
      }
      const scopedListeners = sessionEventListeners.get(
        toSessionKey(event.threadId, event.terminalId),
      );
      if (scopedListeners !== undefined) {
        for (const listener of scopedListeners) {
          yield* listener(event).pipe(Effect.ignoreCause({ log: true }));
        }
      }
      for (const listener of terminalEventListeners) {
        yield* listener(event).pipe(Effect.ignoreCause({ log: true }));
      }
    });

  const encodedHistoryPath = (threadId: string, terminalId: string) =>
    path.join(
      logsDir,
      joinHistoryFileName(
        encodedHistoryThreadPart(threadId),
        terminalId === DEFAULT_TERMINAL_ID ? null : Base64Url.encode(terminalId),
      ),
    );

  const historyPath = (threadId: string, terminalId: string) => {
    const encoded = encodedHistoryPath(threadId, terminalId);
    if (path.basename(encoded).length <= MAX_HISTORY_FILENAME_BYTES) return encoded;
    return path.join(
      logsDir,
      joinHistoryFileName(
        hashedHistoryThreadPart(threadId),
        terminalId === DEFAULT_TERMINAL_ID ? null : hashId(terminalId),
      ),
    );
  };

  const legacyHistoryName = (threadId: string) => `${legacySafeThreadId(threadId)}.log`;
  // Legacy names in the current "terminal_" namespace would alias another thread's history,
  // case-insensitively on some filesystems.
  const hasLegacyHistoryName = (threadId: string) =>
    !legacySafeThreadId(threadId).toLowerCase().startsWith("terminal_");

  const historyPaths = (threadId: string, terminalId: string) => [
    ...new Set([
      historyPath(threadId, terminalId),
      encodedHistoryPath(threadId, terminalId),
      ...(terminalId === DEFAULT_TERMINAL_ID && hasLegacyHistoryName(threadId)
        ? [path.join(logsDir, legacyHistoryName(threadId))]
        : []),
    ]),
  ];

  const historyExists = (filePath: string) => {
    const name = path.basename(filePath);
    // An oversized old path can itself fail on access. Directory entries also
    // preserve migration of such histories on filesystems with a larger limit.
    return name.length <= MAX_HISTORY_FILENAME_BYTES
      ? fileSystem.exists(filePath)
      : fileSystem.readDirectory(logsDir).pipe(Effect.map((entries) => entries.includes(name)));
  };

  const readManagerState = SynchronizedRef.get(managerStateRef);

  const modifyManagerState = <A>(
    f: (state: TerminalManagerState) => readonly [A, TerminalManagerState],
  ) => SynchronizedRef.modify(managerStateRef, f);

  const withThreadLock = <A, E, R>(
    threadId: string,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> => threadLocks.withLock(threadId, effect);

  const terminalViewers = new Map<string, Map<string, TerminalViewer>>();
  let anonymousViewerCount = 0;

  const retainViewer = (sessionKey: string, viewerId: string, grid: TerminalGrid | null) => {
    let viewers = terminalViewers.get(sessionKey);
    if (!viewers) {
      viewers = new Map();
      terminalViewers.set(sessionKey, viewers);
    }
    const viewer = viewers.get(viewerId);
    if (viewer) {
      viewer.streams += 1;
      // After a viewer's first size, resizes own it; attach retries resend the original size.
      viewer.grid ??= grid;
    } else {
      viewers.set(viewerId, { streams: 1, grid, answersQueries: false, behindStreams: 0 });
    }
  };

  /** Returns whether the viewer left, which can grow the shared grid. */
  const releaseViewer = (sessionKey: string, viewerId: string) => {
    const viewers = terminalViewers.get(sessionKey);
    const viewer = viewers?.get(viewerId);
    if (!viewers || !viewer) return false;
    viewer.streams -= 1;
    if (viewer.streams > 0) return false;
    viewers.delete(viewerId);
    if (viewers.size === 0) terminalViewers.delete(sessionKey);
    return true;
  };

  // The first attached viewer to answer a query keeps answering until it detaches or falls behind.
  const acceptsQueryReply = (sessionKey: string, viewerId: string | undefined) => {
    const viewers = terminalViewers.get(sessionKey);
    const viewer = viewerId === undefined ? undefined : viewers?.get(viewerId);
    if (viewerId !== undefined && (!viewer || viewer.behindStreams > 0)) return false;
    if (viewer?.answersQueries) return true;
    for (const other of viewers?.values() ?? []) {
      if (other.answersQueries && other.behindStreams === 0) return false;
    }
    for (const other of viewers?.values() ?? []) other.answersQueries = false;
    if (viewer) viewer.answersQueries = true;
    return true;
  };

  // The smallest attached viewer bounds each axis, so every viewer can draw the whole grid.
  const sharedViewerGrid = (sessionKey: string): TerminalGrid | null => {
    let shared: TerminalGrid | null = null;
    for (const viewer of terminalViewers.get(sessionKey)?.values() ?? []) {
      if (!viewer.grid) continue;
      shared = shared
        ? {
            cols: Math.min(shared.cols, viewer.grid.cols),
            rows: Math.min(shared.rows, viewer.grid.rows),
          }
        : viewer.grid;
    }
    return shared;
  };

  /** Attached viewers own the size; a caller's own size only applies when none has reported one. */
  const withSharedGrid = <
    A extends { readonly cols?: number | undefined; readonly rows?: number | undefined },
  >(
    sessionKey: string,
    input: A,
  ): A => {
    const shared = sharedViewerGrid(sessionKey);
    return shared ? { ...input, cols: shared.cols, rows: shared.rows } : input;
  };

  // Renderers draw the PTY grid, so every size change reaches them. It rides on activity
  // because older clients reject unknown event types.
  const resizeSession = Effect.fnUntraced(function* (
    session: TerminalSessionState,
    process: PtyAdapter.PtyProcess,
    cols: number,
    rows: number,
  ) {
    yield* resizePtyProcess(session, process, cols, rows);
    session.cols = cols;
    session.rows = rows;
    session.updatedAt = yield* nowIso;
    const eventStamp = advanceEventSequence(session);
    yield* publishEvent({
      type: "activity",
      threadId: session.threadId,
      terminalId: session.terminalId,
      sequence: eventStamp.sequence,
      hasRunningSubprocess: session.hasRunningSubprocess,
      label: terminalWireLabel(session),
      cols,
      rows,
    });
  });

  const applySharedGrid = Effect.fnUntraced(function* (threadId: string, terminalId: string) {
    const session = yield* getSession(threadId, terminalId);
    if (Option.isNone(session)) return;
    const process = session.value.process;
    const shared = sharedViewerGrid(toSessionKey(threadId, terminalId));
    if (
      !process ||
      session.value.status !== "running" ||
      !shared ||
      (shared.cols === session.value.cols && shared.rows === session.value.rows)
    ) {
      return;
    }
    yield* resizeSession(session.value, process, shared.cols, shared.rows);
  });

  const clearKillFiber = Effect.fn("terminal.clearKillFiber")(function* (
    process: PtyAdapter.PtyProcess | null,
  ) {
    if (!process) return;
    const fiber: Option.Option<Fiber.Fiber<void, never>> = yield* modifyManagerState<
      Option.Option<Fiber.Fiber<void, never>>
    >((state) => {
      const existing: Option.Option<Fiber.Fiber<void, never>> = Option.fromNullishOr(
        state.killFibers.get(process),
      );
      if (Option.isNone(existing)) {
        return [Option.none<Fiber.Fiber<void, never>>(), state] as const;
      }
      const killFibers = new Map(state.killFibers);
      killFibers.delete(process);
      return [existing, { ...state, killFibers }] as const;
    });
    if (Option.isSome(fiber)) {
      yield* Fiber.interrupt(fiber.value).pipe(Effect.ignore);
    }
  });

  const registerKillFiber = Effect.fn("terminal.registerKillFiber")(function* (
    process: PtyAdapter.PtyProcess,
    fiber: Fiber.Fiber<void, never>,
  ) {
    yield* modifyManagerState((state) => {
      // Children may finalize before registration; check inside the synchronized update to avoid retaining finished fibers.
      if (fiber.pollUnsafe() !== undefined) {
        return [undefined, state] as const;
      }
      const killFibers = new Map(state.killFibers);
      killFibers.set(process, fiber);
      return [undefined, { ...state, killFibers }] as const;
    });
  });

  const runKillEscalation = Effect.fn("terminal.runKillEscalation")(function* (
    process: PtyAdapter.PtyProcess,
    threadId: string,
    terminalId: string,
  ) {
    // Subscribe before SIGTERM to catch immediate exits; Effect.ensuring releases even on interruption, unlike JS finally.
    const exited = Deferred.makeUnsafe<void>();
    const unsubscribeExit = process.onExit(() => {
      Deferred.doneUnsafe(exited, Effect.void);
    });
    yield* Effect.gen(function* () {
      // Interactive shells ignore SIGTERM but pass SIGHUP to their background jobs, skipping nohup'd and disowned ones.
      // Windows ignores the signal and node-pty kills the whole tree there.
      if (platform !== "win32") {
        yield* Effect.sync(() => {
          try {
            process.kill("SIGHUP");
          } catch {
            // The SIGTERM below reports a shell that can no longer be signalled.
          }
        });
      }
      const terminated = yield* Effect.try({
        try: () => process.kill("SIGTERM"),
        catch: (cause) =>
          new TerminalProcessSignalError({
            cause,
            signal: "SIGTERM",
            terminalPid: process.pid,
          }),
      }).pipe(
        Effect.as(true),
        Effect.catch((error) =>
          Effect.logWarning("failed to kill terminal process", {
            threadId,
            terminalId,
            signal: "SIGTERM",
            cause: error,
          }).pipe(Effect.as(false)),
        ),
      );
      if (!terminated) {
        return;
      }

      const exitedBeforeGrace = yield* Deferred.await(exited).pipe(
        Effect.as(true),
        Effect.timeoutOrElse({
          duration: processKillGraceMs,
          orElse: () => Effect.succeed(false),
        }),
      );
      if (exitedBeforeGrace) {
        return;
      }

      yield* Effect.try({
        try: () => process.kill("SIGKILL"),
        catch: (cause) =>
          new TerminalProcessSignalError({
            cause,
            signal: "SIGKILL",
            terminalPid: process.pid,
          }),
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("failed to force-kill terminal process", {
            threadId,
            terminalId,
            signal: "SIGKILL",
            cause: error,
          }),
        ),
      );
    }).pipe(Effect.ensuring(Effect.sync(unsubscribeExit)));
  });

  const startKillEscalation = Effect.fn("terminal.startKillEscalation")(function* (
    process: PtyAdapter.PtyProcess,
    threadId: string,
    terminalId: string,
  ) {
    const fiber = yield* runKillEscalation(process, threadId, terminalId).pipe(
      Effect.ensuring(
        modifyManagerState((state) => {
          if (!state.killFibers.has(process)) {
            return [undefined, state] as const;
          }
          const killFibers = new Map(state.killFibers);
          killFibers.delete(process);
          return [undefined, { ...state, killFibers }] as const;
        }),
      ),
      Effect.forkIn(workerScope),
    );

    yield* registerKillFiber(process, fiber);
  });

  const persistedHistory = new WeakMap<BoundedTerminalHistory, TerminalHistoryPersistenceCursor>();
  const closedHistories = new WeakSet<BoundedTerminalHistory>();
  const liveHistories = new WeakMap<BoundedTerminalHistory, Deferred.Deferred<void>>();
  const finishOutput = (history: BoundedTerminalHistory) => {
    const stopped = liveHistories.get(history);
    if (!stopped) return;
    liveHistories.delete(history);
    Deferred.doneUnsafe(stopped, Effect.void);
  };
  // Flushes run outside the worker's dispatcher; writes stay one at a time, as when it ran them
  // all. Distinct terminal ids can also share a file on case-insensitive filesystems.
  const historyWrites = yield* Semaphore.make(1);
  const persistWorker = yield* makeKeyedCoalescingWorker<
    string,
    PersistHistoryRequest,
    never,
    never
  >({
    merge: (current, next) => {
      if (closedHistories.has(next.history)) return current;
      if (closedHistories.has(current.history)) return next;
      return {
        history: next.history,
        immediate: current.immediate || next.immediate,
      };
    },
    process: Effect.fn("terminal.persistHistoryWorker")(function* (sessionKey, request) {
      if (closedHistories.has(request.history)) {
        return;
      }
      // Waiting for more output after the PTY stops holds evicted histories in
      // the queue and stalls close or reopen for the full debounce interval.
      const stopped = liveHistories.get(request.history);
      if (!request.immediate && stopped) {
        yield* Deferred.await(stopped).pipe(Effect.timeoutOption(DEFAULT_PERSIST_DEBOUNCE_MS));
      }
      if (closedHistories.has(request.history)) {
        return;
      }

      const [threadId, terminalId] = sessionKey.split("\u0000");
      if (!threadId || !terminalId) {
        return;
      }

      const update = request.history.persistenceUpdate(
        request.immediate ? undefined : persistedHistory.get(request.history),
      );
      if (update.append && update.data.length === 0) return;
      // An append may partially succeed before failing. Retry from a full snapshot,
      // never from an uncertain file offset.
      persistedHistory.delete(request.history);
      yield* fileSystem
        .writeFileString(historyPath(threadId, terminalId), update.data, {
          flag: update.append ? "a" : "w",
        })
        .pipe(
          historyWrites.withPermits(1),
          Effect.tap(() => Effect.sync(() => persistedHistory.set(request.history, update.cursor))),
          Effect.catch((error) =>
            Effect.logWarning("failed to persist terminal history", {
              threadId,
              terminalId,
              error,
            }),
          ),
        );
    }),
  });

  // Runs for every output chunk; a span each would flood the trace file.
  const queuePersist = Effect.fnUntraced(function* (
    threadId: string,
    terminalId: string,
    history: BoundedTerminalHistory,
  ) {
    if (closedHistories.has(history)) {
      return;
    }
    yield* persistWorker.enqueue(toSessionKey(threadId, terminalId), {
      history,
      immediate: false,
    });
  });

  const flushPersist = Effect.fn("terminal.flushPersist")(function* (
    threadId: string,
    terminalId: string,
  ) {
    yield* persistWorker.drainKey(toSessionKey(threadId, terminalId));
  });

  const persistHistory = Effect.fn("terminal.persistHistory")(function* (
    threadId: string,
    terminalId: string,
    history: BoundedTerminalHistory,
  ) {
    yield* persistWorker.enqueue(toSessionKey(threadId, terminalId), {
      history,
      immediate: true,
    });
    yield* persistWorker.flushKey(toSessionKey(threadId, terminalId));
  });

  const readHistoryTail = Effect.fn("terminal.readHistoryTail")(function* (filePath: string) {
    const file = yield* fileSystem.open(filePath, { flag: "r" });
    const info = yield* file.stat;
    const limit = BigInt(historyByteLimit);
    const offset = info.size > limit ? info.size - limit : 0n;
    // The tail can start inside a control sequence; only the bytes before it say which.
    const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
    let sequenceState = TERMINAL_SEQUENCE_GROUND;
    const skipped = new Uint8Array(Math.min(Number(offset), 64 * 1024));
    for (let remaining = Number(offset); remaining > 0;) {
      const read = Number(yield* file.read(skipped.subarray(0, remaining)));
      if (read === 0) break;
      remaining -= read;
      sequenceState = terminalSequenceStateAfter(
        sequenceState,
        decoder.decode(skipped.subarray(0, read), { stream: true }),
      );
    }
    yield* file.seek(offset, "start");
    const bytes = new Uint8Array(Number(info.size - offset));
    let length = 0;
    while (length < bytes.length) {
      const read = Number(yield* file.read(bytes.subarray(length)));
      if (read === 0) break;
      length += read;
    }
    let start = 0;
    if (offset > 0n) {
      // A tail read can start inside a UTF-8 code point. Skip its remaining bytes.
      while (start < length && ((bytes[start] ?? 0) & 0xc0) === 0x80) start += 1;
    }
    sequenceState = terminalSequenceStateAfter(
      sequenceState,
      decoder.decode(bytes.subarray(0, start)),
    );
    const history = new TextDecoder("utf-8", { ignoreBOM: true }).decode(
      bytes.subarray(start, length),
    );
    return {
      history: history.slice(terminalSequenceEnd(sequenceState, history)),
      truncated: offset > 0n,
    };
  });

  const readHistory = Effect.fn("terminal.readHistory")(function* (
    threadId: string,
    terminalId: string,
  ) {
    const nextPath = historyPath(threadId, terminalId);
    for (const sourcePath of historyPaths(threadId, terminalId)) {
      const migrating = sourcePath !== nextPath;
      const operation = migrating ? "migrate" : "read";
      if (
        !(yield* historyExists(sourcePath).pipe(
          Effect.mapError(
            (cause) => new TerminalHistoryError({ operation, threadId, terminalId, cause }),
          ),
        ))
      )
        continue;
      const { history: raw, truncated } = yield* readHistoryTail(sourcePath).pipe(
        Effect.scoped,
        Effect.mapError(
          (cause) => new TerminalHistoryError({ operation, threadId, terminalId, cause }),
        ),
      );
      const history = new BoundedTerminalHistory(historyLineLimit, raw, historyByteLimit);
      const capped = history.value();
      if (migrating || truncated || capped !== raw) {
        const write = Effect.gen(function* () {
          const temporaryPath = yield* fileSystem.makeTempFileScoped({
            directory: logsDir,
            prefix: ".history-",
          });
          yield* fileSystem.writeFileString(temporaryPath, capped);
          yield* fileSystem.rename(temporaryPath, nextPath);
        }).pipe(
          Effect.scoped,
          Effect.mapError(
            (cause) =>
              new TerminalHistoryError({
                operation: migrating ? "migrate" : "truncate",
                threadId,
                terminalId,
                cause,
              }),
          ),
        );
        yield* migrating
          ? write
          : write.pipe(
              Effect.catch((error) =>
                Effect.logWarning("failed to compact terminal history", {
                  threadId,
                  terminalId,
                  error,
                }),
              ),
            );
      }
      if (migrating) {
        yield* fileSystem.remove(sourcePath, { force: true }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("failed to remove legacy terminal history", {
              threadId,
              terminalId,
              error,
            }),
          ),
        );
      }
      return history;
    }
    return new BoundedTerminalHistory(historyLineLimit, "", historyByteLimit);
  });

  const deleteHistory = Effect.fn("terminal.deleteHistory")(function* (
    threadId: string,
    terminalId: string,
  ) {
    yield* Effect.forEach(
      historyPaths(threadId, terminalId),
      (filePath) =>
        Effect.gen(function* () {
          if (yield* historyExists(filePath)) {
            yield* fileSystem.remove(filePath, { force: true });
          }
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("failed to delete terminal history", {
              threadId,
              terminalId,
              error,
            }),
          ),
        ),
      { discard: true },
    );
  });

  const deleteAllHistoryForThread = Effect.fn("terminal.deleteAllHistoryForThread")(function* (
    threadId: string,
  ) {
    const threadParts = [encodedHistoryThreadPart(threadId), hashedHistoryThreadPart(threadId)];
    const entries = yield* fileSystem
      .readDirectory(logsDir, { recursive: false })
      .pipe(Effect.orElseSucceed(() => [] as Array<string>));
    yield* Effect.forEach(
      entries.filter(
        (name) =>
          (hasLegacyHistoryName(threadId) && name === legacyHistoryName(threadId)) ||
          threadParts.some((part) => name === `${part}.log` || name.startsWith(`${part}_`)),
      ),
      (name) =>
        fileSystem.remove(path.join(logsDir, name), { force: true }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("failed to delete terminal histories for thread", {
              threadId,
              error,
            }),
          ),
        ),
      { discard: true },
    );
  });

  const assertValidCwd = Effect.fn("terminal.assertValidCwd")(function* (cwd: string) {
    const stat = fileSystem.stat(cwd).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          cause.reason._tag === "NotFound"
            ? new TerminalCwdNotFoundError({ cwd })
            : new TerminalCwdStatError({ cwd, cause }),
      }),
    );
    const stats = yield* stat.pipe(
      Effect.catchTags({
        TerminalCwdNotFoundError: (error) =>
          Effect.flatMap(TerminalCwdRecovery, (recover) =>
            recover(error).pipe(Effect.andThen(stat)),
          ),
      }),
    );
    if (stats.type !== "Directory") {
      return yield* new TerminalCwdNotDirectoryError({ cwd });
    }
  });

  const getSession = Effect.fn("terminal.getSession")(function* (
    threadId: string,
    terminalId: string,
  ): Effect.fn.Return<Option.Option<TerminalSessionState>> {
    return yield* Effect.map(readManagerState, (state) =>
      Option.fromNullishOr(state.sessions.get(toSessionKey(threadId, terminalId))),
    );
  });

  const requireSession = Effect.fn("terminal.requireSession")(function* (
    threadId: string,
    terminalId: string,
  ): Effect.fn.Return<TerminalSessionState, TerminalSessionLookupError> {
    return yield* Effect.flatMap(getSession(threadId, terminalId), (session) =>
      Effect.fromOption(session, () => new TerminalSessionLookupError({ threadId, terminalId })),
    );
  });

  const sessionsForThread = Effect.fn("terminal.sessionsForThread")(function* (threadId: string) {
    return yield* readManagerState.pipe(
      Effect.map((state) =>
        [...state.sessions.values()].filter((session) => session.threadId === threadId),
      ),
    );
  });

  const canEvictSession = (session: TerminalSessionState) =>
    (session.status === "exited" || session.status === "error") && !reservedSessions.has(session);

  const evictInactiveSessionsIfNeeded = Effect.fn("terminal.evictInactiveSessionsIfNeeded")(
    function* () {
      yield* modifyManagerState((state) => {
        const inactiveSessions = [...state.sessions.values()].filter(canEvictSession);
        if (inactiveSessions.length <= maxRetainedInactiveSessions) {
          return [undefined, state] as const;
        }

        inactiveSessions.sort(
          (left, right) =>
            left.updatedAt.localeCompare(right.updatedAt) ||
            left.threadId.localeCompare(right.threadId) ||
            left.terminalId.localeCompare(right.terminalId),
        );

        const sessions = new Map(state.sessions);

        const toEvict = inactiveSessions.length - maxRetainedInactiveSessions;
        for (const { threadId, terminalId } of inactiveSessions.slice(0, toEvict)) {
          const key = toSessionKey(threadId, terminalId);
          sessions.delete(key);
          closedSessionKeys.add(key);
          enqueueMetadataChange({ type: "removed", threadId, terminalId });
        }

        return [undefined, { ...state, sessions }] as const;
      });
    },
  );

  // Runs for every output burst; a span each would flood the trace file.
  const drainProcessEvents = Effect.fnUntraced(function* (
    session: TerminalSessionState,
    expectedPid: number,
  ) {
    while (true) {
      const action: DrainProcessEventAction = yield* Effect.sync(() => {
        if (session.pid !== expectedPid || !session.process || session.status !== "running") {
          session.pendingProcessEvents = [];
          session.pendingProcessEventIndex = 0;
          session.processEventDrainRunning = false;
          return { type: "idle" } as const;
        }

        const nextEvent = session.pendingProcessEvents[session.pendingProcessEventIndex];
        if (!nextEvent) {
          session.pendingProcessEvents = [];
          session.pendingProcessEventIndex = 0;
          session.processEventDrainRunning = false;
          return { type: "idle" } as const;
        }

        session.pendingProcessEvents[session.pendingProcessEventIndex] = undefined;
        session.pendingProcessEventIndex += 1;
        if (session.pendingProcessEventIndex * 2 >= session.pendingProcessEvents.length) {
          session.pendingProcessEvents = session.pendingProcessEvents.slice(
            session.pendingProcessEventIndex,
          );
          session.pendingProcessEventIndex = 0;
        }

        if (nextEvent.type === "output") {
          const omitted: string[] = [];
          const held = session.pendingHistoryControlSequence;
          const sanitized = sanitizeTerminalHistoryChunk(held, nextEvent.data, omitted);
          session.pendingHistoryControlSequence = sanitized.pendingControlSequence;
          // The sanitizer joins split control sequences and excludes restored history.
          if (session.shellStartup && lineEditorReading(sanitized.visibleText, false)) {
            finishShellStartup(session, "ready");
          }
          if (sanitized.visibleText.length > 0) {
            session.history.append(sanitized.visibleText);
          }
          const eventStamp = advanceEventSequence(session);
          if (omitted.length > 0) {
            recordOmittedQueries(session, eventStamp.sequence, omitted.join(""));
          }
          // PowerShell on Linux and macOS waits for the cursor position before every prompt. A viewer
          // that attaches later never gets the query, so without one the server answers it.
          const asksCursor =
            platform !== "win32" &&
            omitted.at(-1) === CURSOR_QUERY &&
            `${held}${nextEvent.data}`.endsWith(CURSOR_QUERY) &&
            /(?:^|\/)pwsh[^/]*$/.test(session.shell ?? "") &&
            !terminalViewers.has(toSessionKey(session.threadId, session.terminalId));
          recordOutputDelta(
            session,
            eventStamp.sequence,
            sanitized.visibleText,
            session.pendingHistoryControlSequence.length > 0,
          );

          return {
            type: "output",
            threadId: session.threadId,
            terminalId: session.terminalId,
            sequence: eventStamp.sequence,
            history: sanitized.visibleText.length > 0 ? session.history : null,
            data: nextEvent.data,
            asksCursor,
          } as const;
        }

        const process = session.process;
        cleanupProcessHandles(session);
        session.process = null;
        releasePaste(process);
        finishOutput(session.history);
        session.pid = null;
        session.hasRunningSubprocess = false;
        session.childCommandLabel = null;
        session.status = "exited";
        session.pendingHistoryControlSequence = "";
        session.omittedQueries = [];
        session.pendingProcessEvents = [];
        session.pendingProcessEventIndex = 0;
        session.processEventDrainRunning = false;
        session.exitCode = Number.isInteger(nextEvent.event.exitCode)
          ? nextEvent.event.exitCode
          : null;
        session.exitSignal = Number.isInteger(nextEvent.event.signal)
          ? nextEvent.event.signal
          : null;
        const eventStamp = advanceEventSequence(session);

        return {
          type: "exit",
          process,
          threadId: session.threadId,
          terminalId: session.terminalId,
          sequence: eventStamp.sequence,
          exitCode: session.exitCode,
          exitSignal: session.exitSignal,
        } as const;
      });

      if (action.type === "idle") {
        return;
      }

      if (action.type === "output") {
        if (action.history !== null) {
          yield* queuePersist(action.threadId, action.terminalId, action.history);
        }

        if (action.asksCursor) {
          // A program in the shell may never read an answer, which would then spoil the next command.
          yield* fetchProcessTableSnapshot(CLOSE_IDLE_QUERY_TIMEOUT.posix).pipe(
            Effect.timeoutOption(CLOSE_IDLE_QUERY_TIMEOUT.posix),
            Effect.map((table) => {
              if (
                Option.isSome(table) &&
                Result.isSuccess(table.value.snapshot) &&
                !table.value.snapshot.success.childrenByParent.has(expectedPid) &&
                session.outputDeltas.at(-1)?.sequence === action.sequence &&
                session.pendingProcessEvents.length === 0
              ) {
                const report = cursorPositionReport(session);
                if (report !== null) session.process?.write(report);
              }
            }),
            // Writing fails only while the PTY closes, when nothing waits for the answer.
            Effect.ignoreCause,
            Effect.forkIn(workerScope),
          );
        }

        yield* publishEvent({
          type: "output",
          threadId: action.threadId,
          terminalId: action.terminalId,
          sequence: action.sequence,
          data: action.data,
        });
        continue;
      }

      yield* clearKillFiber(action.process);
      yield* unregisterTerminal({
        threadId: action.threadId,
        terminalId: action.terminalId,
      });
      yield* publishEvent({
        type: "exited",
        threadId: action.threadId,
        terminalId: action.terminalId,
        sequence: action.sequence,
        exitCode: action.exitCode,
        exitSignal: action.exitSignal,
      });
      yield* evictInactiveSessionsIfNeeded();
      return;
    }
  });

  const stopProcess = Effect.fn("terminal.stopProcess")(function* (session: TerminalSessionState) {
    const process = session.process;
    if (!process) return;

    const updatedAt = yield* nowIso;
    yield* modifyManagerState((state) => {
      cleanupProcessHandles(session);
      session.process = null;
      releasePaste(process);
      finishOutput(session.history);
      session.pid = null;
      session.hasRunningSubprocess = false;
      session.childCommandLabel = null;
      session.status = "exited";
      session.pendingHistoryControlSequence = "";
      session.omittedQueries = [];
      session.pendingProcessEvents = [];
      session.pendingProcessEventIndex = 0;
      session.processEventDrainRunning = false;
      session.updatedAt = updatedAt;
      return [undefined, state] as const;
    });

    yield* clearKillFiber(process);
    yield* unregisterTerminal({
      threadId: session.threadId,
      terminalId: session.terminalId,
    });
    yield* startKillEscalation(process, session.threadId, session.terminalId);
    yield* evictInactiveSessionsIfNeeded();
  });

  const trySpawn = Effect.fn("terminal.trySpawn")(function* (
    shellCandidates: ReadonlyArray<ShellCandidate>,
    spawnEnv: NodeJS.ProcessEnv,
    session: TerminalSessionState,
    index = 0,
    lastError: PtyAdapter.PtySpawnError | Cause.TimeoutError | null = null,
  ): Effect.fn.Return<
    { process: PtyAdapter.PtyProcess; shell: string; shellLabel: string },
    PtyAdapter.PtySpawnError | Cause.TimeoutError
  > {
    const candidate = shellCandidates[index];
    if (!candidate) {
      if (Cause.isTimeoutError(lastError)) return yield* lastError;
      return yield* new PtyAdapter.PtySpawnError({
        adapter: "terminal-manager",
        attemptedShells: shellCandidates.map((candidate) => formatShellCandidate(candidate)),
        ...(lastError ? { cause: lastError } : {}),
      });
    }

    // PATH lookup must use the child's working directory, not the server's.
    // With no PATH, execvp searches the system default, never the working directory. A set but
    // empty PATH keeps shell semantics and searches the working directory.
    const searchDirectories = (spawnEnv.PATH ?? spawnEnv.Path ?? spawnEnv.path ?? "/bin:/usr/bin")
      .split(":")
      // An empty entry means the working directory, which resolve("") yields.
      .map((entry) => path.resolve(session.cwd, entry.replace(/^"+|"+$/g, "")));
    // POSIX node-pty can return a PTY before exec fails, so validate before accepting a candidate.
    const shellCommand = candidate.shell.includes("/")
      ? path.resolve(session.cwd, candidate.shell)
      : candidate.shell;
    const explicitPath = shellCommand.includes("/") || shellCommand.includes("\\");
    const lookup =
      platform === "win32"
        ? Result.succeed(candidate.shell)
        : yield* withShellPreparationTimeout(
            // The default resolver's fs promises cannot be aborted; an injected resolver is kept as given.
            resolveExecutable === SpawnExecutableResolution.defaultValue()
              ? probeShellExecutable(
                  explicitPath
                    ? [shellCommand]
                    : searchDirectories.map((directory) => path.join(directory, shellCommand)),
                )
              : Effect.promise(async () =>
                  resolveExecutable(shellCommand, platform, {
                    ...spawnEnv,
                    PATH: searchDirectories.join(":"),
                  }),
                ),
            SHELL_LOOKUP_TIMEOUT,
          ).pipe(Effect.result);
    if (Result.isFailure(lookup) || lookup.success === undefined) {
      return yield* trySpawn(
        shellCandidates,
        spawnEnv,
        session,
        index + 1,
        Result.isFailure(lookup)
          ? lookup.failure
          : (lastError ??
              new PtyAdapter.PtySpawnError({
                adapter: "terminal-manager",
                shell: candidate.shell,
              })),
      );
    }

    const launch = yield* agentScope
      .wrap({
        command: lookup.success,
        args: candidate.args ?? [],
        name: "terminal",
        env: spawnEnv,
        survivesRestart: true,
      })
      .pipe(withShellPreparationTimeout);

    const attempt = yield* Effect.result(
      options.ptyAdapter.spawn({
        shell: launch.command,
        ...(launch.args.length > 0 ? { args: [...launch.args] } : {}),
        cwd: session.cwd,
        cols: session.cols,
        rows: session.rows,
        env: spawnEnv,
      }),
    );

    if (attempt._tag === "Success") {
      return {
        process: attempt.success,
        shell: candidate.shell,
        shellLabel: formatShellCandidate(candidate),
      };
    }

    const spawnError = attempt.failure;
    if (!isRetryableShellSpawnError(spawnError)) {
      return yield* spawnError;
    }

    return yield* trySpawn(
      shellCandidates,
      spawnEnv,
      session,
      index + 1,
      Cause.isTimeoutError(lastError) ? lastError : spawnError,
    );
  });

  const startSession = Effect.fn("terminal.startSession")(function* (
    session: TerminalSessionState,
    input: TerminalStartInput,
    eventType: "started" | "restarted",
  ) {
    yield* stopProcess(session);
    yield* Effect.annotateCurrentSpan({
      "terminal.thread_id": session.threadId,
      "terminal.id": session.terminalId,
      "terminal.event_type": eventType,
      "terminal.cwd": input.cwd,
    });

    const startingAt = yield* nowIso;
    yield* modifyManagerState((state) => {
      session.status = "starting";
      session.startupError = null;
      session.shell = null;
      session.cwd = input.cwd;
      session.worktreePath = input.worktreePath ?? null;
      session.cols = input.cols;
      session.rows = input.rows;
      session.exitCode = null;
      session.exitSignal = null;
      session.hasRunningSubprocess = false;
      session.childCommandLabel = null;
      session.pendingProcessEvents = [];
      session.pendingProcessEventIndex = 0;
      session.processEventDrainRunning = false;
      session.updatedAt = startingAt;
      return [undefined, state] as const;
    });

    let ptyProcess: PtyAdapter.PtyProcess | null = null;
    let startedShell: string | null = null;
    // Holds the managed installs on this terminal's PATH until its process exits.
    const managedInstallScope = yield* Scope.make();

    const startResult = yield* Effect.result(
      increment(terminalSessionsTotal, { lifecycle: eventType }).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            const shellCandidates = yield* resolveShellCandidates(
              shellResolver,
              platform,
              baseEnv,
              session.runtimeEnv?.T3CODE_TERMINAL_SHELL ?? baseEnv.T3CODE_TERMINAL_SHELL,
            ).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              withShellPreparationTimeout,
            );
            const terminalEnv = createTerminalSpawnEnv(
              baseEnv,
              session.runtimeEnv,
              session.runtimeUnsetEnv,
              platform,
              yield* HostProcess.HomeDirectory,
              session.threadId,
              options.browserCommand,
            );
            // Services and containers can start without a locale; shells in the C locale mismeasure non-ASCII prompts.
            if (!terminalEnv.LC_ALL && !terminalEnv.LC_CTYPE && !terminalEnv.LANG) {
              if (platform === "darwin") {
                terminalEnv.LC_CTYPE = "en_US.UTF-8";
              } else if (
                platform === "linux" &&
                // perl and man warn on every start about a locale that is not installed.
                (yield* fileSystem
                  .exists("/usr/lib/locale/C.utf8/LC_CTYPE")
                  .pipe(Effect.orElseSucceed(() => false)))
              ) {
                terminalEnv.LC_CTYPE = "C.UTF-8";
              }
            }
            // Append managed install directories so agent commands resolve without shadowing user/system tools.
            if (
              options.managedBinaryCacheDir !== undefined &&
              options.managedBinaryToolsDir !== undefined
            ) {
              const managedDirectories = yield* acpRegistryManagedBinaryDirectories({
                cacheDir: options.managedBinaryCacheDir,
                toolsDir: options.managedBinaryToolsDir,
                platform,
                architecture,
              }).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
                Scope.provide(managedInstallScope),
                withShellPreparationTimeout,
                Effect.catchTags({ TimeoutError: () => Effect.succeed([]) }),
              );
              if (managedDirectories.length > 0) {
                const delimiter = platform === "win32" ? ";" : ":";
                const pathKey =
                  platform === "win32"
                    ? (Object.keys(terminalEnv).find(
                        (candidate) => candidate.toLowerCase() === "path",
                      ) ?? "PATH")
                    : "PATH";
                const merged = mergePathEntries(
                  terminalEnv[pathKey],
                  managedDirectories.join(delimiter),
                  platform,
                );
                if (merged !== undefined) {
                  terminalEnv[pathKey] = merged;
                }
              }
            }
            const spawnResult = yield* trySpawn(shellCandidates, terminalEnv, session);
            ptyProcess = spawnResult.process;
            startedShell = spawnResult.shellLabel;
            if (options.managedBinaryToolsDir !== undefined) {
              ptyProcess.onExit(() => {
                runFork(Scope.close(managedInstallScope, Exit.void));
              });
            }

            const processPid = ptyProcess.pid;
            let eventsActivated = false;

            let eventStamp: ReturnType<typeof advanceEventSequence> = {
              updatedAt: session.updatedAt,
              sequence: session.eventSequence,
            };
            yield* modifyManagerState((state) => {
              session.process = ptyProcess;
              session.shell = spawnResult.shell;
              const name = basenameForPlatform(spawnResult.shell, platform);
              session.shellStartup = /^(bash|zsh|fish|nu)(?:\.exe)?$/i.test(name)
                ? newShellStartup()
                : null;
              session.pid = processPid;
              session.status = "running";
              liveHistories.set(session.history, Deferred.makeUnsafe<void>());
              // onExit may replay an exit immediately; accept it before subscribing.
              session.unsubscribeData = spawnResult.process.onData((data) => {
                if (!enqueueProcessEvent(session, processPid, { type: "output", data })) {
                  return;
                }
                if (eventsActivated) runFork(drainProcessEvents(session, processPid));
              });
              session.unsubscribeExit = spawnResult.process.onExit((event) => {
                if (!enqueueProcessEvent(session, processPid, { type: "exit", event })) {
                  return;
                }
                if (eventsActivated) runFork(drainProcessEvents(session, processPid));
              });
              eventStamp = advanceEventSequence(session);
              resetSessionGeneration(session);
              return [undefined, state] as const;
            });

            yield* publishEvent({
              type: eventType,
              threadId: session.threadId,
              terminalId: session.terminalId,
              sequence: eventStamp.sequence,
              snapshot: snapshot(session),
            });
            // Publish startup before draining any events replayed during subscription.
            eventsActivated = true;
            sessionStarted.openUnsafe();
            if (session.processEventDrainRunning) runFork(drainProcessEvents(session, processPid));
          }),
        ),
      ),
    );

    if (startResult._tag === "Success") {
      return;
    }

    {
      const error = startResult.failure;
      const message = error.message;
      if (ptyProcess) {
        yield* startKillEscalation(ptyProcess, session.threadId, session.terminalId);
      } else {
        yield* Scope.close(managedInstallScope, Exit.void);
      }

      yield* modifyManagerState((state) => {
        cleanupProcessHandles(session);
        session.status = "error";
        session.startupError = message;
        session.pid = null;
        session.process = null;
        session.hasRunningSubprocess = false;
        session.childCommandLabel = null;
        session.pendingProcessEvents = [];
        session.pendingProcessEventIndex = 0;
        session.processEventDrainRunning = false;
        advanceEventSequence(session);
        resetSessionGeneration(session);
        return [undefined, state] as const;
      });
      yield* unregisterTerminal({
        threadId: session.threadId,
        terminalId: session.terminalId,
      });

      yield* evictInactiveSessionsIfNeeded();

      yield* publishEvent({
        type: "error",
        threadId: session.threadId,
        terminalId: session.terminalId,
        sequence: session.eventSequence,
        message,
      });
      yield* Effect.logError("failed to start terminal", {
        threadId: session.threadId,
        terminalId: session.terminalId,
        cause: error,
        ...(startedShell ? { shell: startedShell } : {}),
      });
    }
  }, Effect.uninterruptible);

  const closeSession = Effect.fn("terminal.closeSession")(function* (
    threadId: string,
    terminalId: string,
    deleteHistoryOnClose: boolean,
  ) {
    const key = toSessionKey(threadId, terminalId);
    const session = yield* getSession(threadId, terminalId);

    if (Option.isSome(session)) {
      yield* stopProcess(session.value);
      yield* unregisterTerminal({ threadId, terminalId });
      yield* persistHistory(threadId, terminalId, session.value.history);
    }

    yield* flushPersist(threadId, terminalId);

    // Stamped at removal: output drained while the process stopped has taken earlier sequences.
    const closedEventSequence = yield* modifyManagerState((state) => {
      closedSessionKeys.add(key);
      const current = state.sessions.get(key);
      if (current !== undefined) {
        closedHistories.add(current.history);
      }
      if (Option.isSome(session)) {
        closedHistories.add(session.value.history);
      }
      if (current === undefined) {
        return [Option.none<number>(), state] as const;
      }
      const eventStamp = advanceEventSequence(current);
      const sessions = new Map(state.sessions);
      sessions.delete(key);
      enqueueMetadataChange({ type: "removed", threadId, terminalId });
      return [Option.some(eventStamp.sequence), { ...state, sessions }] as const;
    });

    if (Option.isSome(closedEventSequence)) {
      yield* publishEvent({
        type: "closed",
        threadId,
        terminalId,
        sequence: closedEventSequence.value,
      });
    }

    if (deleteHistoryOnClose) {
      // Drain any late write queued before the history was marked closed.
      yield* flushPersist(threadId, terminalId);
      yield* deleteHistory(threadId, terminalId);
    }
  });

  // Two unchanged snapshots cover children forked just after the first snapshot.
  // Process identity prevents a restarted shell from inheriting quiet state.
  let quietSessions = new WeakMap<TerminalSessionState, QuietTerminalSession>();
  let skippedQuietTicks = 0;
  const quietSnapshotEveryTicks = (session: TerminalSessionState & { pid: number }) => {
    const quiet = quietSessions.get(session);
    if (
      quiet === undefined ||
      quiet.idleSnapshots < 2 ||
      quiet.process !== session.process ||
      quiet.mark !== terminalActivityMark(session)
    ) {
      return 1;
    }
    return quiet.processKey === null
      ? QUIET_SUBPROCESS_SNAPSHOT_EVERY_TICKS
      : STEADY_SUBPROCESS_SNAPSHOT_EVERY_TICKS;
  };

  const pollSubprocessActivity = Effect.fn("terminal.pollSubprocessActivity")(function* () {
    const state = yield* readManagerState;
    const runningSessions = [...state.sessions.values()]
      .filter(
        (session): session is TerminalSessionState & { pid: number } =>
          session.status === "running" && Number.isInteger(session.pid),
      )
      .map((session) => ({
        session,
        terminalPid: session.pid,
        process: session.process,
        mark: terminalActivityMark(session),
      }));

    if (runningSessions.length === 0) return undefined;
    const snapshotEveryTicks = Math.min(
      ...runningSessions.map(({ session }) => quietSnapshotEveryTicks(session)),
    );
    if (skippedQuietTicks < snapshotEveryTicks - 1) {
      skippedQuietTicks += 1;
      return { snapshotSucceeded: true, queryElapsedMs: 0 };
    }
    skippedQuietTicks = 0;

    const { inspector, snapshotSucceeded, queryElapsedMs } = yield* acquireSubprocessInspector(
      PROCESS_TABLE_QUERY_TIMEOUT,
    );
    if (Result.isFailure(inspector)) {
      yield* Effect.logWarning("failed to snapshot processes for terminal subprocess polling", {
        reason: inspector.failure,
      });
      quietSessions = new WeakMap();
      return { snapshotSucceeded: false, queryElapsedMs };
    }

    const subprocessInspector = inspector.success;
    const checkSubprocessActivity = Effect.fn("terminal.checkSubprocessActivity")(function* (
      candidate: (typeof runningSessions)[number],
    ) {
      const { session, terminalPid, process } = candidate;
      let mark = candidate.mark;
      const previous = quietSessions.get(session);
      quietSessions.delete(session);
      const inspectResult = yield* subprocessInspector(terminalPid, session.shell).pipe(
        Effect.asSome,
        Effect.catch((reason) =>
          Effect.logWarning("failed to check terminal subprocess activity", {
            threadId: session.threadId,
            terminalId: session.terminalId,
            terminalPid,
            reason,
          }).pipe(Effect.as(Option.none<TerminalSubprocessInspectResult>())),
        ),
      );

      if (
        Option.isNone(inspectResult) ||
        session.status !== "running" ||
        session.pid !== terminalPid ||
        session.process !== process
      ) {
        return;
      }

      const next = inspectResult.value;
      yield* registerTerminalProcesses({
        threadId: session.threadId,
        terminalId: session.terminalId,
        processIds: next.processIds,
      });
      const nextChildLabel = next.hasRunningSubprocess ? next.childCommand : null;
      const event = yield* modifyManagerState((state) => {
        const liveSession: Option.Option<TerminalSessionState> = Option.fromNullishOr(
          state.sessions.get(toSessionKey(session.threadId, session.terminalId)),
        );
        if (
          Option.isNone(liveSession) ||
          liveSession.value !== session ||
          liveSession.value.status !== "running" ||
          liveSession.value.pid !== terminalPid ||
          liveSession.value.process !== process ||
          (liveSession.value.hasRunningSubprocess === next.hasRunningSubprocess &&
            liveSession.value.childCommandLabel === nextChildLabel)
        ) {
          return [Option.none(), state] as const;
        }

        liveSession.value.hasRunningSubprocess = next.hasRunningSubprocess;
        liveSession.value.childCommandLabel = nextChildLabel;
        const eventStamp = advanceEventSequence(liveSession.value);
        // Only this poll's own event may advance the mark without waking it.
        mark += 1;

        return [
          Option.some({
            type: "activity" as const,
            threadId: liveSession.value.threadId,
            terminalId: liveSession.value.terminalId,
            sequence: eventStamp.sequence,
            hasRunningSubprocess: next.hasRunningSubprocess,
            label: terminalWireLabel(liveSession.value),
          }),
          state,
        ] as const;
      });

      if (Option.isSome(event)) {
        yield* publishEvent(event.value);
      }

      const processKey = next.hasRunningSubprocess
        ? `${nextChildLabel}:${next.processIds.toSorted((a, b) => a - b).join(",")}`
        : null;
      if (
        snapshotSucceeded &&
        session.status === "running" &&
        session.pid === terminalPid &&
        session.process === process &&
        terminalActivityMark(session) === mark
      ) {
        quietSessions.set(session, {
          process,
          mark,
          processKey,
          idleSnapshots:
            previous?.process === process &&
            previous.mark === mark &&
            previous.processKey === processKey
              ? 2
              : 1,
        });
      }
    });

    yield* Effect.forEach(runningSessions, checkSubprocessActivity, {
      concurrency: "unbounded",
      discard: true,
    });

    return { snapshotSucceeded, queryElapsedMs };
  });

  let subprocessSnapshotFailureCount = 0;
  yield* Effect.forever(
    Effect.gen(function* () {
      // Close before reading sessions so a shell starting concurrently cannot be missed.
      sessionStarted.closeUnsafe();
      const result = yield* pollSubprocessActivity();
      if (result === undefined) {
        subprocessSnapshotFailureCount = 0;
        return yield* sessionStarted.await;
      }
      subprocessSnapshotFailureCount = result.snapshotSucceeded
        ? 0
        : Math.min(subprocessSnapshotFailureCount + 1, 30);
      return yield* Effect.sleep(
        subprocessSnapshotPollDelayMs(
          subprocessPollIntervalMs,
          subprocessSnapshotFailureCount,
          result.queryElapsedMs,
        ),
      );
    }),
  ).pipe(Effect.forkIn(workerScope));

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      const [sessions, pendingKills] = yield* modifyManagerState(
        (state) =>
          [
            [[...state.sessions.values()], [...state.killFibers.values()]],
            {
              ...state,
              sessions: new Map(),
            },
          ] as const,
      );

      const cleanupSession = Effect.fn("terminal.cleanupSession")(function* (
        session: TerminalSessionState,
      ) {
        cleanupProcessHandles(session);
        if (!session.process) return;
        yield* clearKillFiber(session.process);
        yield* runKillEscalation(session.process, session.threadId, session.terminalId);
      });

      // Closing workerScope next would interrupt escalations of already stopped terminals.
      yield* Effect.all(
        [
          Effect.forEach(sessions, cleanupSession, { concurrency: "unbounded", discard: true }),
          Fiber.awaitAll(pendingKills),
        ],
        { concurrency: "unbounded", discard: true },
      );
    }).pipe(Effect.ignoreCause({ log: true })),
  );

  const openWithWorkspaceLease = Effect.fn("terminal.openLocked")(function* (
    requestedInput: TerminalOpenInput & LaunchEnvironmentUnset,
  ) {
    const terminalId = requestedInput.terminalId;
    yield* assertValidCwd(requestedInput.cwd);

    const sessionKey = toSessionKey(requestedInput.threadId, terminalId);
    const input = withSharedGrid(sessionKey, requestedInput);
    // A reopen can await history writes while its session still appears inactive.
    const existing = yield* Effect.acquireRelease(
      modifyManagerState((state) => {
        const session = state.sessions.get(sessionKey);
        if (session) reservedSessions.add(session);
        return [session, state] as const;
      }),
      (session) =>
        Effect.gen(function* () {
          if (!session) return;
          reservedSessions.delete(session);
          if (canEvictSession(session)) yield* evictInactiveSessionsIfNeeded();
        }),
    );
    if (!existing) {
      yield* flushPersist(input.threadId, terminalId);
      const inherited = yield* readHistory(input.threadId, terminalId);
      const history = new BoundedTerminalHistory(
        historyLineLimit,
        neutralizeInheritedHistory(
          inherited.value(),
          historyLineLimit,
          Math.min(historyByteLimit, DEFAULT_MAX_TERMINAL_BUFFER_BYTES),
        ),
        historyByteLimit,
      );
      const cols = input.cols ?? DEFAULT_OPEN_COLS;
      const rows = input.rows ?? DEFAULT_OPEN_ROWS;
      const session: TerminalSessionState = {
        threadId: input.threadId,
        terminalId,
        cwd: input.cwd,
        worktreePath: input.worktreePath ?? null,
        status: "starting",
        pid: null,
        history,
        sessionGeneration: nextSessionGeneration(),
        outputDeltas: [],
        outputDeltaHead: 0,
        outputDeltaBytes: 0,
        outputDeltaBaseSequence: 0,
        outputDeltaEvictedThroughSequence: 0,
        outputDeltaBasePending: false,
        outputDeltaTrailingHighSurrogate: false,
        pendingHistoryControlSequence: "",
        omittedQueries: [],
        pendingProcessEvents: [],
        pendingProcessEventIndex: 0,
        processEventDrainRunning: false,
        exitCode: null,
        exitSignal: null,
        updatedAt: yield* nowIso,
        eventSequence: 0,
        inputCount: 0,
        cols,
        rows,
        process: null,
        shell: null,
        shellStartup: null,
        unsubscribeData: null,
        unsubscribeExit: null,
        hasRunningSubprocess: false,
        childCommandLabel: null,
        runtimeEnv: normalizedRuntimeEnv(input.env),
        runtimeUnsetEnv: normalizedRuntimeUnsetEnv(input.unsetEnv, platform),
        stopOnSettle: input.stopOnSettle ?? false,
        startupError: null,
      };

      const createdSession = session;
      // Once the session is visible as starting, finish startup even if the opener disconnects.
      yield* modifyManagerState((state) => {
        const sessions = new Map(state.sessions);
        sessions.set(sessionKey, createdSession);
        closedSessionKeys.delete(sessionKey);
        return [undefined, { ...state, sessions }] as const;
      }).pipe(
        Effect.andThen(() =>
          startSession(
            session,
            {
              cwd: input.cwd,
              ...(input.worktreePath !== undefined ? { worktreePath: input.worktreePath } : {}),
              cols,
              rows,
            },
            "started",
          ),
        ),
        Effect.uninterruptible,
      );
      return session;
    }

    const liveSession = existing;
    if (input.stopOnSettle !== undefined) liveSession.stopOnSettle = input.stopOnSettle;
    const nextRuntimeEnv = normalizedRuntimeEnv(input.env);
    const nextRuntimeUnsetEnv = normalizedRuntimeUnsetEnv(input.unsetEnv, platform);
    const currentRuntimeEnv = liveSession.runtimeEnv;
    const targetCols = input.cols ?? liveSession.cols;
    const targetRows = input.rows ?? liveSession.rows;
    const runtimeEnvChanged =
      !Equal.equals(currentRuntimeEnv, nextRuntimeEnv) ||
      liveSession.runtimeUnsetEnv.join("\0") !== nextRuntimeUnsetEnv.join("\0");
    const nextWorktreePath =
      input.worktreePath !== undefined ? (input.worktreePath ?? null) : liveSession.worktreePath;
    const launchContextChanged =
      liveSession.cwd !== input.cwd ||
      runtimeEnvChanged ||
      liveSession.worktreePath !== nextWorktreePath;

    if (launchContextChanged) {
      yield* stopProcess(liveSession);
      liveSession.cwd = input.cwd;
      liveSession.worktreePath = nextWorktreePath;
      liveSession.runtimeEnv = nextRuntimeEnv;
      liveSession.runtimeUnsetEnv = nextRuntimeUnsetEnv;
      liveSession.history.clear();
      liveSession.pendingHistoryControlSequence = "";
      liveSession.pendingProcessEvents = [];
      liveSession.pendingProcessEventIndex = 0;
      liveSession.processEventDrainRunning = false;
      resetSessionGeneration(liveSession);
      yield* persistHistory(liveSession.threadId, liveSession.terminalId, liveSession.history);
    } else if (liveSession.status === "exited" || liveSession.status === "error") {
      liveSession.runtimeEnv = nextRuntimeEnv;
      liveSession.runtimeUnsetEnv = nextRuntimeUnsetEnv;
      liveSession.worktreePath = nextWorktreePath;
      liveSession.history.clear();
      liveSession.pendingHistoryControlSequence = "";
      liveSession.pendingProcessEvents = [];
      liveSession.pendingProcessEventIndex = 0;
      liveSession.processEventDrainRunning = false;
      resetSessionGeneration(liveSession);
      yield* persistHistory(liveSession.threadId, liveSession.terminalId, liveSession.history);
    }

    if (!liveSession.process) {
      yield* startSession(
        liveSession,
        {
          cwd: input.cwd,
          worktreePath: liveSession.worktreePath,
          cols: targetCols,
          rows: targetRows,
        },
        "started",
      );
      return liveSession;
    }

    if (liveSession.cols !== targetCols || liveSession.rows !== targetRows) {
      yield* resizeSession(liveSession, liveSession.process, targetCols, targetRows);
    }

    return liveSession;
  });

  const openLocked = (
    input: TerminalOpenInput & LaunchEnvironmentUnset,
    supportsSnapshotSequenceState?: boolean,
    maxHistoryBytes?: number,
  ) =>
    withTerminalLease(
      path.resolve(input.worktreePath ?? input.cwd),
      openWithWorkspaceLease(input).pipe(
        Effect.scoped,
        Effect.map((session) => snapshot(session, supportsSnapshotSequenceState, maxHistoryBytes)),
      ),
    );

  const open: TerminalManager["Service"]["open"] = (input, options) =>
    withThreadLock(
      input.threadId,
      resolveLaunchInputEnvironment(input).pipe(
        Effect.flatMap(openLocked),
        options?.closeOnInterrupt
          ? Effect.onInterrupt(() =>
              closeSession(input.threadId, input.terminalId, false).pipe(Effect.ignore),
            )
          : (effect) => effect,
      ),
    );

  const getShell = Effect.fn("terminal.getShell")(function* (input: TerminalObserveInput) {
    const session = yield* requireSession(input.threadId, input.terminalId);
    if (session.status !== "running" || session.shell === null) {
      return yield* new TerminalNotRunningError(input);
    }
    return session.shell;
  });

  const openOrAttachForStream = Effect.fnUntraced(function* (requestedInput: TerminalAttachInput) {
    const terminalId = requestedInput.terminalId;
    const input = withSharedGrid(toSessionKey(requestedInput.threadId, terminalId), requestedInput);
    const existing = yield* getSession(input.threadId, terminalId);

    if (Option.isNone(existing)) {
      if (input.resume && closedSessionKeys.has(toSessionKey(input.threadId, terminalId))) {
        return null;
      }
      if (!input.cwd) {
        return yield* new TerminalSessionLookupError({
          threadId: input.threadId,
          terminalId,
        });
      }

      const resolvedInput = yield* resolveLaunchInputEnvironment({
        ...input,
        terminalId,
        cwd: input.cwd,
      });
      return yield* Effect.uninterruptible(
        openLocked(resolvedInput, input.supportsSnapshotSequenceState, input.maxHistoryBytes),
      );
    }

    const session = existing.value;
    const targetCols = input.cols ?? session.cols;
    const targetRows = input.rows ?? session.rows;

    if (!input.resume && !session.process && input.cwd && input.restartIfNotRunning === true) {
      const resolvedInput = yield* resolveLaunchInputEnvironment({
        ...input,
        terminalId,
        cwd: input.cwd,
      });
      return yield* Effect.uninterruptible(
        openLocked(resolvedInput, input.supportsSnapshotSequenceState, input.maxHistoryBytes),
      );
    }

    if (
      session.process &&
      session.status === "running" &&
      (session.cols !== targetCols || session.rows !== targetRows)
    ) {
      yield* resizeSession(session, session.process, targetCols, targetRows);
    }

    // Resuming replays the original attach input, which can predate a newer setting.
    if (!input.resume && input.stopOnSettle !== undefined) {
      session.stopOnSettle = input.stopOnSettle;
    }
    return snapshotForAttach(session, input);
  });

  const listMetadata = readManagerState.pipe(
    Effect.map((state) =>
      [...state.sessions.values()]
        .map(summary)
        .sort(
          (left, right) =>
            right.updatedAt.localeCompare(left.updatedAt) ||
            left.threadId.localeCompare(right.threadId) ||
            left.terminalId.localeCompare(right.terminalId),
        ),
    ),
  );

  const subscribe: TerminalManager["Service"]["subscribe"] = (listener, registerCleanup) =>
    Effect.sync(() => {
      terminalEventListeners.add(listener);
      const stop = () => {
        terminalEventListeners.delete(listener);
      };
      // Transfer ownership before an interrupt can discard the returned handle.
      registerCleanup?.(stop);
      return stop;
    });

  const subscribeSession = (
    threadId: string,
    terminalId: string,
    listener: (event: TerminalEvent) => Effect.Effect<void>,
    registerCleanup?: (stop: () => void) => void,
  ) =>
    Effect.sync(() => {
      const key = toSessionKey(threadId, terminalId);
      let listeners = sessionEventListeners.get(key);
      if (listeners === undefined) {
        listeners = new Set();
        sessionEventListeners.set(key, listeners);
      }
      listeners.add(listener);
      const stop = () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          sessionEventListeners.delete(key);
        }
      };
      // Transfer ownership before an interrupt can discard the returned handle.
      registerCleanup?.(stop);
      return stop;
    });

  // Subscribe after taking the lock so contention cannot accumulate an unbounded replay.
  // Snapshot listeners run under that lock and must not block.
  const streamSession = (
    input: TerminalObserveInput,
    initial: Effect.Effect<TerminalSessionSnapshot | null, TerminalError>,
    rawListener: (event: TerminalAttachStreamEvent) => Effect.Effect<void>,
    registerCleanup?: (stop: () => void) => void,
    delivered?: DeliveredOutput,
  ) => {
    const { maxHistoryBytes, supportsSnapshotSequenceState } = input;
    const listener =
      maxHistoryBytes === undefined
        ? rawListener
        : (event: TerminalAttachStreamEvent) => {
            if (!("snapshot" in event) || event.snapshot.incremental === true) {
              return rawListener(event);
            }
            const retained = retainTerminalSnapshotHistory(event.snapshot.history, maxHistoryBytes);
            return rawListener({
              ...event,
              snapshot: {
                ...event.snapshot,
                ...(supportsSnapshotSequenceState ? retained : { history: retained.history }),
              },
            });
          };
    let unsubscribe: (() => void) | null = null;
    const stop = () => {
      unsubscribe?.();
      unsubscribe = null;
    };

    return Effect.gen(function* () {
      const bufferedEvents: TerminalEvent[] = [];
      let deliverLive = false;
      let snapshotFloor: number | null = null;

      yield* subscribeSession(
        input.threadId,
        input.terminalId,
        (event) => {
          if (event.threadId !== input.threadId || event.terminalId !== input.terminalId) {
            return Effect.void;
          }
          if (!deliverLive) {
            bufferedEvents.push(event);
            return Effect.void;
          }

          // Fanout can finish after a snapshot that already includes the event.
          // Keep only its sequence, not its history, until the session changes.
          if (snapshotFloor !== null) {
            if (
              event.type === "started" ||
              event.type === "restarted" ||
              event.type === "error" ||
              event.type === "closed"
            ) {
              snapshotFloor = null;
            } else if (typeof event.sequence === "number" && event.sequence <= snapshotFloor) {
              return Effect.void;
            }
          }

          const attachEvent = terminalEventToAttachEvent(event);
          return listener(attachEvent);
        },
        (cleanup) => {
          unsubscribe = cleanup;
          registerCleanup?.(stop);
        },
      );

      const initialSnapshot = yield* initial;

      yield* rawListener(
        initialSnapshot === null
          ? { type: "closed", threadId: input.threadId, terminalId: input.terminalId }
          : { type: "snapshot", snapshot: initialSnapshot },
      );
      // History strips queries, so resend those this viewer never received; the reply owner
      // check drops answers to ones another viewer already gave.
      const session =
        initialSnapshot === null
          ? Option.none()
          : yield* getSession(input.threadId, input.terminalId);
      const missed =
        Option.isSome(session) && initialSnapshot !== null
          ? omittedQueriesFor(session.value, delivered, initialSnapshot)
          : "";
      if (missed.length > 0) {
        yield* listener({
          type: "output",
          threadId: input.threadId,
          terminalId: input.terminalId,
          data: missed,
        });
      }

      for (const event of bufferedEvents) {
        if (initialSnapshot !== null && isDuplicateAttachSnapshotEvent(event, initialSnapshot)) {
          continue;
        }

        const attachEvent = terminalEventToAttachEvent(event);
        yield* listener(attachEvent);
      }
      // The live listener keeps this closure, so release replayed output.
      bufferedEvents.length = 0;

      snapshotFloor = initialSnapshot?.sequence ?? null;
      deliverLive = true;
      return stop;
    }).pipe(
      (effect) => withThreadLock(input.threadId, effect),
      Effect.onError(() => Effect.sync(stop)),
    );
  };

  /** Retains `viewer` and returns its release, which runs at most once. */
  const retainViewerOnce = (
    input: TerminalObserveInput,
    viewer: string,
    grid: TerminalGrid | null,
  ) => {
    const sessionKey = toSessionKey(input.threadId, input.terminalId);
    retainViewer(sessionKey, viewer, grid);
    let retained = true;
    return () => {
      if (!retained) return;
      retained = false;
      if (releaseViewer(sessionKey, viewer)) {
        runFork(withThreadLock(input.threadId, applySharedGrid(input.threadId, input.terminalId)));
      }
    };
  };

  const attachStream: TerminalManager["Service"]["attachStream"] = (
    input,
    listener,
    registerCleanup,
    viewerId,
  ) => {
    const viewer = viewerId ?? `stream:${++anonymousViewerCount}`;
    let detach = () => {};
    const initial = Effect.suspend(() => {
      detach = retainViewerOnce(
        input,
        viewer,
        input.cols !== undefined && input.rows !== undefined
          ? { cols: input.cols, rows: input.rows }
          : null,
      );
      return openOrAttachForStream(input);
    });
    return streamSession(
      input,
      initial,
      listener,
      registerCleanup &&
        ((stop) =>
          registerCleanup(() => {
            stop();
            detach();
          })),
    ).pipe(
      Effect.map((stop) => () => {
        stop();
        detach();
      }),
      Effect.onError(() => Effect.sync(detach)),
    );
  };

  const observeStream: TerminalManager["Service"]["observeStream"] = (
    input,
    listener,
    registerCleanup,
  ) =>
    streamSession(
      input,
      requireSession(input.threadId, input.terminalId).pipe(
        Effect.map((session) => snapshotForAttach(session, input)),
      ),
      listener,
      registerCleanup,
    );

  const resyncSession = (
    input: TerminalObserveInput,
    listener: (event: TerminalAttachStreamEvent) => Effect.Effect<void>,
    registerCleanup?: (stop: () => void) => void,
    delivered?: DeliveredOutput,
  ) =>
    streamSession(
      input,
      getSession(input.threadId, input.terminalId).pipe(
        Effect.map((session) =>
          Option.isSome(session)
            ? snapshot(session.value, input.supportsSnapshotSequenceState, input.maxHistoryBytes)
            : null,
        ),
      ),
      listener,
      registerCleanup,
      delivered,
    );

  const resyncStream: TerminalManager["Service"]["resyncStream"] = (
    input,
    listener,
    registerCleanup,
  ) => resyncSession(input, listener, registerCleanup);

  const attachOutputStream: TerminalManager["Service"]["attachOutputStream"] = (
    input,
    viewerId,
  ) => {
    const sessionKey = toSessionKey(input.threadId, input.terminalId);
    let behind = false;
    let ended = false;
    const setBehind = (value: boolean) => {
      if (ended || behind === value) return;
      behind = value;
      const viewer = terminalViewers.get(sessionKey)?.get(viewerId);
      if (!viewer) return;
      viewer.behindStreams += value ? 1 : -1;
    };
    // The output queue stops a subscription when it overflows or the stream ends; the viewer is
    // live again once it pulls far enough to start the resync. Ending only marks it behind until
    // the release below, and ownership moves only when another viewer answers meanwhile.
    const stopsBehind = (registerCleanup: (stop: () => void) => void) => (stop: () => void) =>
      registerCleanup(() => {
        stop();
        setBehind(true);
      });
    // Advanced only by events this stream hands to the socket, so output the queue dropped on
    // overflow stays undelivered and its queries are resent after the resync snapshot.
    // Not seeded from a reattach cursor: queries a client missed while away are stale by the
    // time it returns, and a reply would be typed into whatever then reads the PTY.
    let delivered: DeliveredOutput | undefined;
    // The queries a snapshot resends follow it in the queue, so it counts once the next event
    // leaves; an overflow before then drops them and the next resync sends them again.
    let snapshotted: DeliveredOutput | undefined;
    const trackDelivered = (event: TerminalAttachStreamEvent) => {
      if (snapshotted) {
        delivered = snapshotted;
        snapshotted = undefined;
      }
      if ("snapshot" in event) {
        const { sequence, sessionGeneration } = event.snapshot;
        const next =
          sequence !== undefined && sessionGeneration !== undefined
            ? { sequence, generation: sessionGeneration }
            : undefined;
        const resends =
          next !== undefined &&
          delivered !== undefined &&
          (delivered.generation === null || delivered.generation === next.generation);
        if (resends) snapshotted = next;
        else delivered = next;
      } else if (event.type === "cleared" && event.sequence !== undefined) {
        delivered = { sequence: event.sequence, generation: null };
      } else if (event.type === "cleared" || event.type === "closed") {
        delivered = undefined;
      } else if (delivered && "sequence" in event && event.sequence !== undefined) {
        delivered = { ...delivered, sequence: Math.max(delivered.sequence, event.sequence) };
      }
      const viewer = terminalViewers.get(sessionKey)?.get(viewerId);
      if (viewer) viewer.delivered = delivered;
    };
    return Stream.unwrap(
      Effect.acquireRelease(
        Effect.sync(() => retainViewerOnce(input, viewerId, null)),
        (release) =>
          Effect.sync(() => {
            setBehind(false);
            ended = true;
            release();
          }),
      ).pipe(
        Effect.as(
          terminalOutputStream<TerminalAttachStreamEvent, TerminalError>(
            (listener, registerCleanup) =>
              attachStream(input, listener, stopsBehind(registerCleanup), viewerId),
            (listener, registerCleanup) =>
              Effect.suspend(() => {
                setBehind(false);
                return resyncSession(input, listener, stopsBehind(registerCleanup), delivered);
              }),
            { snapshotParts: input.supportsSnapshotParts },
          ).pipe(
            Stream.map((event) => {
              trackDelivered(event);
              return event;
            }),
          ),
        ),
      ),
    );
  };

  const subscribeMetadata: TerminalManager["Service"]["subscribeMetadata"] = (listener) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const queue = yield* Queue.dropping<TerminalMetadataChange>(
          MAX_PENDING_TERMINAL_METADATA_CHANGES,
        );
        let needsSnapshot = false;
        const offer = (change: TerminalMetadataChange) => {
          if (!Queue.offerUnsafe(queue, change)) needsSnapshot = true;
        };
        const stop = () => {
          metadataListeners.delete(offer);
          Queue.shutdownUnsafe(queue);
        };
        metadataListeners.add(offer);

        // Buffer changes during snapshot delivery and drain them before later arrivals.
        const snapshot = listMetadata.pipe(
          Effect.flatMap((terminals) => listener({ type: "snapshot", terminals, managerId })),
        );

        yield* restore(snapshot).pipe(Effect.onError(() => Effect.sync(stop)));
        const recover = Queue.clear(queue).pipe(
          Effect.andThen(
            Effect.suspend(() => {
              // Drops before this point are covered by the snapshot. Later drops require another.
              needsSnapshot = false;
              return snapshot;
            }),
          ),
          Effect.onError(() =>
            Effect.sync(() => {
              needsSnapshot = true;
            }),
          ),
        );
        const deliverChange = ({ type, threadId, terminalId }: TerminalMetadataChange) =>
          getSession(threadId, terminalId).pipe(
            Effect.flatMap((session) => {
              if (type === "removed") {
                return Option.isNone(session)
                  ? listener({ type: "remove", threadId, terminalId })
                  : Effect.void;
              }
              return Option.isSome(session)
                ? listener({ type: "upsert", terminal: summary(session.value) })
                : Effect.void;
            }),
          );
        const delivery = Queue.take(queue).pipe(
          Effect.flatMap((change) =>
            (needsSnapshot ? recover : deliverChange(change)).pipe(
              Effect.ignoreCause({ log: true }),
            ),
          ),
        );

        const worker = yield* Effect.forever(delivery).pipe(
          Effect.ensuring(Effect.sync(stop)),
          Effect.interruptible,
          Effect.forkIn(workerScope),
        );
        return () => {
          worker.interruptUnsafe();
          stop();
        };
      }),
    );

  const writeInput = Effect.fnUntraced(function* (
    input: TerminalWriteInput,
    viewerId: string | undefined,
    hold: { release?: (written: boolean) => void },
    canWrite: Effect.Effect<boolean> | undefined,
  ) {
    const terminalId = input.terminalId;
    const phase = input.bracketedPaste ?? input.plainWrite;
    const bracketed = input.bracketedPaste !== undefined;
    const found = yield* getSession(input.threadId, terminalId);
    if (Option.isNone(found)) {
      if (input.expectedPid !== undefined) return yield* new TerminalProcessChangedError();
      return yield* new TerminalSessionLookupError({ threadId: input.threadId, terminalId });
    }
    const session = found.value;
    const process = session.process;
    if (
      input.expectedPid !== undefined &&
      (process?.pid !== input.expectedPid || session.status !== "running")
    ) {
      return yield* new TerminalProcessChangedError();
    }
    if (!process || session.status !== "running") {
      if (session.status === "exited") return;
      return yield* new TerminalNotRunningError({
        threadId: input.threadId,
        terminalId,
      });
    }
    const sessionKey = toSessionKey(input.threadId, terminalId);
    if (input.reply && !acceptsQueryReply(sessionKey, viewerId)) return;
    // Every viewer's emulator answers the queries it was handed, and native mobile replies are
    // unmarked writes, so any write retires them; a viewer that missed them must not answer again.
    const delivered =
      viewerId === undefined
        ? undefined
        : terminalViewers.get(sessionKey)?.get(viewerId)?.delivered;
    if (
      delivered !== undefined &&
      session.omittedQueries.length > 0 &&
      (delivered.generation === null || delivered.generation === session.sessionGeneration)
    ) {
      session.omittedQueries = session.omittedQueries.filter(
        (query) => query.sequence > delivered.sequence,
      );
    }
    const writeError = (cause: unknown) =>
      new TerminalWriteError({
        threadId: input.threadId,
        terminalId,
        terminalPid: process.pid,
        cause,
      });
    const writeData = (data: string, binary?: boolean) =>
      Effect.try({
        try: () => {
          session.inputCount += 1;
          process.write(PtyAdapter.ptyInput(data, binary));
          // Without a viewer there is no delivery to compare, and a refused write must retire nothing.
          if (viewerId === undefined) session.omittedQueries = [];
        },
        catch: writeError,
      });
    if (
      phase &&
      (viewerId === undefined || input.binary || input.reply || (bracketed && input.plainWrite))
    ) {
      return yield* writeError("Invalid split terminal write");
    }
    if (phase === "continue" || phase === "end" || phase === "abort") {
      const paste = activePastes.get(process);
      if (!paste || paste.owner !== viewerId || paste.bracketed !== bracketed) {
        if (phase === "abort") return;
        return yield* writeError("Split terminal write is no longer active");
      }
      if (
        bracketed &&
        phase === "end" &&
        !(paste.trailingData + input.data).endsWith(TERMINAL_BRACKETED_PASTE_END)
      ) {
        return yield* writeError("Missing end of bracketed paste");
      }
      paste.lastWrite = clock.currentTimeMillisUnsafe();
      if (phase === "continue") {
        yield* writeData(input.data);
        paste.trailingData = (paste.trailingData + input.data).slice(-pasteEndOverlap);
        return;
      }
      if (phase !== "abort" || bracketed) {
        yield* writeData(phase === "abort" ? TERMINAL_BRACKETED_PASTE_END : input.data);
      }
      return releasePaste(process);
    }

    // A startup program such as fastfetch can enter raw mode and flush unread input.
    const startup = session.shellStartup;
    if (startup && input.afterShellStartup) {
      // Share one quiet period so a later script cannot overtake the first.
      const ready = Deferred.await(startup.ready);
      const watch =
        startup.waiting++ === 0
          ? waitForShellQuiet(
              () => terminalActivityMark(session),
              startupShellBusy(process, session.shell),
            ).pipe(
              Effect.raceFirst(ready),
              Effect.map((result) => {
                if (result === "quiet" && session.shellStartup === startup) {
                  finishShellStartup(session, "ready");
                }
              }),
              Effect.forkIn(workerScope, { startImmediately: true }),
            )
          : Effect.void;
      const result = yield* watch.pipe(
        Effect.andThen(ready),
        Effect.timeoutOrElse({
          duration: rawInputWait,
          orElse: () => Effect.fail(writeError("Shell startup timed out")),
        }),
        Effect.ensuring(
          Effect.sync(() => {
            if (--startup.waiting === 0 && session.shellStartup === startup) {
              finishShellStartup(session, "cancelled");
            }
          }),
        ),
      );
      if (result === "cancelled") {
        return yield* writeError("Input cancelled before the shell was ready");
      }
      if (result === "closed" || session.process !== process || session.status !== "running") {
        return yield* new TerminalNotRunningError({ threadId: input.threadId, terminalId });
      }
    } else if (startup?.waiting && !input.reply && isTerminalInterrupt(input.data)) {
      finishShellStartup(session, "cancelled");
    }

    // A command can reach a new shell before its line editor reads raw. Only a line the kernel
    // would cut waits for that, so a startup prompt can still be answered.
    let heldLine:
      | {
          readonly written: Deferred.Deferred<boolean>;
          readonly cancel: Deferred.Deferred<void>;
          cancelled?: boolean;
        }
      | undefined;
    if (!input.reply && canonicalLineBytes !== undefined) {
      // Input after a held line that has no Enter yet continues that line, so it keeps its place.
      let held = heldLines.get(process);
      // Ctrl+C or Ctrl+D cancels the held line and reaches the shell at once.
      if (held && isTerminalInterrupt(input.data)) {
        if (heldLines.get(process) === held) heldLines.delete(process);
        held.cancelled = true;
        Deferred.doneUnsafe(held.written, Effect.succeed(false));
        Deferred.doneUnsafe(held.cancel, Effect.void);
        held = undefined;
      }
      while (held) {
        const written = yield* Deferred.await(held.written);
        if (session.process !== process || session.status !== "running") {
          return yield* new TerminalNotRunningError({ threadId: input.threadId, terminalId });
        }
        if (!written) return;
        held = heldLines.get(process);
      }
      const overlong = exceedsCanonicalLine(input.data);
      const raw =
        firstInputs.get(process) ??
        (overlong || !watchedInputs.has(process) ? yield* watchRawInput(session, process) : true);
      if (overlong && raw !== true) {
        // A split write's first chunk stays cancellable even when it happens to end a line.
        const line =
          /[\r\n]$/.test(input.data) && phase !== "start"
            ? undefined
            : { written: Deferred.makeUnsafe<boolean>(), cancel: Deferred.makeUnsafe<void>() };
        heldLine = line;
        if (line) {
          heldLines.set(process, line);
          hold.release = (written) => {
            if (heldLines.get(process) === line) heldLines.delete(process);
            Deferred.doneUnsafe(line.written, Effect.succeed(written));
          };
        }
        const ready = yield* line
          ? Effect.raceFirst(
              Deferred.await(raw),
              Deferred.await(line.cancel).pipe(Effect.as("cancelled" as const)),
            )
          : Deferred.await(raw);
        if (ready === "cancelled") {
          return yield* writeError("Input cancelled before the shell was ready");
        }
        if (session.process !== process || session.status !== "running") {
          return yield* new TerminalNotRunningError({ threadId: input.threadId, terminalId });
        }
        if (!ready) {
          return yield* writeError("The shell reads whole lines and would cut this input");
        }
      }
    }

    // A write that waits for a paste belongs to the same PTY even if its session restarts.
    while (true) {
      const active = activePastes.get(process);
      if (active) {
        if (phase === "start" && active.owner === viewerId) {
          return yield* writeError("Split terminal write already active");
        }
        yield* Deferred.await(active.finished);
        if (session.process !== process || session.status !== "running") {
          return yield* new TerminalNotRunningError({ threadId: input.threadId, terminalId });
        }
        continue;
      }
      if (canWrite === undefined) break;
      if (!(yield* canWrite)) return false;
      if (session.process !== process || session.status !== "running") {
        return yield* new TerminalProcessChangedError();
      }
      if (!activePastes.has(process)) break;
    }
    if (heldLine?.cancelled) {
      return yield* writeError("Input cancelled before the shell was ready");
    }
    if (phase !== "start" || viewerId === undefined) {
      yield* writeData(input.data, input.binary);
      return true;
    }
    if (bracketed && !input.data.startsWith(TERMINAL_BRACKETED_PASTE_START)) {
      return yield* writeError("Missing start of bracketed paste");
    }

    const paste = {
      owner: viewerId,
      bracketed,
      finished: Deferred.makeUnsafe<void>(),
      lastWrite: clock.currentTimeMillisUnsafe(),
      trailingData: input.data.slice(-pasteEndOverlap),
    };
    // A disconnected sender cannot close its bracket. Close it on the original PTY
    // before releasing queued input, even when the rest of the paste never arrives.
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        yield* writeData(input.data);
        activePastes.set(process, paste);
        yield* Effect.gen(function* () {
          while (activePastes.get(process) === paste && session.process === process) {
            const remaining = paste.lastWrite + pasteIdleMillis - clock.currentTimeMillisUnsafe();
            if (remaining <= 0) {
              if (bracketed) {
                yield* writeData(TERMINAL_BRACKETED_PASTE_END).pipe(
                  Effect.ignoreCause({ log: true }),
                );
              }
              break;
            }
            const finished = yield* Deferred.await(paste.finished).pipe(
              Effect.timeoutOption(Duration.millis(remaining)),
            );
            if (Option.isSome(finished)) return;
          }
          if (activePastes.get(process) === paste) releasePaste(process);
        }).pipe(Effect.interruptible, Effect.forkIn(workerScope));
      }),
    );
  });

  const performWrite = Effect.fn("terminal.write")(function* (
    input: TerminalWriteInput,
    viewerId?: string,
    canWrite?: Effect.Effect<boolean>,
  ) {
    const hold: { release?: (written: boolean) => void } = {};
    // A held line lets later input through only once it is written or has failed.
    return yield* writeInput(input, viewerId, hold, canWrite).pipe(
      Effect.onExit((exit) =>
        Effect.sync(() => hold.release?.(Exit.isSuccess(exit) && exit.value !== false)),
      ),
    );
  });
  const write: TerminalManager["Service"]["write"] = (input, viewerId) =>
    performWrite(input, viewerId).pipe(Effect.asVoid);
  const writeAuthorized: TerminalManager["Service"]["writeAuthorized"] = (input, canWrite) =>
    performWrite(input, undefined, canWrite).pipe(Effect.map((result) => result === true));

  const resizeLocked = Effect.fn("terminal.resize")(function* (
    input: TerminalResizeInput,
    viewerId: string | undefined,
  ) {
    const sessionKey = toSessionKey(input.threadId, input.terminalId);
    const viewer =
      viewerId === undefined ? undefined : terminalViewers.get(sessionKey)?.get(viewerId);
    if (viewer) {
      viewer.grid = { cols: input.cols, rows: input.rows };
      return yield* applySharedGrid(input.threadId, input.terminalId);
    }
    // A caller that is not attached cannot override the viewers that are.
    if (sharedViewerGrid(sessionKey)) return;
    const session = yield* getSession(input.threadId, input.terminalId);
    if (Option.isNone(session)) {
      return;
    }
    const process = session.value.process;
    if (
      !process ||
      session.value.status !== "running" ||
      (session.value.cols === input.cols && session.value.rows === input.rows)
    ) {
      return;
    }
    yield* resizeSession(session.value, process, input.cols, input.rows);
  });

  const resize: TerminalManager["Service"]["resize"] = (input, viewerId) =>
    withThreadLock(input.threadId, resizeLocked(input, viewerId));

  const clear: TerminalManager["Service"]["clear"] = (input) =>
    withThreadLock(
      input.threadId,
      Effect.gen(function* () {
        const terminalId = input.terminalId;
        const session = yield* requireSession(input.threadId, terminalId);
        let queuedExit: PendingProcessEvent | undefined;
        // Discard pre-clear output while keeping the parser in sync with the PTY.
        for (const event of session.pendingProcessEvents.slice(session.pendingProcessEventIndex)) {
          if (event?.type === "exit") {
            queuedExit = event;
            session.pendingHistoryControlSequence = "";
            break;
          }
          if (event?.type === "output") {
            session.pendingHistoryControlSequence = sanitizeTerminalHistoryChunk(
              session.pendingHistoryControlSequence,
              event.data,
            ).pendingControlSequence;
          }
        }
        // Controls embedded in an unfinished CSI have already run before the clear.
        const pendingHistoryControlSequence = String(session.pendingHistoryControlSequence);
        if (pendingHistoryControlSequence.startsWith("\u001b[")) {
          session.pendingHistoryControlSequence = pendingHistoryControlSequence.replace(
            /[\x00-\x0f]/g,
            "",
          );
        }
        session.history.clear();
        session.pendingProcessEvents = queuedExit ? [queuedExit] : [];
        session.pendingProcessEventIndex = 0;
        const eventStamp = advanceEventSequence(session);
        resetSessionGeneration(session);
        const pendingControlSequence = unfinishedSequenceReplay(
          String(session.pendingHistoryControlSequence),
        );
        // A drain waits for the key to go idle, which never happens while the shell keeps
        // printing; every reader of the file flushes it first.
        yield* persistWorker.enqueue(toSessionKey(input.threadId, terminalId), {
          history: session.history,
          immediate: true,
        });
        yield* publishEvent({
          type: "cleared",
          threadId: input.threadId,
          terminalId,
          sequence: eventStamp.sequence,
          ...(pendingControlSequence === "" ? {} : { pendingControlSequence }),
        });
      }),
    );

  const close: TerminalManager["Service"]["close"] = (input) =>
    withThreadLock(
      input.threadId,
      Effect.gen(function* () {
        if (input.terminalId) {
          if (input.expectedPid !== undefined) {
            const session = yield* getSession(input.threadId, input.terminalId);
            if (Option.isNone(session) || session.value.pid !== input.expectedPid) {
              return;
            }
          }
          yield* closeSession(input.threadId, input.terminalId, input.deleteHistory === true);
          return;
        }

        const threadSessions = yield* sessionsForThread(input.threadId);
        yield* Effect.forEach(
          threadSessions,
          (session) => closeSession(input.threadId, session.terminalId, false),
          { discard: true },
        );

        if (input.deleteHistory) {
          // Wait for pending saves of evicted/closed terminals before erasing the thread's logs.
          const keyPrefix = `${input.threadId}\u0000`;
          const pendingKeys: Array<string> = [];
          for (const key of closedSessionKeys) {
            if (key.startsWith(keyPrefix)) {
              pendingKeys.push(key);
            }
          }
          yield* Effect.forEach(
            pendingKeys,
            (key) => persistWorker.flushKey(key).pipe(Effect.andThen(persistWorker.drainKey(key))),
            { discard: true },
          );
          yield* deleteAllHistoryForThread(input.threadId);
        }
      }),
    );

  const closeIdle: TerminalManager["Service"]["closeIdle"] = (input) =>
    withThreadLock(
      input.threadId,
      Effect.gen(function* () {
        const running = (yield* sessionsForThread(input.threadId)).filter(
          (session): session is TerminalSessionState & { pid: number } =>
            session.status === "running" &&
            Number.isInteger(session.pid) &&
            (input.terminalId === undefined || session.terminalId === input.terminalId) &&
            (input.expectedPid === undefined || session.pid === input.expectedPid),
        );
        if (running.length === 0) return;
        const marks = new Map(
          running.map((session) => [session.terminalId, terminalActivityMark(session)]),
        );
        // Inspect now so commands started after the last poll still protect their terminals.
        const { inspector: inspectorResult } = yield* acquireSubprocessInspector(
          platform === "win32" ? CLOSE_IDLE_QUERY_TIMEOUT.win32 : CLOSE_IDLE_QUERY_TIMEOUT.posix,
        );
        const inspector = yield* Effect.fromResult(inspectorResult);
        yield* Effect.forEach(
          running,
          (session) =>
            inspector(session.pid, session.shell).pipe(
              Effect.flatMap((result) =>
                result.hasRunningSubprocess ||
                session.shellStartup?.waiting ||
                terminalActivityMark(session) !== marks.get(session.terminalId)
                  ? Effect.void
                  : closeSession(input.threadId, session.terminalId, false),
              ),
            ),
          { discard: true },
        );
      }),
    ).pipe(
      Effect.catch((error) =>
        Effect.logWarning("failed to close idle terminals", {
          threadId: input.threadId,
          error: error.message,
        }),
      ),
    );

  const closeOnSettle = Effect.fn("terminal.closeOnSettle")(function* (input: {
    readonly threadId: string;
  }) {
    yield* withThreadLock(
      input.threadId,
      Effect.gen(function* () {
        const sessions = yield* sessionsForThread(input.threadId);
        yield* Effect.forEach(
          sessions.filter((session) => session.stopOnSettle),
          (session) => closeSession(input.threadId, session.terminalId, false),
          { discard: true },
        );
      }),
    );
    yield* closeIdle(input);
  });

  const hasActiveSubprocess = Effect.fn("terminal.hasActiveSubprocess")(function* (input: {
    readonly threadId: string;
  }) {
    // Settling closes stopOnSettle sessions, so their work must not hold settlement back.
    const running = (yield* sessionsForThread(input.threadId)).filter(
      (session): session is TerminalSessionState & { pid: number } =>
        session.status === "running" && Number.isInteger(session.pid) && !session.stopOnSettle,
    );
    if (running.length === 0) return false;
    const { inspector } = yield* acquireSubprocessInspector(
      platform === "win32" ? CLOSE_IDLE_QUERY_TIMEOUT.win32 : CLOSE_IDLE_QUERY_TIMEOUT.posix,
    );
    // A failed process query falls back to the last poll's answer.
    const isActive = (session: (typeof running)[number]) =>
      Result.isFailure(inspector)
        ? Effect.succeed(session.hasRunningSubprocess)
        : inspector.success(session.pid, session.shell).pipe(
            Effect.map((result) => result.hasRunningSubprocess),
            Effect.orElseSucceed(() => session.hasRunningSubprocess),
          );
    return Option.isSome(yield* Effect.findFirst(running, isActive));
  });

  return TerminalManager.of({
    open,
    getShell,
    attachStream,
    attachOutputStream,
    observeStream,
    resyncStream,
    write,
    writeAuthorized,
    resize,
    clear,
    close,
    closeIdle,
    closeOnSettle,
    hasActiveSubprocess,
    subscribe,
    listMetadata,
    subscribeMetadata,
  });
});

export const layer = (deriveConfigMap: typeof deriveProviderInstanceConfigMap) =>
  Layer.effect(TerminalManager, make(deriveConfigMap)).pipe(Layer.provide(ProcessRunner.layer));
