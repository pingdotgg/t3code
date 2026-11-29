import { TerminalProcessChangedError } from "@t3tools/contracts";
import { TERMINAL_BRACKETED_PASTE_START } from "@t3tools/contracts";
import type { TerminalWriteInput } from "@t3tools/contracts";
import {
  DEFAULT_HISTORY_BYTE_LIMIT,
  TerminalCwdRecovery,
  TerminalManager,
  type ShellCandidate,
  type TerminalHistoryPersistenceCursor,
  BoundedTerminalHistory,
  OVERSIZED_SEQUENCE,
  STRING_TERMINATOR,
  sanitizeTerminalHistoryChunk,
  resolveProviderInstanceTerminalEnvironment,
} from "./Manager.ts";
import * as TerminalEvents from "./TerminalEvents.ts";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's Crypto digest is effectful; a sync hash keeps historyPath a plain function.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- an aborted executable probe must not wait for the child to exit a stalled mount.
import * as NodeChildProcess from "node:child_process";

import {
  DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
  DEFAULT_TERMINAL_ID,
  ProviderInstanceId,
  type ResourceMonitorProcessTableEntry,
  TERMINAL_BRACKETED_PASTE_END,
  TERMINAL_SEQUENCE_GROUND,
  type TerminalAttachInput,
  type TerminalAttachStreamEvent,
  TerminalCwdError,
  TerminalCwdNotDirectoryError,
  TerminalCwdNotFoundError,
  TerminalCwdStatError,
  TerminalError,
  type TerminalEvent,
  TerminalHistoryError,
  TerminalNotRunningError,
  type TerminalObserveInput,
  type TerminalOpenInput,
  TerminalProviderEnvironmentError,
  TerminalProviderInstanceNotFoundError,
  TerminalResizeError,
  type TerminalResizeInput,
  TerminalSessionLookupError,
  type TerminalSessionSnapshot,
  type TerminalSessionStatus,
  type TerminalSummary,
  TerminalWriteError,
  retainTerminalSnapshotHistory,
  terminalSequenceEnd,
  terminalSequenceStateAfter,
} from "@t3tools/contracts";
import { AgentScope } from "@t3tools/shared/AgentScope";
import { stripAppImageRuntimeEnv } from "@t3tools/shared/appImageRuntimeEnv";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { makeKeyedCoalescingWorker } from "@t3tools/shared/KeyedCoalescingWorker";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { SpawnExecutableResolution, mergePathEntries } from "@t3tools/shared/shell";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";

import { acpRegistryManagedBinaryDirectories } from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import { getTerminalLabel } from "@t3tools/shared/terminalLabels";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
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
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";

import { expandHomeVariable } from "@t3tools/provider-core/server/pathExpansion";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import { increment, terminalSessionsTotal } from "../observability/Metrics.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ProcessRunner from "../processRunner.ts";
import type { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import * as NativeTelemetryClient from "../resourceTelemetry/NativeTelemetryClient.ts";
import * as ServerSettings from "../serverSettings.ts";

import { terminalOutputStream } from "./OutputProtocol.ts";

export {
  TerminalCwdError,
  TerminalCwdNotDirectoryError,
  TerminalCwdNotFoundError,
  TerminalCwdStatError,
  TerminalError,
  TerminalHistoryError,
  TerminalNotRunningError,
  TerminalProviderEnvironmentError,
  TerminalProviderInstanceNotFoundError,
  TerminalResizeError,
  TerminalSessionLookupError,
  TerminalWriteError,
};

const DEFAULT_HISTORY_LINE_LIMIT = 5_000;
// eCryptfs permits 143-byte names.
const MAX_HISTORY_FILENAME_BYTES = 143;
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
type TerminalHistoryState =
  | { readonly _tag: "Resident"; readonly buffer: BoundedTerminalHistory }
  | { readonly _tag: "OnDisk" };

interface TerminalSessionState {
  threadId: string;
  terminalId: string;
  cwd: string;
  worktreePath: string | null;
  status: TerminalSessionStatus;
  pid: number | null;
  history: TerminalHistoryState;
  sessionGeneration: string;
  outputDeltas: Array<TerminalOutputDeltaEntry | undefined>;
  outputDeltaHead: number;
  outputDeltaBytes: number;
  outputDeltaBaseSequence: number;
  outputDeltaEvictedThroughSequence: number;
  outputDeltaBasePending: boolean;
  outputDeltaTrailingHighSurrogate: boolean;
  pendingHistoryControlSequence: string;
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
  history: BoundedTerminalHistory,
  supportsSnapshotSequenceState = false,
): TerminalSessionSnapshot {
  return {
    threadId: session.threadId,
    terminalId: session.terminalId,
    cwd: session.cwd,
    worktreePath: session.worktreePath,
    status: session.status,
    pid: session.pid,
    supportsConditionalWrites: true,
    ...snapshotHistory(session, history, supportsSnapshotSequenceState),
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

function terminalActivityMark(session: TerminalSessionState): number {
  return session.eventSequence + session.inputCount;
}

interface QuietTerminalSession {
  readonly process: PtyAdapter.PtyProcess | null;
  readonly mark: number;
  readonly processKey: string | null;
  readonly idleSnapshots: number;
}

function cleanupProcessHandles(session: TerminalSessionState): void {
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
  if (platform !== "win32" && shellName === "zsh") {
    return { shell: command, args: ["-o", "nopromptsp"] };
  }
  // Login shells load ~/.bash_profile, matching macOS terminal startup.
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
  const configured = shellCandidateFromCommand(terminalShell?.trim() || null, platform);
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
  const childPid = rootIsCommand
    ? terminalPid
    : (snapshot.childrenByParent.get(terminalPid) ?? []).find(
        (pid) =>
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
): Effect.fn.Return<
  TerminalProcessTableSnapshot,
  TerminalSubprocessCheckError,
  ProcessRunner.ProcessRunner
> {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const result = yield* processRunner
    .run({
      command: psCommand,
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

// Pop beyond Ghostty's eight-entry Kitty stacks on both screens before clearing
// flags. A 1049 round trip preserves the main cursor, text, and scrollback.
const INHERITED_INPUT_RESET =
  "\u001b[?1049h\u001b[<100u\u001b[=0;1u\u001b[?1049l" +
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
  buffer: BoundedTerminalHistory,
  supportsSnapshotSequenceState: boolean,
) {
  const history = buffer.value();
  const held = session.pendingHistoryControlSequence;
  const oversized = held.startsWith(OVERSIZED_SEQUENCE);
  // A long CSI compacts into a faithful replay, so only strings and oversized prefixes are omitted.
  if (
    !supportsSnapshotSequenceState ||
    (!oversized && (held.length <= MAX_SNAPSHOT_SEQUENCE_LENGTH || held.startsWith("\u001b[")))
  ) {
    return { history: history + unfinishedSequenceReplay(held) };
  }
  const state = terminalSequenceStateAfter(TERMINAL_SEQUENCE_GROUND, held, oversized ? 1 : 0);
  // The omitted prefix's ESC may also have ended the preceding string in history.
  const closedHistory =
    terminalSequenceStateAfter(TERMINAL_SEQUENCE_GROUND, history) === TERMINAL_SEQUENCE_GROUND
      ? history
      : history + STRING_TERMINATOR;
  return state === TERMINAL_SEQUENCE_GROUND
    ? { history: closedHistory }
    : { history: closedHistory, historySequenceState: state };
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
): NodeJS.ProcessEnv {
  const envName = (key: string) => (platform === "win32" ? key.toUpperCase() : key);
  const unset = new Set(runtimeUnsetEnv.map(envName));
  const spawnEnv: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (shouldExcludeTerminalEnvKey(key)) continue;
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
  return stripAppImageRuntimeEnv(spawnEnv);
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
  subprocessInspector?: TerminalSubprocessInspector;
  processTable?: Effect.Effect<
    ReadonlyArray<ResourceMonitorProcessTableEntry>,
    TerminalSubprocessCheckError
  >;
  foregroundProcessGroup?: (terminalPid: number) => Effect.Effect<number | null>;
  canonicalInput?: (process: PtyAdapter.PtyProcess) => Effect.Effect<boolean | undefined>;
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

/** @public */
export const make = Effect.fn("TerminalManager.make")(function* (
  deriveConfigMap: typeof deriveProviderInstanceConfigMap,
) {
  const { terminalLogsDir, providerStatusCacheDir, baseDir } = yield* ServerConfig.ServerConfig;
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
  const fallbackProcessTableSnapshot = (timeout: Duration.Input) =>
    (posixPsCommand === undefined
      ? windowsProcessTableSnapshot(timeout)
      : posixProcessTableSnapshot(posixPsCommand, timeout)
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
  const subprocessPollIntervalMs =
    options.subprocessPollIntervalMs ?? DEFAULT_SUBPROCESS_POLL_INTERVAL_MS;
  const processKillGraceMs = options.processKillGraceMs ?? DEFAULT_PROCESS_KILL_GRACE_MS;
  const maxRetainedInactiveSessions =
    options.maxRetainedInactiveSessions ?? DEFAULT_MAX_RETAINED_INACTIVE_SESSIONS;
  const registerTerminalProcesses = options.registerTerminalProcesses ?? (() => Effect.void);
  const unregisterTerminal = options.unregisterTerminal ?? (() => Effect.void);

  yield* fileSystem.makeDirectory(logsDir, { recursive: true }).pipe(Effect.orDie);

  const events = (yield* TerminalEvents.TerminalEvents) ?? (yield* TerminalEvents.make);
  const subscribe = events.subscribe;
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
    { readonly written: Deferred.Deferred<boolean>; readonly cancel: Deferred.Deferred<void> }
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
      yield* events.publish(event);
      if (shouldPublishTerminalMetadataEvent(event)) {
        events.publishMetadata({
          type: "changed",
          threadId: event.threadId,
          terminalId: event.terminalId,
        });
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
      if (!request.immediate) {
        yield* Effect.sleep(DEFAULT_PERSIST_DEBOUNCE_MS);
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

  // Callers hold the thread lock. Disk snapshots are temporary and never rehydrate the session.
  const sessionSnapshot = Effect.fn("terminal.sessionSnapshot")(function* (
    session: TerminalSessionState,
    supportsSnapshotSequenceState = false,
  ) {
    const history =
      session.history._tag === "Resident"
        ? session.history.buffer
        : yield* readHistory(session.threadId, session.terminalId);
    return snapshot(session, history, supportsSnapshotSequenceState);
  });

  const snapshotForAttach = Effect.fn("terminal.snapshotForAttach")(function* (
    session: TerminalSessionState,
    input: {
      readonly supportsSnapshotSequenceState?: boolean | undefined;
      readonly afterSequence?: number | undefined;
      readonly sessionGeneration?: string | undefined;
      readonly maxHistoryBytes?: number | undefined;
    },
  ) {
    const delta = incrementalSnapshotHistory(
      session,
      input.afterSequence,
      input.sessionGeneration,
      input.maxHistoryBytes,
    );
    if (delta === null) {
      return yield* sessionSnapshot(session, input.supportsSnapshotSequenceState);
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
  });

  const clearSessionHistory = (session: TerminalSessionState) => {
    if (session.history._tag === "Resident") session.history.buffer.clear();
    else
      session.history = {
        _tag: "Resident",
        buffer: new BoundedTerminalHistory(historyLineLimit, "", historyByteLimit),
      };
    return session.history.buffer;
  };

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
        TerminalCwdNotFoundError: Effect.fnUntraced(function* (error) {
          return yield* Effect.flatMap(TerminalCwdRecovery, (recover) =>
            recover(error).pipe(Effect.andThen(stat)),
          );
        }),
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

  const evictInactiveHistoryLocked = Effect.fn("terminal.evictInactiveHistoryLocked")(function* (
    session: TerminalSessionState,
  ) {
    const current = yield* getSession(session.threadId, session.terminalId);
    if (
      Option.isNone(current) ||
      current.value !== session ||
      (session.status !== "exited" && session.status !== "error") ||
      session.history._tag !== "Resident"
    )
      return false;
    const history = session.history.buffer;
    const revision = history.revision;
    yield* persistHistory(session.threadId, session.terminalId, history);
    const latest = yield* getSession(session.threadId, session.terminalId);
    if (
      Option.isNone(latest) ||
      latest.value !== session ||
      (session.status !== "exited" && session.status !== "error") ||
      session.history._tag !== "Resident" ||
      session.history.buffer !== history ||
      history.revision !== revision
    )
      return false;
    if (persistedHistory.get(history)?.revision !== revision) return true;
    // UTF-8 replaces lone surrogates, so keep those rare buffers for exact in-process snapshots.
    if (history.value().isWellFormed()) session.history = { _tag: "OnDisk" };
    return false;
  });

  const historyEvictionRetries = new WeakSet<TerminalSessionState>();
  const retryInactiveHistory = Effect.fn("terminal.retryInactiveHistory")(function* (
    session: TerminalSessionState,
  ) {
    while (true) {
      yield* Effect.sleep("5 seconds");
      const retry = yield* withThreadLock(
        session.threadId,
        Effect.gen(function* () {
          const retry = yield* evictInactiveHistoryLocked(session);
          if (!retry) {
            historyEvictionRetries.delete(session);
            yield* evictInactiveSessionsIfNeeded();
          }
          return retry;
        }),
      );
      if (!retry) return;
    }
  });

  const evictInactiveHistory = Effect.fn("terminal.evictInactiveHistory")(function* (
    session: TerminalSessionState,
  ) {
    if ((yield* evictInactiveHistoryLocked(session)) && !historyEvictionRetries.has(session)) {
      historyEvictionRetries.add(session);
      yield* retryInactiveHistory(session).pipe(Effect.forkIn(workerScope));
    }
  });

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
        for (const session of inactiveSessions
          .filter((session) => session.history._tag === "OnDisk")
          .slice(0, toEvict)) {
          const key = toSessionKey(session.threadId, session.terminalId);
          const { threadId, terminalId } = session;
          sessions.delete(key);
          closedSessionKeys.add(key);
          events.publishMetadata({ type: "removed", threadId, terminalId });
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
          if (session.history._tag !== "Resident") return { type: "idle" } as const;
          const sanitized = sanitizeTerminalHistoryChunk(
            session.pendingHistoryControlSequence,
            nextEvent.data,
          );
          session.pendingHistoryControlSequence = sanitized.pendingControlSequence;
          if (sanitized.visibleText.length > 0) {
            session.history.buffer.append(sanitized.visibleText);
          }
          const eventStamp = advanceEventSequence(session);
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
            history: sanitized.visibleText.length > 0 ? session.history.buffer : null,
            data: nextEvent.data,
          } as const;
        }

        const process = session.process;
        cleanupProcessHandles(session);
        session.process = null;
        releasePaste(process);
        session.pid = null;
        session.hasRunningSubprocess = false;
        session.childCommandLabel = null;
        session.status = "exited";
        session.pendingHistoryControlSequence = "";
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
      yield* withThreadLock(session.threadId, evictInactiveHistory(session));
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
      session.pid = null;
      session.hasRunningSubprocess = false;
      session.childCommandLabel = null;
      session.status = "exited";
      session.pendingHistoryControlSequence = "";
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
            );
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

            const processPid = ptyProcess.pid;
            let eventsActivated = false;

            let eventStamp: ReturnType<typeof advanceEventSequence> = {
              updatedAt: session.updatedAt,
              sequence: session.eventSequence,
            };
            yield* modifyManagerState((state) => {
              session.process = ptyProcess;
              session.shell = spawnResult.shell;
              session.pid = processPid;
              session.status = "running";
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
              snapshot: yield* sessionSnapshot(session),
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

      yield* evictInactiveHistory(session);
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
    const closedEventSequence = Option.isSome(session) ? session.value.eventSequence + 1 : 0;

    if (Option.isSome(session)) {
      yield* stopProcess(session.value);
      yield* unregisterTerminal({ threadId, terminalId });
      if (session.value.history._tag === "Resident") {
        yield* persistHistory(threadId, terminalId, session.value.history.buffer);
      }
    }

    yield* flushPersist(threadId, terminalId);

    const removed = yield* modifyManagerState((state) => {
      closedSessionKeys.add(key);
      const current = state.sessions.get(key);
      if (current !== undefined) {
        if (current.history._tag === "Resident") closedHistories.add(current.history.buffer);
      }
      if (Option.isSome(session)) {
        if (session.value.history._tag === "Resident")
          closedHistories.add(session.value.history.buffer);
      }
      if (current === undefined) {
        return [false, state] as const;
      }
      const sessions = new Map(state.sessions);
      sessions.delete(key);
      events.publishMetadata({ type: "removed", threadId, terminalId });
      return [true, { ...state, sessions }] as const;
    });

    if (removed) {
      yield* publishEvent({
        type: "closed",
        threadId,
        terminalId,
        sequence: closedEventSequence,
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
        history: { _tag: "Resident", buffer: history },
        sessionGeneration: nextSessionGeneration(),
        outputDeltas: [],
        outputDeltaHead: 0,
        outputDeltaBytes: 0,
        outputDeltaBaseSequence: 0,
        outputDeltaEvictedThroughSequence: 0,
        outputDeltaBasePending: false,
        outputDeltaTrailingHighSurrogate: false,
        pendingHistoryControlSequence: "",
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
      const history = clearSessionHistory(liveSession);
      liveSession.pendingHistoryControlSequence = "";
      liveSession.pendingProcessEvents = [];
      liveSession.pendingProcessEventIndex = 0;
      liveSession.processEventDrainRunning = false;
      resetSessionGeneration(liveSession);
      yield* persistHistory(liveSession.threadId, liveSession.terminalId, history);
    } else if (liveSession.status === "exited" || liveSession.status === "error") {
      liveSession.runtimeEnv = nextRuntimeEnv;
      liveSession.runtimeUnsetEnv = nextRuntimeUnsetEnv;
      liveSession.worktreePath = nextWorktreePath;
      const history = clearSessionHistory(liveSession);
      liveSession.pendingHistoryControlSequence = "";
      liveSession.pendingProcessEvents = [];
      liveSession.pendingProcessEventIndex = 0;
      liveSession.processEventDrainRunning = false;
      resetSessionGeneration(liveSession);
      yield* persistHistory(liveSession.threadId, liveSession.terminalId, history);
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
  ) =>
    withWorkspaceLease(
      path.resolve(input.worktreePath ?? input.cwd),
      openWithWorkspaceLease(input).pipe(
        Effect.scoped,
        Effect.flatMap((session) => sessionSnapshot(session, supportsSnapshotSequenceState)),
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
        openLocked(resolvedInput, input.supportsSnapshotSequenceState),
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
        openLocked(resolvedInput, input.supportsSnapshotSequenceState),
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
    return yield* snapshotForAttach(session, input);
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

  // Subscribe after taking the lock so contention cannot accumulate an unbounded replay.
  // Snapshot listeners run under that lock and must not block.
  const streamSession = (
    input: TerminalObserveInput,
    initial: Effect.Effect<TerminalSessionSnapshot | null, TerminalError>,
    rawListener: (event: TerminalAttachStreamEvent) => Effect.Effect<void>,
    registerCleanup?: (stop: () => void) => void,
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

      yield* subscribe(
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

      yield* listener(
        initialSnapshot === null
          ? { type: "closed", threadId: input.threadId, terminalId: input.terminalId }
          : { type: "snapshot", snapshot: initialSnapshot },
      );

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
        Effect.flatMap((session) => snapshotForAttach(session, input)),
      ),
      listener,
      registerCleanup,
    );

  const resyncStream: TerminalManager["Service"]["resyncStream"] = (
    input,
    listener,
    registerCleanup,
  ) =>
    streamSession(
      input,
      getSession(input.threadId, input.terminalId).pipe(
        Effect.flatMap((session) =>
          Option.isSome(session)
            ? sessionSnapshot(session.value, input.supportsSnapshotSequenceState)
            : Effect.succeed(null),
        ),
      ),
      listener,
      registerCleanup,
    );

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
          terminalOutputStream(
            (listener, registerCleanup) =>
              attachStream(input, listener, stopsBehind(registerCleanup), viewerId),
            (listener, registerCleanup) =>
              Effect.suspend(() => {
                setBehind(false);
                return resyncStream(input, listener, stopsBehind(registerCleanup));
              }),
          ),
        ),
      ),
    );
  };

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
    if (input.reply && !acceptsQueryReply(toSessionKey(input.threadId, terminalId), viewerId)) {
      return;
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

    // A command can reach a new shell before its line editor reads raw. Only a line the kernel
    // would cut waits for that, so a startup prompt can still be answered.
    if (!input.reply && canonicalLineBytes !== undefined) {
      // Input after a held line that has no Enter yet continues that line, so it keeps its place.
      let held = heldLines.get(process);
      // Ctrl+C or Ctrl+D cancels the held line and reaches the shell at once.
      if (held && /[\x03\x04]/.test(input.data)) {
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
        if (session.pendingHistoryControlSequence.startsWith("\u001b[")) {
          session.pendingHistoryControlSequence = session.pendingHistoryControlSequence.replace(
            /[\x00-\x0f]/g,
            "",
          );
        }
        const history = clearSessionHistory(session);
        session.pendingProcessEvents = queuedExit ? [queuedExit] : [];
        session.pendingProcessEventIndex = 0;
        const eventStamp = advanceEventSequence(session);
        resetSessionGeneration(session);
        const pendingControlSequence = unfinishedSequenceReplay(
          session.pendingHistoryControlSequence,
        );
        // A drain waits for the key to go idle, which never happens while the shell keeps
        // printing; every reader of the file flushes it first.
        yield* persistWorker.enqueue(toSessionKey(input.threadId, terminalId), {
          history,
          immediate: true,
        });
        yield* publishEvent({
          type: "cleared",
          threadId: input.threadId,
          terminalId,
          sequence: eventStamp.sequence,
          ...(pendingControlSequence === "" ? {} : { pendingControlSequence }),
        });
        if (session.status === "exited" || session.status === "error") {
          yield* evictInactiveHistory(session);
        }
      }),
    );

  const close: TerminalManager["Service"]["close"] = (input) =>
    withThreadLock(
      input.threadId,
      Effect.gen(function* () {
        if (input.terminalId) {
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
            (input.terminalId === undefined || session.terminalId === input.terminalId),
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

  yield* events.setSnapshot(
    () => listMetadata,
    (input) =>
      getSession(input.threadId, input.terminalId).pipe(
        Effect.map((session) => (Option.isSome(session) ? summary(session.value) : null)),
      ),
  );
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
    subscribeMetadata: events.subscribeMetadata,
  });
});

export const layer = (deriveConfigMap: typeof deriveProviderInstanceConfigMap) =>
  Layer.effect(TerminalManager, make(deriveConfigMap)).pipe(Layer.provide(ProcessRunner.layer));
