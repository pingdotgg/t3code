// oxlint-disable effecttsgo/node-builtin-import -- manages cgroup v2 directories and executable probes synchronously, with randomUUID cgroup names
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpClient from "effect-acp/client";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpProtocol from "effect-acp/protocol";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import {
  trackAgentProcess,
  AgentScope,
  AgentScopeThreadId,
  RAISE_OOM_SCORE_LINE,
} from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";

import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";
import {
  AcpProcessGroupTerminationError,
  makePosixProcessTreeController,
  posixProcessIsZombie,
  type AcpPosixProcessIdentity,
  type AcpPosixProcessTreeController,
} from "./posixProcessTree.ts";
export {
  AcpProcessGroupTerminationError,
  makePosixProcessTreeController,
  posixProcessIsZombie,
  type AcpPosixProcessIdentity,
  type AcpPosixProcessTreeController,
};
import { appendAcpStderrTail, sanitizeAcpStderrExcerpt } from "./stderr.ts";
import {
  collectSessionConfigOptionValues,
  decideToolCallUpdateEmission,
  extractModelConfigId,
  findModelConfigOption,
  findSessionConfigOption,
  mergeToolCallState,
  toolCallProgressLength,
  parseSessionModeState,
  parseSessionUpdateEvent,
  sessionUpdateCountsAsLoadReplayActivity,
  sessionUpdateIsReplay,
  waitForSessionLoadReplayIdle,
  type SessionLoadGate,
  type AcpParsedSessionEvent,
  type AcpSessionModeState,
  type AcpToolCallState,
} from "./runtimeModel.ts";

const MAX_SHOWN_TOOL_CALL_IDS = 256;

interface AcpToolCallTrackedState {
  readonly state: AcpToolCallState;
  readonly lastEmittedDetailLength: number | undefined;
  readonly skippedSinceEmit: number;
}

function formatConfigOptionValue(value: string | boolean): string {
  return JSON.stringify(value);
}

export interface AcpSessionEventStreamBarrier {
  readonly _tag: "EventStreamBarrier";
  readonly acknowledge: Deferred.Deferred<void>;
}

export type AcpSessionRuntimeEvent =
  | AcpParsedSessionEvent
  | AcpSessionEventStreamBarrier
  | {
      readonly _tag: "ConnectionTerminated";
      readonly error: EffectAcpErrors.AcpError;
    }
  | {
      // A session/load response that arrived after replay idle replaced the
      // provisional setup; its config/mode events were emitted just before.
      readonly _tag: "SessionSetupAdopted";
      readonly result: AcpSessionRuntimeStartResult;
    };

const defaultSessionLoadTimeout = Duration.seconds(90);
// A live child that never answers the handshake would otherwise hold the start open forever.
const startupRequestTimeout = Duration.seconds(90);
const defaultSessionLoadReplayIdleGap = Duration.seconds(2);
const defaultCancelTimeout = Duration.seconds(15);
const maxStartupMetadataUpdates = 32;
// Antigravity can emit an accepted 16 KiB Google authorization URL on stderr.
const maxStderrChunkLength = 32_768;

export interface AcpSpawnInput {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly extendEnv?: boolean;
  readonly shell?: false;
}

// A provided env is the complete child environment, as in OpenCodeRuntime. Extending it would
// put back variables the AppImage scrub deleted, such as a mount-only LD_LIBRARY_PATH.
const spawnExtendsEnv = (spawn: AcpSpawnInput): boolean =>
  spawn.extendEnv ?? spawn.env === undefined;

export interface AcpSessionRuntimeOptions {
  readonly spawn: AcpSpawnInput;
  readonly cwd: string;
  readonly resumeSessionId?: string;
  readonly resumeMethod?: "load" | "resume";
  readonly sessionLoadTimeout?: Duration.Input;
  readonly sessionLoadReplayIdleGap?: Duration.Input;
  // Treat replay going quiet as loaded, for agents whose session/load may never reply.
  readonly sessionLoadReplayIdleReadiness?: boolean;
  readonly interruptPromptOnCancel?: boolean;
  readonly cancelMeta?: EffectAcpSchema.CancelNotification["_meta"];
  readonly initializeMeta?: EffectAcpSchema.InitializeRequest["_meta"];
  readonly ownDetachedProcessGroup?: boolean;
  readonly ownDescendantProcessGroups?: boolean;
  readonly processGroupPlatform?: NodeJS.Platform;
  readonly processGroupTerminationGrace?: Duration.Input;
  readonly windowsProcessTreeTerminator?: (
    pid: number,
  ) => Effect.Effect<void, AcpProcessGroupTerminationError>;
  readonly posixProcessTreeController?: AcpPosixProcessTreeController;
  readonly linuxCgroupController?: AcpLinuxCgroupController | null;
  readonly cancelBehavior?: "interrupt" | "wait-for-prompt";
  readonly cancelTimeout?: Duration.Input;
  readonly clientCapabilities?: EffectAcpSchema.InitializeRequest["clientCapabilities"];
  readonly clientInfo: {
    readonly name: string;
    readonly title?: string;
    readonly version: string;
  };
  /** A function picks the method from the negotiated agent's advertised `authMethods`. */
  readonly authMethodId?:
    | string
    | ((initializeResult: EffectAcpSchema.InitializeResponse) => string | undefined);
  /** Authenticate before opening: Antigravity selects its credential source from the method. */
  readonly authenticateEagerly?: boolean;
  readonly mcpServers?: ReadonlyArray<EffectAcpSchema.McpServer>;
  /** Sent on every session/new, load, resume and fork; omitting them clears an agent's stored roots. */
  readonly additionalDirectories?: ReadonlyArray<string>;
  /** The thread's other folders, sent the same way when the agent advertises the capability. */
  readonly extraRoots?: ReadonlyArray<string>;
  /** Session `_meta`, chosen from the negotiated agent before each session setup or activation. */
  readonly sessionMeta?: (
    initializeResult: EffectAcpSchema.InitializeResponse,
  ) => EffectAcpSchema.NewSessionRequest["_meta"] | undefined;
  readonly transformStdout?: EffectAcpClient.AcpClientOptions["transformStdout"];
  readonly transformSessionUpdate?: (
    notification: EffectAcpSchema.SessionNotification,
  ) => EffectAcpSchema.SessionNotification;
  /** Redact secrets before logging. Failure closes the runtime. */
  readonly onStderr?: (text: string) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  /** Disable only for non-interactive discovery that must surface auth-required immediately. */
  readonly authenticateOnAuthRequired?: boolean;
  readonly onInitialized?: (
    result: EffectAcpSchema.InitializeResponse,
  ) => Effect.Effect<void, never>;
  readonly acpMcpServers?: ReadonlyArray<EffectAcpSchema.McpServer>;
  readonly httpMcpServers?: ReadonlyArray<EffectAcpSchema.McpServer>;
  /** Only for dedicated first-party flavors whose agent takes HTTP MCP servers without advertising them. */
  readonly acceptsUnadvertisedHttpMcp?: boolean;
  readonly requestLogger?: (event: AcpSessionRequestLogEvent) => Effect.Effect<void, never>;
  readonly protocolLogging?: {
    readonly logIncoming?: boolean;
    readonly logOutgoing?: boolean;
    readonly logger?: (event: EffectAcpProtocol.AcpProtocolLogEvent) => Effect.Effect<void, never>;
  };
  readonly onIncomingRequest?: EffectAcpClient.AcpClientOptions["onIncomingRequest"];
  readonly onTermination?: (error: EffectAcpErrors.AcpError) => Effect.Effect<void>;
  readonly onOutgoingResponseFailure?: EffectAcpClient.AcpClientOptions["onOutgoingResponseFailure"];
  readonly onOutgoingResponse?: EffectAcpClient.AcpClientOptions["onOutgoingResponse"];
  readonly onUndecodableNotification?: EffectAcpClient.AcpClientOptions["onUndecodableNotification"];
  /** Unadvertised model IDs accepted by the config option; the agent validates them. */
  readonly customModels?: ReadonlyArray<string>;
}

export interface AcpSessionRequestLogEvent {
  readonly method: string;
  readonly payload: unknown;
  readonly status: "started" | "succeeded" | "failed";
  readonly result?: unknown;
  readonly cause?: Cause.Cause<EffectAcpErrors.AcpError>;
}

const isAcpProcessGroupTerminationError = Schema.is(AcpProcessGroupTerminationError);

export interface AcpLinuxCgroupLease {
  readonly contains: (pid: number) => boolean;
  readonly exists: () => boolean;
  readonly path: string;
  readonly relativePath: string;
  readonly kill: () => void;
  readonly populated: () => boolean;
  readonly remove: () => void;
}

export interface AcpLinuxCgroupController {
  readonly create: () => AcpLinuxCgroupLease | undefined;
}

export interface AcpPosixOwnershipRoot {
  captureAttempted?: boolean;
  value: AcpOwnedPosixProcess | undefined;
}

function decodeMountInfoPath(value: string): string {
  return value.replace(/\\([0-7]{3})/g, (_match, octal: string) =>
    String.fromCharCode(Number.parseInt(octal, 8)),
  );
}

export function parseUnifiedCgroupPath(contents: string): string | undefined {
  const matches = [...contents.matchAll(/^0::(\/.*)$/gm)];
  return matches.length === 1 ? matches[0]![1] : undefined;
}

function isSafeCgroupPath(value: string): boolean {
  return (
    value.startsWith("/") &&
    !value.includes("(deleted)") &&
    NodePath.posix.normalize(value) === value
  );
}

function parseCgroup2Mounts(
  contents: string,
): ReadonlyArray<{ readonly mountPoint: string; readonly root: string }> {
  const mounts: Array<{ readonly mountPoint: string; readonly root: string }> = [];
  for (const line of contents.split("\n")) {
    const [mount, filesystem] = line.split(" - ");
    if (mount === undefined || filesystem?.split(" ")[0] !== "cgroup2") continue;
    const fields = mount.split(" ");
    if (fields.length < 5) continue;
    mounts.push({
      mountPoint: decodeMountInfoPath(fields[4]!),
      root: decodeMountInfoPath(fields[3]!),
    });
  }
  return mounts;
}

export function wrapCommandForLinuxCgroup(
  lease: AcpLinuxCgroupLease,
  command: string,
  args: ReadonlyArray<string>,
): { readonly command: string; readonly args: ReadonlyArray<string> } {
  return {
    command: "/bin/sh",
    args: [
      "-c",
      [
        "lease_path=$1; expected=$2; shift 2",
        RAISE_OOM_SCORE_LINE,
        'printf "%s\\n" "$$" > "$lease_path/cgroup.procs" || exit 125',
        "actual=",
        "while IFS= read -r line; do",
        '  case "$line" in 0::*) [ -z "$actual" ] || exit 126; actual=${line#0::};; esac',
        "done < /proc/self/cgroup || exit 125",
        '[ "$actual" = "$expected" ] || exit 126',
        "unset ELECTRON_RUN_AS_NODE T3_ACP_CGROUP_WRAPPER",
        "trap 'exit 125' 0",
        // Bash can skip EXIT traps on failed exec; reject invalid targets with path and exit 125.
        '[ -f "$1" ] && [ -x "$1" ] || { printf "%s: %s: not an executable file\\n" "$0" "$1" >&2; exit 125; }',
        'exec "$@"',
      ].join("\n"),
      "t3-acp-cgroup-wrapper",
      lease.path,
      lease.relativePath,
      command,
      ...args,
    ],
  };
}

function resolveLinuxCgroupTargetCommand(
  command: string,
  cwd: string,
  environment: NodeJS.ProcessEnv,
): string | undefined {
  // Match Node spawn: only undefined PATH gets a fallback; empty PATH searches cwd.
  const pathEnv = environment.PATH === undefined ? "/usr/bin:/bin" : environment.PATH;
  const candidates = command.includes(NodePath.sep)
    ? [NodePath.resolve(cwd, command)]
    : pathEnv
        .split(NodePath.delimiter)
        .map((entry) =>
          NodePath.join(
            entry.length === 0
              ? cwd
              : NodePath.isAbsolute(entry)
                ? entry
                : NodePath.resolve(cwd, entry),
            command,
          ),
        );
  for (const candidate of candidates) {
    try {
      if (!NodeFS.statSync(candidate).isFile()) continue;
      NodeFS.accessSync(candidate, NodeFS.constants.X_OK);
      return candidate;
    } catch {}
  }
  return undefined;
}

const STALE_ACP_CGROUP_SIBLING = /^t3-acp-(\d+)-/;

export interface SweepStaleLinuxCgroupSiblingsOptions {
  readonly currentPid?: number;
  readonly isProcessAlive?: (pid: number) => boolean;
  readonly readPopulated?: (siblingPath: string) => "0" | "1" | undefined;
  readonly remove?: (siblingPath: string) => void;
}

function defaultCgroupOwnerIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException | undefined)?.code !== "ESRCH";
  }
}

function defaultReadCgroupPopulated(siblingPath: string): "0" | "1" | undefined {
  const state = /(?:^|\n)populated ([01])(?:\n|$)/.exec(
    NodeFS.readFileSync(NodePath.join(siblingPath, "cgroup.events"), "utf8"),
  )?.[1];
  return state === "0" || state === "1" ? state : undefined;
}

function sweepStaleLinuxCgroupSiblings(
  parentPath: string,
  options: SweepStaleLinuxCgroupSiblingsOptions = {},
): void {
  const currentPid = options.currentPid ?? process.pid;
  const isProcessAlive = options.isProcessAlive ?? defaultCgroupOwnerIsAlive;
  const readPopulated = options.readPopulated ?? defaultReadCgroupPopulated;
  const remove = options.remove ?? ((siblingPath: string) => NodeFS.rmdirSync(siblingPath));
  try {
    for (const entry of NodeFS.readdirSync(parentPath, { withFileTypes: true })) {
      try {
        if (!entry.isDirectory()) continue;
        const match = STALE_ACP_CGROUP_SIBLING.exec(entry.name);
        if (match === null) continue;
        const ownerPid = Number(match[1]);
        if (!Number.isSafeInteger(ownerPid) || ownerPid <= 1 || ownerPid === currentPid) continue;
        if (isProcessAlive(ownerPid)) continue;
        const siblingPath = NodePath.join(parentPath, entry.name);
        if (NodePath.dirname(siblingPath) !== parentPath) continue;
        if (readPopulated(siblingPath) !== "0") continue;
        remove(siblingPath);
      } catch {}
    }
  } catch {}
}

function tryCreateLinuxCgroupLease(
  currentRelative: string,
  mount: { readonly mountPoint: string; readonly root: string },
): AcpLinuxCgroupLease | undefined {
  if (
    !isSafeCgroupPath(mount.root) ||
    !isSafeCgroupPath(mount.mountPoint) ||
    !(
      mount.root === "/" ||
      currentRelative === mount.root ||
      currentRelative.startsWith(`${mount.root}/`)
    )
  ) {
    return undefined;
  }
  const mountRelative =
    mount.root === "/" ? currentRelative : currentRelative.slice(mount.root.length);
  const currentPath = NodePath.resolve(mount.mountPoint, `.${mountRelative}`);
  const resolvedMount = NodePath.resolve(mount.mountPoint);
  if (currentPath !== resolvedMount && !currentPath.startsWith(`${resolvedMount}${NodePath.sep}`)) {
    return undefined;
  }
  sweepStaleLinuxCgroupSiblings(currentPath);
  const childName = `t3-acp-${process.pid}-${NodeCrypto.randomUUID().replaceAll("-", "")}`;
  const childPath = NodePath.join(currentPath, childName);
  const childRelative = NodePath.posix.join(currentRelative, childName);
  if (NodePath.dirname(childPath) !== currentPath) return undefined;
  try {
    NodeFS.mkdirSync(childPath, { mode: 0o700 });
    NodeFS.accessSync(NodePath.join(childPath, "cgroup.procs"), NodeFS.constants.W_OK);
    NodeFS.accessSync(NodePath.join(childPath, "cgroup.kill"), NodeFS.constants.W_OK);
    NodeFS.accessSync(NodePath.join(childPath, "cgroup.events"), NodeFS.constants.R_OK);
    if (NodeFS.readFileSync(NodePath.join(childPath, "cgroup.type"), "utf8").trim() !== "domain") {
      throw new Error("ACP cgroup is not a domain cgroup");
    }
    if (typeof process.execve !== "function") throw new Error("process.execve is unavailable");
  } catch {
    try {
      NodeFS.rmdirSync(childPath);
    } catch {}
    return undefined;
  }
  return {
    contains: (pid) =>
      parseUnifiedCgroupPath(NodeFS.readFileSync(`/proc/${pid}/cgroup`, "utf8")) === childRelative,
    exists: () => NodeFS.existsSync(childPath),
    path: childPath,
    relativePath: childRelative,
    kill: () => NodeFS.writeFileSync(NodePath.join(childPath, "cgroup.kill"), "1\n"),
    populated: () => {
      const state = /(?:^|\n)populated ([01])(?:\n|$)/.exec(
        NodeFS.readFileSync(NodePath.join(childPath, "cgroup.events"), "utf8"),
      )?.[1];
      if (state === undefined) throw new Error("ACP cgroup.events has no populated state");
      return state === "1";
    },
    remove: () => {
      const directories = (path: string): ReadonlyArray<string> =>
        NodeFS.readdirSync(path, { withFileTypes: true }).flatMap((entry) =>
          entry.isDirectory()
            ? [...directories(NodePath.join(path, entry.name)), NodePath.join(path, entry.name)]
            : [],
        );
      for (const directory of directories(childPath)) NodeFS.rmdirSync(directory);
      NodeFS.rmdirSync(childPath);
    },
  };
}

function makeLinuxCgroupController(): AcpLinuxCgroupController {
  return {
    create: () => {
      let currentRelative: string | undefined;
      let mounts: ReadonlyArray<{ readonly mountPoint: string; readonly root: string }> = [];
      try {
        currentRelative = parseUnifiedCgroupPath(NodeFS.readFileSync("/proc/self/cgroup", "utf8"));
        mounts = parseCgroup2Mounts(NodeFS.readFileSync("/proc/self/mountinfo", "utf8"));
      } catch {
        return undefined;
      }
      if (
        currentRelative === undefined ||
        !currentRelative.startsWith("/") ||
        mounts.length === 0
      ) {
        return undefined;
      }
      if (!isSafeCgroupPath(currentRelative)) return undefined;
      // Multi-mount hosts often list a read-only view before the delegated one.
      for (const mount of mounts) {
        const lease = tryCreateLinuxCgroupLease(currentRelative, mount);
        if (lease !== undefined) return lease;
      }
      return undefined;
    },
  };
}

// OS-state polls need wall time; TestClock sleep requires explicit advancement.
const wallClock = Clock.Clock.defaultValue();
const withWallClock = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.provideService(effect, Clock.Clock, wallClock);

function terminateLinuxCgroupLease(
  lease: AcpLinuxCgroupLease,
): Effect.Effect<void, AcpProcessGroupTerminationError> {
  const failure = (name: string, cause: unknown) =>
    new AcpProcessGroupTerminationError({
      cause,
      detail: `Failed to ${name} ACP cgroup ${lease.path}`,
    });
  return Effect.gen(function* () {
    let lastRemovalFailure: { readonly cause: unknown } | null = null;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (!lease.exists()) return;
      const killed = Result.try(() => lease.kill());
      if (Result.isFailure(killed)) {
        const cause = killed.failure;
        const code = (cause as NodeJS.ErrnoException | undefined)?.code;
        if (code !== "ENOENT") return yield* failure("kill", cause);
        if (!lease.exists()) return;
        yield* Effect.sleep("10 millis");
        continue;
      }
      const populated = Result.try(() => lease.populated());
      if (Result.isFailure(populated)) {
        const cause = populated.failure;
        const code = (cause as NodeJS.ErrnoException | undefined)?.code;
        if (code === "ENOENT" && !lease.exists()) return;
        if (code === "ENOENT") {
          yield* Effect.sleep("10 millis");
          continue;
        }
        return yield* failure("read state for", cause);
      }
      if (populated.success) {
        lastRemovalFailure = null;
        yield* Effect.sleep("10 millis");
        continue;
      }
      const removed = Result.try(() => lease.remove());
      if (Result.isFailure(removed)) {
        const cause = removed.failure;
        const code = (cause as NodeJS.ErrnoException | undefined)?.code;
        if (code === "ENOENT" && !lease.exists()) return;
        if (code !== "EBUSY" && code !== "ENOTEMPTY" && code !== "ENOENT") {
          return yield* failure("remove", cause);
        }
        lastRemovalFailure = { cause };
      } else {
        lastRemovalFailure = null;
      }
      if (!lease.exists()) return;
      yield* Effect.sleep("10 millis");
    }
    if (lastRemovalFailure !== null) {
      return yield* failure("remove", lastRemovalFailure.cause);
    }
    return yield* new AcpProcessGroupTerminationError({
      detail: `ACP cgroup ${lease.path} remained present after cgroup cleanup`,
    });
  }).pipe(withWallClock);
}

export function signalLinuxCgroupRootTerm(input: {
  readonly controller: AcpPosixProcessTreeController;
  readonly lease: AcpLinuxCgroupLease;
  readonly root: AcpPosixOwnershipRoot;
}): void {
  const root = input.root.value;
  if (root === undefined) return;
  try {
    const observed = input.controller.identity(root.pid);
    if (!samePosixProcessIdentity(root, observed) || !input.lease.contains(root.pid)) return;
    input.controller.signalProcess(root.pid, "SIGTERM");
  } catch {}
}

function observePosixOwnershipLedger(input: {
  readonly childQueues: Map<number, Array<number>>;
  readonly controller: AcpPosixProcessTreeController;
  readonly frontier: Map<number, AcpOwnedPosixProcess>;
  readonly ledger: Map<string, AcpOwnedPosixProcess>;
  readonly maxProcesses?: number;
  readonly root: AcpPosixOwnershipRoot;
  readonly rootPid: number;
}): void {
  let rootIdentity: AcpPosixProcessIdentity | undefined = input.root.value;
  if (rootIdentity === undefined) {
    if (input.root.captureAttempted === true) {
      throw new AcpProcessGroupTerminationError({
        detail: `ACP process ${input.rootPid} exited before its ownership ledger was captured`,
      });
    }
    input.root.captureAttempted = true;
    rootIdentity = input.controller.identity(input.rootPid);
    if (rootIdentity === undefined) {
      throw new AcpProcessGroupTerminationError({
        detail: `ACP process ${input.rootPid} exited before its ownership ledger was captured`,
      });
    }
    const parent = input.controller.identity(rootIdentity.ppid);
    const ownedRoot = {
      ...rootIdentity,
      parentExecutable: parent?.executable,
      parentStartTime: parent?.startTime ?? "",
    };
    input.ledger.set(processIdentityKey(rootIdentity), ownedRoot);
    input.frontier.set(rootIdentity.pid, ownedRoot);
    input.root.value = ownedRoot;
  }
  const maxProcesses = Math.max(1, input.maxProcesses ?? Number.POSITIVE_INFINITY);
  let remainingBudget = maxProcesses;
  const pending = [...input.frontier.entries()];
  const visited = new Set<number>();
  while (pending.length > 0 && remainingBudget > 0) {
    const entry = pending.shift();
    if (entry === undefined) continue;
    const [parentPid, parent] = entry;
    input.frontier.delete(parentPid);
    if (visited.has(parent.pid)) continue;
    visited.add(parent.pid);
    remainingBudget -= 1;
    const observedParent = input.controller.identity(parent.pid);
    if (!samePosixProcessIdentity(parent, observedParent)) {
      input.childQueues.delete(parent.pid);
      continue;
    }
    const refreshedParent = { ...parent, ...observedParent };
    input.ledger.set(processIdentityKey(refreshedParent), refreshedParent);
    input.frontier.set(refreshedParent.pid, refreshedParent);
    let queuedChildren = input.childQueues.get(refreshedParent.pid);
    if (queuedChildren === undefined) {
      if (remainingBudget === 0) continue;
      remainingBudget -= 1;
      queuedChildren = [...input.controller.childPidsOf(refreshedParent.pid)];
    }
    while (queuedChildren.length > 0 && remainingBudget > 0) {
      const childPid = queuedChildren.shift();
      if (childPid === undefined) continue;
      remainingBudget -= 1;
      const child = input.controller.identity(childPid);
      if (child === undefined) continue;
      if (child.ppid !== parent.pid) continue;
      let reservedPid = input.frontier.get(child.pid);
      if (reservedPid !== undefined && !samePosixProcessIdentity(reservedPid, child)) {
        input.frontier.delete(child.pid);
        for (const [key, owned] of input.ledger.entries()) {
          if (owned.pid === child.pid) input.ledger.delete(key);
        }
        reservedPid = undefined;
      }
      const childKey = processIdentityKey(child);
      const owned =
        reservedPid === undefined
          ? {
              ...child,
              parentExecutable: refreshedParent.executable,
              parentStartTime: refreshedParent.startTime,
            }
          : { ...reservedPid, ...child };
      input.ledger.set(childKey, owned);
      input.frontier.set(child.pid, owned);
    }
    if (queuedChildren.length === 0) input.childQueues.delete(refreshedParent.pid);
    else input.childQueues.set(refreshedParent.pid, queuedChildren);
  }
}

function observePosixOwnershipLedgerContinuously(input: {
  readonly childQueues: Map<number, Array<number>>;
  readonly controller: AcpPosixProcessTreeController;
  readonly frontier: Map<number, AcpOwnedPosixProcess>;
  readonly ledger: Map<string, AcpOwnedPosixProcess>;
  readonly root: AcpPosixOwnershipRoot;
  readonly rootPid: number;
}): Effect.Effect<never> {
  return Effect.forever(
    Effect.gen(function* () {
      const startedAt = yield* Clock.currentTimeMillis;
      yield* Effect.sync(() => observePosixOwnershipLedger({ ...input, maxProcesses: 64 })).pipe(
        Effect.exit,
      );
      const targetInterval = input.frontier.size <= 32 ? 25 : input.frontier.size <= 128 ? 50 : 100;
      const completedAt = yield* Clock.currentTimeMillis;
      yield* Effect.sleep(`${Math.max(5, targetInterval - (completedAt - startedAt))} millis`);
    }),
  ).pipe(withWallClock);
}

function samePosixProcessIdentity(
  expected: AcpPosixProcessIdentity,
  observed: AcpPosixProcessIdentity | undefined,
): boolean {
  return (
    observed !== undefined &&
    observed.pid === expected.pid &&
    observed.startTime === expected.startTime
  );
}

export interface AcpOwnedPosixProcess extends AcpPosixProcessIdentity {
  readonly parentExecutable: string | undefined;
  readonly parentStartTime: string;
}

function processIdentityKey(process: AcpPosixProcessIdentity): string {
  return `${process.pid}:${process.startTime}`;
}

function processDepth(
  process: AcpPosixProcessIdentity,
  ledgerByPid: ReadonlyMap<number, AcpOwnedPosixProcess>,
): number {
  let depth = 0;
  let current = process;
  const seen = new Set<number>();
  while (!seen.has(current.pid)) {
    seen.add(current.pid);
    const parent = ledgerByPid.get(current.ppid);
    if (parent === undefined) break;
    depth += 1;
    current = parent;
  }
  return depth;
}

function capturePosixOwnershipLedger(input: {
  readonly controller: AcpPosixProcessTreeController;
  readonly ledger: Map<string, AcpOwnedPosixProcess>;
  readonly root?: AcpPosixOwnershipRoot;
  readonly rootPid: number;
  readonly table?: ReadonlyArray<AcpPosixProcessIdentity>;
}): ReadonlyArray<AcpPosixProcessIdentity> {
  let table: ReadonlyArray<AcpPosixProcessIdentity>;
  if (input.table === undefined) {
    try {
      table = input.controller.snapshot();
    } catch (cause) {
      throw new AcpProcessGroupTerminationError({
        cause,
        detail: `Failed to snapshot ACP process tree ${input.rootPid}`,
      });
    }
  } else {
    table = input.table;
  }
  const byPid = new Map(table.map((process) => [process.pid, process]));
  let rootIdentity: AcpPosixProcessIdentity | undefined =
    input.root?.value ??
    [...input.ledger.values()].find((process) => process.pid === input.rootPid);
  if (rootIdentity === undefined) {
    rootIdentity = byPid.get(input.rootPid);
    if (rootIdentity === undefined) {
      throw new AcpProcessGroupTerminationError({
        detail: `ACP process ${input.rootPid} exited before its ownership ledger was captured`,
      });
    }
    const ownedRoot = {
      ...rootIdentity,
      parentExecutable: byPid.get(rootIdentity.ppid)?.executable,
      parentStartTime: byPid.get(rootIdentity.ppid)?.startTime ?? "",
    };
    input.ledger.set(processIdentityKey(rootIdentity), ownedRoot);
    if (input.root !== undefined) input.root.value = ownedRoot;
  }
  // Expire stale identities to allow PID reuse; retain the root reservation for finalizer retries.
  for (const [key, owned] of input.ledger.entries()) {
    if (owned.pid === input.rootPid) continue;
    const live = byPid.get(owned.pid);
    if (live === undefined || !samePosixProcessIdentity(owned, live)) {
      input.ledger.delete(key);
    }
  }
  const children = new Map<number, Array<AcpPosixProcessIdentity>>();
  const retainedByPid = new Map(
    [...input.ledger.values()]
      .filter((owned) => samePosixProcessIdentity(owned, byPid.get(owned.pid)))
      .map((owned) => [owned.pid, owned]),
  );
  for (const process of table) {
    const siblings = children.get(process.ppid) ?? [];
    siblings.push(process);
    children.set(process.ppid, siblings);
  }
  const pending = [...input.ledger.values()].filter((owned) =>
    samePosixProcessIdentity(owned, byPid.get(owned.pid)),
  );
  const visited = new Set<number>();
  while (pending.length > 0) {
    const parent = pending.shift();
    if (parent === undefined || visited.has(parent.pid)) continue;
    visited.add(parent.pid);
    const observedParent = byPid.get(parent.pid);
    if (!samePosixProcessIdentity(parent, observedParent)) continue;
    const refreshedParent = { ...parent, ...observedParent };
    input.ledger.set(processIdentityKey(parent), refreshedParent);
    for (const process of children.get(refreshedParent.pid) ?? []) {
      const reservedPid = retainedByPid.get(process.pid);
      if (reservedPid !== undefined && !samePosixProcessIdentity(reservedPid, process)) continue;
      const owned =
        reservedPid === undefined
          ? {
              ...process,
              parentExecutable: refreshedParent.executable,
              parentStartTime: refreshedParent.startTime,
            }
          : { ...reservedPid, ...process };
      input.ledger.set(processIdentityKey(process), owned);
      retainedByPid.set(process.pid, owned);
      pending.push(owned);
    }
  }
  return table;
}

export function terminatePosixOwnedProcessTree(input: {
  readonly controller: AcpPosixProcessTreeController;
  readonly discoveryPasses?: number;
  readonly grace?: Duration.Input;
  readonly ledger?: Map<string, AcpOwnedPosixProcess>;
  readonly root?: AcpPosixOwnershipRoot;
  readonly rootPid: number;
}): Effect.Effect<void, AcpProcessGroupTerminationError> {
  // Parent-chain discovery misses early double-forks; only pre-exec cgroups guarantee ownership.
  const ledger = input.ledger ?? new Map<string, AcpOwnedPosixProcess>();

  const fail = (detail: string, cause?: unknown) =>
    new AcpProcessGroupTerminationError({ detail, ...(cause === undefined ? {} : { cause }) });
  const snapshot = () => {
    try {
      return input.controller.snapshot();
    } catch (cause) {
      throw fail(`Failed to snapshot ACP process tree ${input.rootPid}`, cause);
    }
  };
  const discover = (table: ReadonlyArray<AcpPosixProcessIdentity>) =>
    capturePosixOwnershipLedger({
      controller: input.controller,
      ledger,
      ...(input.root === undefined ? {} : { root: input.root }),
      rootPid: input.rootPid,
      table,
    });
  const signalPhase = (signal: NodeJS.Signals, includeRoot: boolean) => {
    const table = snapshot();
    discover(table);
    const byPid = new Map(table.map((entry) => [entry.pid, entry]));
    const current = input.controller.identity(process.pid);
    if (current === undefined) throw fail("Cannot identify the current T3 process group");
    const ledgerByPid = new Map(
      [...ledger.values()].map((process) => [process.pid, process] as const),
    );
    // Keyed by object: a queued candidate can predate a reparent recorded for its pid.
    const depths = new Map<AcpPosixProcessIdentity, number>();
    const depthOf = (candidate: AcpPosixProcessIdentity) => {
      let depth = depths.get(candidate);
      if (depth === undefined) {
        depth = processDepth(candidate, ledgerByPid);
        depths.set(candidate, depth);
      }
      return depth;
    };
    const sortPending = () => pending.sort((left, right) => depthOf(right) - depthOf(left));
    const pending = [...ledger.values()].filter(
      (candidate) =>
        (includeRoot || candidate.pid !== input.rootPid) &&
        samePosixProcessIdentity(candidate, byPid.get(candidate.pid)),
    );
    sortPending();
    const retainedByPid = new Map(
      [...ledger.values()]
        .filter((owned) => samePosixProcessIdentity(owned, byPid.get(owned.pid)))
        .map((owned) => [owned.pid, owned]),
    );
    const signalled = new Set<number>();
    while (pending.length > 0) {
      const candidate = pending.shift();
      if (candidate === undefined || signalled.has(candidate.pid)) continue;
      const observed = input.controller.identity(candidate.pid);
      if (
        candidate.pid <= 1 ||
        candidate.pid === process.pid ||
        observed === undefined ||
        observed.pgid === current.pgid ||
        observed.sid === current.sid ||
        !samePosixProcessIdentity(candidate, observed)
      ) {
        continue;
      }
      let resort = false;
      for (const child of input.controller.childrenOf(candidate.pid)) {
        if (child.ppid !== candidate.pid) continue;
        const reservedPid = retainedByPid.get(child.pid);
        if (reservedPid !== undefined && !samePosixProcessIdentity(reservedPid, child)) continue;
        const owned =
          reservedPid === undefined
            ? {
                ...child,
                parentExecutable: observed.executable,
                parentStartTime: observed.startTime,
              }
            : { ...reservedPid, ...child };
        if (ledgerByPid.get(child.pid)?.ppid !== owned.ppid) {
          depths.clear();
          resort = true;
        }
        ledger.set(processIdentityKey(child), owned);
        ledgerByPid.set(child.pid, owned);
        retainedByPid.set(child.pid, owned);
        // Signal newly discovered children in this same pass (fork-during-kill).
        if (
          (includeRoot || child.pid !== input.rootPid) &&
          !signalled.has(child.pid) &&
          samePosixProcessIdentity(owned, input.controller.identity(child.pid))
        ) {
          pending.push(owned);
          resort = true;
        }
      }
      if (resort) sortPending();
      try {
        // Node lacks pidfd_send_signal, so starttime checks still leave a read-to-kill race.
        input.controller.signalProcess(candidate.pid, signal);
        signalled.add(candidate.pid);
      } catch (cause) {
        if (samePosixProcessIdentity(candidate, input.controller.identity(candidate.pid))) {
          throw fail(`Failed to signal ACP process ${candidate.pid}`, cause);
        }
      }
    }
  };

  return Effect.gen(function* () {
    const passes = Math.max(2, Math.min(input.discoveryPasses ?? 4, 8));
    for (let pass = 0; pass < passes; pass += 1) {
      yield* Effect.try({
        try: () => signalPhase("SIGTERM", false),
        catch: (cause) => cause as AcpProcessGroupTerminationError,
      });
      yield* Effect.sleep("10 millis");
    }
    yield* Effect.try({
      try: () => signalPhase("SIGTERM", true),
      catch: (cause) => cause as AcpProcessGroupTerminationError,
    });
    const grace = input.grace ?? "1 second";
    if (grace !== 0) yield* Effect.sleep(grace);
    for (let pass = 0; pass < passes; pass += 1) {
      yield* Effect.try({
        try: () => signalPhase("SIGKILL", true),
        catch: (cause) => cause as AcpProcessGroupTerminationError,
      });
      yield* Effect.sleep("10 millis");
    }
    const finalTable = snapshot();
    discover(finalTable);
    const survivors = new Map(finalTable.map((entry) => [entry.pid, entry]));
    const residual = [...ledger.values()].filter((owned) => {
      const observed = survivors.get(owned.pid);
      if (!samePosixProcessIdentity(owned, observed) || observed === undefined) {
        return false;
      }
      return !posixProcessIsZombie(observed);
    });
    if (residual.length > 0) {
      return yield* fail(
        `ACP process tree ${input.rootPid} retained owned processes: ${residual.map((entry) => entry.pid).join(", ")}`,
      );
    }
  }).pipe(withWallClock);
}

function windowsTaskkillResultIsSuccess(exitCode: number, _output?: string): boolean {
  return exitCode === 0;
}

const terminateWindowsProcessTreeWithTaskkill = (
  pid: number,
): Effect.Effect<void, AcpProcessGroupTerminationError, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const taskkill = yield* spawner.spawn(
        ChildProcess.make(windowsSystem32Path(yield* HostProcess.Environment, "taskkill.exe"), [
          "/PID",
          String(pid),
          "/T",
          "/F",
        ]),
      );
      const outputFiber = yield* Stream.decodeText(taskkill.all).pipe(
        Stream.mkString,
        Effect.forkScoped,
      );
      const exitCode = Number(yield* taskkill.exitCode);
      const output = yield* Fiber.join(outputFiber);
      // A missing leader cannot prove that inherited descendants exited.
      if (windowsTaskkillResultIsSuccess(exitCode, output)) return;
      const trimmedOutput = output.trim();
      return yield* new AcpProcessGroupTerminationError({
        detail: `taskkill exited ${exitCode} for ACP process tree ${pid}`,
        pid,
        exitCode,
        ...(trimmedOutput.length === 0
          ? {}
          : { cause: trimmedOutput.length > 500 ? trimmedOutput.slice(0, 500) : trimmedOutput }),
      });
    }),
  ).pipe(
    Effect.mapError((cause) =>
      isAcpProcessGroupTerminationError(cause)
        ? cause
        : new AcpProcessGroupTerminationError({
            cause,
            detail: `Failed to run taskkill for ACP process tree ${pid}`,
            pid,
          }),
    ),
  );

export function selectAcpAgentAuthMethod(
  authMethods: ReadonlyArray<EffectAcpSchema.AuthMethod> | undefined,
  preferredMethodId?: string,
): EffectAcpSchema.AuthMethod | undefined {
  const preferred = preferredMethodId?.trim();
  if (preferred) {
    return authMethods?.find((method) => method.id === preferred);
  }
  return authMethods?.find((method) => method.type === undefined || method.type === "agent");
}

function isAcpAuthenticationRequired(error: EffectAcpErrors.AcpError): boolean {
  return error._tag === "AcpRequestError" && error.code === -32000;
}

export const acceptsHttpMcpServers = (
  initializeResult: EffectAcpSchema.InitializeResponse,
  acceptsUnadvertisedHttpMcp?: boolean,
): boolean =>
  initializeResult.agentCapabilities?.mcpCapabilities?.http === true ||
  acceptsUnadvertisedHttpMcp === true;

export interface AcpSessionRuntimeStartResult {
  readonly sessionId: string;
  readonly initializeResult: EffectAcpSchema.InitializeResponse;
  readonly sessionSetupResult:
    | EffectAcpSchema.ForkSessionResponse
    | EffectAcpSchema.LoadSessionResponse
    | EffectAcpSchema.NewSessionResponse
    | EffectAcpSchema.ResumeSessionResponse;
  readonly modelConfigId: string | undefined;
  readonly acceptsHttpMcpServers?: boolean;
}

export interface AcpSessionActivationOptions {
  readonly mcpServers?: ReadonlyArray<EffectAcpSchema.McpServer>;
  readonly acpMcpServers?: ReadonlyArray<EffectAcpSchema.McpServer>;
  readonly httpMcpServers?: ReadonlyArray<EffectAcpSchema.McpServer>;
}

export interface AcpForkSideSessionOptions extends AcpSessionActivationOptions {
  readonly onSessionUpdate?: (
    notification: EffectAcpSchema.SessionNotification,
  ) => Effect.Effect<void>;
  readonly onToolRequest?: (method: string) => Effect.Effect<void>;
  /** Runs inside the acquire/release cleanup boundary after `session/close` (and `session/delete`). */
  readonly onAfterClose?: (sessionId: string) => Effect.Effect<void>;
}

export interface AcpSideSession {
  readonly sessionId: string;
  readonly sessionSetupResult: EffectAcpSchema.ForkSessionResponse;
  readonly setMode: (modeId: string) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly setConfigOption: (
    configId: string,
    value: string | boolean,
  ) => Effect.Effect<EffectAcpSchema.SetSessionConfigOptionResponse, EffectAcpErrors.AcpError>;
  readonly prompt: (
    payload: Omit<EffectAcpSchema.PromptRequest, "sessionId">,
  ) => Effect.Effect<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>;
  readonly cancel: Effect.Effect<void, EffectAcpErrors.AcpError>;
}

export class AcpSessionRuntime extends Context.Service<
  AcpSessionRuntime,
  {
    readonly handleRequestPermission: EffectAcpClient.AcpClient["Service"]["handleRequestPermission"];
    readonly handleElicitation: EffectAcpClient.AcpClient["Service"]["handleElicitation"];
    readonly handleMcpConnect: EffectAcpClient.AcpClient["Service"]["handleMcpConnect"];
    readonly handleMcpMessage: EffectAcpClient.AcpClient["Service"]["handleMcpMessage"];
    readonly handleMcpDisconnect: EffectAcpClient.AcpClient["Service"]["handleMcpDisconnect"];
    readonly handleMcpNotification: EffectAcpClient.AcpClient["Service"]["handleMcpNotification"];
    readonly handleReadTextFile: EffectAcpClient.AcpClient["Service"]["handleReadTextFile"];
    readonly handleWriteTextFile: EffectAcpClient.AcpClient["Service"]["handleWriteTextFile"];
    readonly handleCreateTerminal: EffectAcpClient.AcpClient["Service"]["handleCreateTerminal"];
    readonly handleTerminalOutput: EffectAcpClient.AcpClient["Service"]["handleTerminalOutput"];
    readonly handleTerminalWaitForExit: EffectAcpClient.AcpClient["Service"]["handleTerminalWaitForExit"];
    readonly handleTerminalKill: EffectAcpClient.AcpClient["Service"]["handleTerminalKill"];
    readonly handleTerminalRelease: EffectAcpClient.AcpClient["Service"]["handleTerminalRelease"];
    readonly handleSessionUpdate: EffectAcpClient.AcpClient["Service"]["handleSessionUpdate"];
    readonly handleElicitationComplete: EffectAcpClient.AcpClient["Service"]["handleElicitationComplete"];
    readonly handleUnknownExtRequest: EffectAcpClient.AcpClient["Service"]["handleUnknownExtRequest"];
    readonly handleUnknownExtNotification: EffectAcpClient.AcpClient["Service"]["handleUnknownExtNotification"];
    readonly handleExtRequest: EffectAcpClient.AcpClient["Service"]["handleExtRequest"];
    readonly handleExtNotification: EffectAcpClient.AcpClient["Service"]["handleExtNotification"];
    /** Reads capabilities without authentication, session creation, or MCP startup. */
    readonly initialize: () => Effect.Effect<
      EffectAcpSchema.InitializeResponse,
      EffectAcpErrors.AcpError
    >;
    readonly authenticate?: (methodId: string) => Effect.Effect<void, EffectAcpErrors.AcpError>;
    readonly start: () => Effect.Effect<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError>;
    readonly getEvents: () => Stream.Stream<AcpSessionRuntimeEvent, never>;
    readonly drainEvents: Effect.Effect<void>;
    readonly getModeState: Effect.Effect<AcpSessionModeState | undefined>;
    readonly getConfigOptions: Effect.Effect<ReadonlyArray<EffectAcpSchema.SessionConfigOption>>;
    /** The current configuration options, then each later change. */
    readonly configOptionChanges: Stream.Stream<ReadonlyArray<EffectAcpSchema.SessionConfigOption>>;
    /** Opens another session on the running connection; the agent process stays up. */
    readonly newSession: (
      options?: AcpSessionActivationOptions,
    ) => Effect.Effect<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError>;
    readonly loadSession: (
      sessionId: string,
      options?: AcpSessionActivationOptions,
    ) => Effect.Effect<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError>;
    readonly resumeSession: (
      sessionId: string,
      options?: AcpSessionActivationOptions,
    ) => Effect.Effect<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError>;
    readonly forkSession: (
      sessionId: string,
      options?: AcpSessionActivationOptions,
      meta?: NonNullable<EffectAcpSchema.ForkSessionRequest["_meta"]>,
    ) => Effect.Effect<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError>;
    /**
     * Forks a throwaway side session on the same connection without adopting it as the active
     * session. Updates and tool requests for the forked session stay isolated from the main
     * session, and closing the scope cancels any in-flight prompt and closes the fork.
     */
    readonly forkSideSession?: (
      sessionId: string,
      options?: AcpForkSideSessionOptions,
    ) => Effect.Effect<AcpSideSession, EffectAcpErrors.AcpError, Scope.Scope>;
    readonly listSessions: (
      cursor?: string,
    ) => Effect.Effect<EffectAcpSchema.ListSessionsResponse, EffectAcpErrors.AcpError>;
    readonly closeSession: (
      sessionId?: string,
    ) => Effect.Effect<EffectAcpSchema.CloseSessionResponse, EffectAcpErrors.AcpError>;
    readonly deleteSession: (
      sessionId: string,
    ) => Effect.Effect<EffectAcpSchema.DeleteSessionResponse, EffectAcpErrors.AcpError>;
    readonly listProviders: Effect.Effect<
      EffectAcpSchema.ListProvidersResponse,
      EffectAcpErrors.AcpError
    >;
    readonly setProvider: (
      provider: EffectAcpSchema.SetProviderRequest,
    ) => Effect.Effect<EffectAcpSchema.SetProviderResponse, EffectAcpErrors.AcpError>;
    readonly disableProvider: (
      providerId: string,
    ) => Effect.Effect<EffectAcpSchema.DisableProviderResponse, EffectAcpErrors.AcpError>;
    readonly logout: Effect.Effect<EffectAcpSchema.LogoutResponse, EffectAcpErrors.AcpError>;
    /**
     * options.dispatched settles when cancel can target this prompt. options.released lets the
     * next prompt go out while this one's response is still held; it still resolves this call.
     */
    readonly prompt: (
      payload: Omit<EffectAcpSchema.PromptRequest, "sessionId">,
      options?: {
        readonly dispatched?: Deferred.Deferred<void>;
        readonly released?: Deferred.Deferred<void>;
      },
    ) => Effect.Effect<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>;
    readonly cancel: Effect.Effect<void, EffectAcpErrors.AcpError>;
    readonly terminateProcessGroup?: Effect.Effect<void, AcpProcessGroupTerminationError>;
    readonly setMode: (
      modeId: string,
    ) => Effect.Effect<EffectAcpSchema.SetSessionModeResponse, EffectAcpErrors.AcpError>;
    readonly setSessionModel: (
      modelId: string,
      meta?: EffectAcpSchema.SetSessionModelRequest["_meta"],
    ) => Effect.Effect<EffectAcpSchema.SetSessionModelResponse, EffectAcpErrors.AcpError>;
    /**
     * Writes a session configuration option. A select value the option does
     * not list is refused unless `allowUnlistedValue` is set, for agents that
     * take any value and judge it themselves (a custom model id the agent
     * does not list).
     */
    readonly setConfigOption: (
      configId: string,
      value: string | boolean,
      options?: {
        readonly allowUnlistedValue?: boolean;
        /** Sends the write even when the cached value already matches it. */
        readonly resendCurrentValue?: boolean;
      },
    ) => Effect.Effect<EffectAcpSchema.SetSessionConfigOptionResponse, EffectAcpErrors.AcpError>;
    readonly setModel: (model: string) => Effect.Effect<void, EffectAcpErrors.AcpError>;
    readonly request: (
      method: string,
      payload: unknown,
    ) => Effect.Effect<unknown, EffectAcpErrors.AcpError>;
    readonly notify: (
      method: string,
      payload: unknown,
    ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  }
>()("@t3tools/provider-acp/server/AcpSessionRuntime") {}

interface AcpStartedState extends AcpSessionRuntimeStartResult {}

type AcpStartState =
  | { readonly _tag: "NotStarted" }
  | {
      readonly _tag: "Starting";
      readonly deferred: Deferred.Deferred<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError>;
    }
  | { readonly _tag: "Started"; readonly result: AcpStartedState };

type AcpInitializeState =
  | { readonly _tag: "NotStarted" }
  | {
      readonly _tag: "Starting";
      readonly deferred: Deferred.Deferred<
        EffectAcpSchema.InitializeResponse,
        EffectAcpErrors.AcpError
      >;
    }
  | { readonly _tag: "Started"; readonly result: EffectAcpSchema.InitializeResponse };

interface AcpAssistantSegmentState {
  readonly nextSegmentIndex: number;
  readonly activeItemId?: string;
}

interface EnsureActiveAssistantSegmentResult {
  readonly itemId: string;
  readonly startedEvent?: Extract<AcpParsedSessionEvent, { readonly _tag: "AssistantItemStarted" }>;
}

interface AcpActivePrompt {
  readonly sessionId: string;
  readonly fiber: Fiber.Fiber<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>;
  readonly completed: Deferred.Deferred<void>;
  /** Settles once the prompt is queued to the agent, or its call has ended without that. */
  readonly queued: Deferred.Deferred<void>;
}

// A fiber stopped before its call began never settles queued, so its end counts too.
const awaitPromptQueued = (prompt: AcpActivePrompt) =>
  Effect.raceFirst(Deferred.await(prompt.queued), Fiber.await(prompt.fiber).pipe(Effect.asVoid));

export const make = Effect.fn("AcpSessionRuntime.make")(function* (
  options: AcpSessionRuntimeOptions,
): Effect.fn.Return<
  AcpSessionRuntime["Service"],
  EffectAcpErrors.AcpError,
  ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
> {
  const random = yield* SecureRandom.SecureRandom;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const hostPlatform = yield* HostProcess.Platform;
  const runtimeScope = yield* Scope.fork(yield* Scope.Scope);
  const eventQueue = yield* Queue.unbounded<AcpSessionRuntimeEvent>();
  const modeStateRef = yield* Ref.make<AcpSessionModeState | undefined>(undefined);
  const toolCallsRef = yield* Ref.make(new Map<string, AcpToolCallTrackedState>());
  const shownToolCallIds = new Set<string>();
  const assistantItemRuntimeId = yield* random.uuidV4().pipe(
    Effect.mapError(
      (cause) =>
        new EffectAcpErrors.AcpTransportError({
          detail: "Failed to generate an ACP assistant item runtime identifier.",
          cause,
        }),
    ),
  );
  const assistantSegmentRef = yield* Ref.make<AcpAssistantSegmentState>({ nextSegmentIndex: 0 });
  const configOptionsRef = yield* SubscriptionRef.make(sessionConfigOptionsFromSetup(undefined));
  const initializeStateRef = yield* Ref.make<AcpInitializeState>({ _tag: "NotStarted" });
  const startStateRef = yield* Ref.make<AcpStartState>({ _tag: "NotStarted" });
  const startupMetadataRef = yield* Ref.make<ReadonlyArray<EffectAcpSchema.SessionNotification>>(
    [],
  );
  const notificationSemaphore = yield* Semaphore.make(1);
  const terminationErrorRef = yield* Ref.make<Option.Option<EffectAcpErrors.AcpError>>(
    Option.none(),
  );
  const stoppingRef = yield* Ref.make(false);
  const terminationRecorded = yield* Deferred.make<void>();
  const stderrFailure = yield* Deferred.make<never, EffectAcpErrors.AcpError>();
  const stderrTailRef = yield* Ref.make("");
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const stderrDrained = yield* Deferred.make<void>();
  const runtimeClosed = yield* Deferred.make<void>();
  const promptSerializationSemaphore = yield* Semaphore.make(1);
  const sessionLoadSemaphore = yield* Semaphore.make(1);
  const promptDispatchSemaphore = yield* Semaphore.make(1);
  const inFlightPromptsRef = yield* Ref.make<ReadonlySet<AcpActivePrompt>>(new Set());
  const removeInFlightPrompt = (prompt: AcpActivePrompt) =>
    Ref.update(inFlightPromptsRef, (current) => {
      if (!current.has(prompt)) return current;
      const next = new Set(current);
      next.delete(prompt);
      return next;
    });
  const hasInFlightPromptForSession = (
    prompts: ReadonlySet<AcpActivePrompt>,
    sessionId: string,
  ) => {
    for (const prompt of prompts) {
      if (prompt.sessionId === sessionId) return true;
    }
    return false;
  };
  const assistantUpdatesOpenRef = yield* Ref.make(true);
  const sessionLoadGateRef = yield* Ref.make<Option.Option<SessionLoadGate>>(Option.none());
  // When replay idle makes a loaded session usable first, the agent's real
  // session/load response is still pending; it is adopted once it arrives.
  const lateSessionLoadRef = yield* Ref.make<
    Option.Option<{
      readonly payload: EffectAcpSchema.LoadSessionRequest;
      readonly provisional: EffectAcpSchema.LoadSessionResponse;
      readonly response: Fiber.Fiber<
        Option.Option<EffectAcpSchema.LoadSessionResponse>,
        EffectAcpErrors.AcpError
      >;
    }>
  >(Option.none());
  // Counts mode, config, and model writes sent to the agent and the mode and
  // config notifications it sent back. A late session/load response predates
  // all of them, even a write still pending or a notification that left the
  // mode state unchanged.
  const sessionChangeCountRef = yield* Ref.make(0);

  const ensureConnected = Effect.gen(function* () {
    const error = yield* Ref.get(terminationErrorRef);
    if (Option.isSome(error)) {
      return yield* error.value;
    }
    if (yield* Ref.get(stoppingRef)) {
      return yield* new EffectAcpErrors.AcpTransportError({
        detail: "The ACP session runtime is closed.",
        cause: undefined,
      });
    }
  });

  const enrichProcessExitWithStderr = (
    error: EffectAcpErrors.AcpError,
  ): Effect.Effect<EffectAcpErrors.AcpError> =>
    error._tag !== "AcpProcessExitedError" || (error.stderr?.trim().length ?? 0) > 0
      ? Effect.succeed(error)
      : Deferred.await(stderrDrained).pipe(
          Effect.timeout("250 millis"),
          Effect.ignore,
          Effect.andThen(Ref.get(stderrTailRef)),
          Effect.map((tail) => {
            const stderr = sanitizeAcpStderrExcerpt(tail, homeDirectory);
            return stderr.length === 0
              ? error
              : new EffectAcpErrors.AcpProcessExitedError({
                  ...(error.code !== undefined ? { code: error.code } : {}),
                  ...(error.signal !== undefined ? { signal: error.signal } : {}),
                  ...(error.pid !== undefined ? { pid: error.pid } : {}),
                  stderr,
                  ...(error.cause !== undefined ? { cause: error.cause } : {}),
                });
          }),
        );

  const recordTermination = Effect.fn("AcpSessionRuntime.recordTermination")(function* (
    error: EffectAcpErrors.AcpError,
  ) {
    if (yield* Ref.get(stoppingRef)) {
      return;
    }
    const enriched = yield* enrichProcessExitWithStderr(error);
    const firstTermination = yield* Ref.modify(terminationErrorRef, (current) =>
      Option.isSome(current)
        ? ([false, current] as const)
        : ([true, Option.some(enriched)] as const),
    );
    if (!firstTermination) {
      return yield* Deferred.await(terminationRecorded);
    }
    yield* Effect.gen(function* () {
      yield* closeActiveAssistantSegment({ queue: eventQueue, assistantSegmentRef });
      yield* Queue.offer(eventQueue, { _tag: "ConnectionTerminated", error: enriched });
      yield* options.onTermination?.(enriched) ?? Effect.void;
    }).pipe(Effect.ensuring(Deferred.succeed(terminationRecorded, undefined)));
  });

  const logRequest = (event: AcpSessionRequestLogEvent) =>
    options.requestLogger ? options.requestLogger(event) : Effect.void;

  const runLoggedSessionWrite = <A>(
    method: string,
    payload: unknown,
    effect: Effect.Effect<A, EffectAcpErrors.AcpError>,
  ): Effect.Effect<A, EffectAcpErrors.AcpError> =>
    Ref.update(sessionChangeCountRef, (count) => count + 1).pipe(
      Effect.andThen(runLoggedRequest(method, payload, effect)),
    );

  const withStartupTimeout = <A>(
    method: string,
    effect: Effect.Effect<A, EffectAcpErrors.AcpError>,
  ): Effect.Effect<A, EffectAcpErrors.AcpError> =>
    effect.pipe(
      Effect.timeoutOrElse({
        duration: startupRequestTimeout,
        orElse: () =>
          Effect.fail(
            new EffectAcpErrors.AcpTransportError({
              operation: "call-rpc",
              method,
              detail: `${method} timed out waiting for RPC response`,
              cause: undefined,
            }),
          ),
      }),
    );

  const runLoggedRequest = <A>(
    method: string,
    payload: unknown,
    effect: Effect.Effect<A, EffectAcpErrors.AcpError>,
  ): Effect.Effect<A, EffectAcpErrors.AcpError> =>
    logRequest({ method, payload, status: "started" }).pipe(
      Effect.flatMap(() =>
        (options.onStderr ? Effect.raceFirst(effect, Deferred.await(stderrFailure)) : effect).pipe(
          // Termination closes the runtime scope, and the RPC client interrupts pending requests
          // when that close beats its delivery of the termination error.
          Effect.catchCauseIf(Cause.hasInterruptsOnly, (cause) =>
            Ref.get(terminationErrorRef).pipe(
              Effect.flatMap(
                Option.match({ onNone: () => Effect.failCause(cause), onSome: Effect.fail }),
              ),
            ),
          ),
          Effect.catch((error) =>
            enrichProcessExitWithStderr(error).pipe(Effect.flatMap(Effect.fail)),
          ),
          Effect.tap((result) =>
            logRequest({
              method,
              payload,
              status: "succeeded",
              result,
            }),
          ),
          Effect.onError((cause) =>
            logRequest({
              method,
              payload,
              status: "failed",
              cause,
            }),
          ),
        ),
      ),
    );

  const spawnCommand =
    options.spawn.shell === false
      ? { command: options.spawn.command, args: options.spawn.args, shell: false }
      : yield* resolveSpawnCommand(options.spawn.command, options.spawn.args, {
          ...(options.spawn.env ? { env: options.spawn.env } : {}),
          extendEnv: spawnExtendsEnv(options.spawn),
        });
  const commandLookupEnv = spawnExtendsEnv(options.spawn)
    ? { ...process.env, ...options.spawn.env }
    : (options.spawn.env ?? {});
  const linuxCgroupLease =
    options.ownDescendantProcessGroups === true && options.processGroupPlatform === "linux"
      ? yield* Effect.sync(() => {
          try {
            if (options.linuxCgroupController === null) return undefined;
            return (options.linuxCgroupController ?? makeLinuxCgroupController()).create();
          } catch {
            return undefined;
          }
        })
      : undefined;
  // This is lifecycle containment for inherited provider work. It is not a
  // security boundary against a provider that can modify its delegated cgroup.
  if (linuxCgroupLease !== undefined) {
    yield* Scope.addFinalizer(
      runtimeScope,
      Effect.uninterruptible(terminateLinuxCgroupLease(linuxCgroupLease)).pipe(
        Effect.ignoreCause({ log: true }),
      ),
    );
  }
  let containedTargetCommand = spawnCommand.command;
  if (linuxCgroupLease !== undefined && !NodePath.isAbsolute(spawnCommand.command)) {
    const resolved = resolveLinuxCgroupTargetCommand(
      spawnCommand.command,
      options.spawn.cwd ?? options.cwd,
      commandLookupEnv,
    );
    if (resolved === undefined) {
      return yield* new EffectAcpErrors.AcpSpawnError({
        command: options.spawn.command,
        cause: new Error("Contained ACP command was not found on PATH"),
      });
    }
    containedTargetCommand = resolved;
  }
  const agentScope = yield* AgentScope;
  const scopedLaunch =
    linuxCgroupLease !== undefined
      ? undefined
      : yield* agentScope.wrap({
          command: spawnCommand.command,
          args: spawnCommand.args,
          name: "acp",
          threadId: yield* AgentScopeThreadId,
          env: commandLookupEnv,
        });
  // A shell launch (a Windows .cmd) keeps its command line; its scope can only hold it once it runs.
  const scopedSpawnCommand =
    scopedLaunch === undefined || spawnCommand.shell
      ? spawnCommand
      : { ...scopedLaunch, shell: false };
  // Finalizers run in reverse order: reap detached work after terminating the agent.
  const scopeUnit = scopedLaunch?.unit;
  const stopScope =
    scopeUnit === undefined ? Effect.void : yield* Effect.cached(agentScope.stop(scopeUnit));
  yield* Scope.addFinalizer(runtimeScope, stopScope);
  const containedSpawnCommand =
    linuxCgroupLease === undefined
      ? scopedSpawnCommand
      : {
          ...wrapCommandForLinuxCgroup(linuxCgroupLease, containedTargetCommand, spawnCommand.args),
          shell: false,
        };
  const spawnEnvironment =
    linuxCgroupLease === undefined
      ? options.spawn.env
      : {
          ...options.spawn.env,
          ELECTRON_RUN_AS_NODE: "1",
          T3_ACP_CGROUP_WRAPPER: "1",
        };
  const child = yield* spawner
    .spawn(
      ChildProcess.make(containedSpawnCommand.command, containedSpawnCommand.args, {
        ...(options.spawn.cwd ? { cwd: options.spawn.cwd } : {}),
        ...(spawnEnvironment ? { env: spawnEnvironment } : {}),
        extendEnv: spawnExtendsEnv(options.spawn),
        // Windows `detached` gives the child its own console, which breaks stdio pipes through
        // `.cmd` shims; taskkill /T cleans up the tree there without it.
        ...(options.ownDetachedProcessGroup === undefined
          ? {}
          : { detached: options.ownDetachedProcessGroup && hostPlatform !== "win32" }),
        shell: containedSpawnCommand.shell,
        // Without it, closing the runtime waits forever on an agent that ignores SIGTERM.
        forceKillAfter: "5 seconds",
      }),
    )
    .pipe(
      Effect.provideService(Scope.Scope, runtimeScope),
      Effect.mapError(
        (cause) =>
          new EffectAcpErrors.AcpSpawnError({
            command: options.spawn.command,
            cause,
          }),
      ),
    );

  yield* trackAgentProcess(agentScope, runtimeScope, child.pid, "acp", yield* AgentScopeThreadId);
  // Detached children can keep stdout open, delaying protocol termination.
  if (scopeUnit !== undefined) {
    yield* agentScope.hold(scopeUnit, child.pid);
    yield* child.exitCode.pipe(
      Effect.matchEffect({ onFailure: () => stopScope, onSuccess: () => stopScope }),
      Effect.forkIn(runtimeScope),
    );
  }

  const posixOwnershipLedger = new Map<string, AcpOwnedPosixProcess>();
  const posixOwnershipFrontier = new Map<number, AcpOwnedPosixProcess>();
  const posixOwnershipChildQueues = new Map<number, Array<number>>();
  const posixOwnershipRoot: AcpPosixOwnershipRoot = { value: undefined };
  const posixController =
    options.ownDescendantProcessGroups === true
      ? yield* Effect.try({
          try: () => {
            if (options.posixProcessTreeController !== undefined) {
              return options.posixProcessTreeController;
            }
            if (options.processGroupPlatform === undefined) {
              throw new AcpProcessGroupTerminationError({
                detail: "POSIX ACP descendant ownership requires a supported host platform",
              });
            }
            return makePosixProcessTreeController(options.processGroupPlatform);
          },
          catch: (cause) =>
            new EffectAcpErrors.AcpSpawnError({ command: options.spawn.command, cause }),
        })
      : undefined;
  if (posixController !== undefined) {
    const observeOwnership = () =>
      observePosixOwnershipLedger({
        childQueues: posixOwnershipChildQueues,
        controller: posixController,
        frontier: posixOwnershipFrontier,
        ledger: posixOwnershipLedger,
        root: posixOwnershipRoot,
        rootPid: Number(child.pid),
      });
    yield* Effect.try({
      try: observeOwnership,
      catch: (cause) =>
        new EffectAcpErrors.AcpSpawnError({ command: options.spawn.command, cause }),
    });
    // Cgroup teardown needs only the root identity captured above.
    if (linuxCgroupLease === undefined) {
      yield* observePosixOwnershipLedgerContinuously({
        childQueues: posixOwnershipChildQueues,
        controller: posixController,
        frontier: posixOwnershipFrontier,
        ledger: posixOwnershipLedger,
        root: posixOwnershipRoot,
        rootPid: Number(child.pid),
      }).pipe(Effect.forkIn(runtimeScope));
    }
  }

  const signalOwnedProcessGroup = (signal: NodeJS.Signals) =>
    Effect.try({
      try: () => {
        signalProcessGroup(Number(child.pid), signal);
        return true;
      },
      catch: (cause) =>
        new AcpProcessGroupTerminationError({
          cause,
          detail: `Failed to signal ACP process group ${child.pid} with ${signal}`,
        }),
    }).pipe(
      Effect.catch((error) => {
        const cause = error.cause as NodeJS.ErrnoException | undefined;
        return cause?.code === "ESRCH" ? Effect.succeed(false) : Effect.fail(error);
      }),
    );
  const terminateWindowsProcessTree =
    options.windowsProcessTreeTerminator ??
    ((pid: number) =>
      terminateWindowsProcessTreeWithTaskkill(pid).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ));
  const terminatePosixProcessTree = Effect.fn("AcpSessionRuntime.terminatePosixProcessTree")(
    function* (grace: Duration.Input, platformOverride?: NodeJS.Platform) {
      const platform = platformOverride ?? options.processGroupPlatform;
      if (platform === undefined || platform === "win32") {
        return yield* new AcpProcessGroupTerminationError({
          detail: "POSIX ACP descendant ownership requires a supported host platform",
        });
      }
      const controller = yield* Effect.try({
        try: () => posixController ?? makePosixProcessTreeController(platform),
        catch: (cause) =>
          isAcpProcessGroupTerminationError(cause)
            ? cause
            : new AcpProcessGroupTerminationError({
                cause,
                detail: `Failed to initialize ACP descendant ownership on ${platform}`,
              }),
      });
      yield* terminatePosixOwnedProcessTree({
        controller,
        grace,
        ledger: posixOwnershipLedger,
        root: posixOwnershipRoot,
        rootPid: Number(child.pid),
      });
    },
  );
  const terminateOwnedProcessGroupImpl = Effect.gen(function* () {
    if (options.ownDetachedProcessGroup !== true) return;
    if (options.processGroupPlatform === undefined) {
      return yield* new AcpProcessGroupTerminationError({
        detail: "Detached ACP process-group ownership requires a host platform",
      });
    }
    if (options.processGroupPlatform === "win32") {
      return yield* terminateWindowsProcessTree(Number(child.pid));
    }
    if (linuxCgroupLease !== undefined) {
      if (posixController !== undefined) {
        yield* Effect.sync(() =>
          signalLinuxCgroupRootTerm({
            controller: posixController,
            lease: linuxCgroupLease,
            root: posixOwnershipRoot,
          }),
        );
      }
      const grace = options.processGroupTerminationGrace ?? "1 second";
      if (grace !== 0) yield* Effect.sleep(grace);
      return yield* terminateLinuxCgroupLease(linuxCgroupLease);
    }
    if (options.ownDescendantProcessGroups === true) {
      return yield* terminatePosixProcessTree(options.processGroupTerminationGrace ?? "1 second");
    }
    const groupExisted = yield* signalOwnedProcessGroup("SIGTERM");
    if (!groupExisted) return;
    const grace = options.processGroupTerminationGrace ?? "1 second";
    if (grace !== 0) {
      yield* Effect.sleep(grace);
    }
    yield* signalOwnedProcessGroup("SIGKILL");
  }).pipe(withWallClock);
  const terminateProcessGroup = yield* Effect.cached(
    Effect.uninterruptible(terminateOwnedProcessGroupImpl),
  );
  if (options.ownDetachedProcessGroup === true) {
    const forceTerminateOwnedProcessGroup =
      hostPlatform === "win32"
        ? terminateWindowsProcessTreeWithTaskkill(Number(child.pid)).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          )
        : linuxCgroupLease !== undefined
          ? terminateLinuxCgroupLease(linuxCgroupLease)
          : options.ownDescendantProcessGroups === true
            ? terminatePosixProcessTree(0, hostPlatform)
            : signalOwnedProcessGroup("SIGKILL").pipe(Effect.asVoid);
    yield* Scope.addFinalizer(
      runtimeScope,
      Effect.uninterruptible(forceTerminateOwnedProcessGroup).pipe(
        Effect.ignoreCause({ log: true }),
      ),
    );
  }
  yield* child.stderr.pipe(
    Stream.decodeText(),
    Stream.runForEach((chunk) =>
      Ref.update(stderrTailRef, (current) => appendAcpStderrTail(current, chunk)).pipe(
        Effect.andThen(
          options.onStderr ? options.onStderr(chunk.slice(-maxStderrChunkLength)) : Effect.void,
        ),
        Effect.catch((error) =>
          Effect.gen(function* () {
            yield* recordTermination(error);
            yield* Deferred.fail(stderrFailure, error);
            yield* child.kill({ forceKillAfter: "1 second" }).pipe(Effect.ignore);
          }),
        ),
      ),
    ),
    Effect.ensuring(Deferred.succeed(stderrDrained, undefined)),
    Effect.ignore,
    Effect.forkIn(runtimeScope),
  );

  const acpContext = yield* Layer.build(
    EffectAcpClient.layerChildProcess(child, {
      ...(options.transformStdout ? { transformStdout: options.transformStdout } : {}),
      ...(options.transformSessionUpdate
        ? { transformSessionUpdate: options.transformSessionUpdate }
        : {}),
      ...(options.protocolLogging?.logIncoming !== undefined
        ? { logIncoming: options.protocolLogging.logIncoming }
        : {}),
      ...(options.protocolLogging?.logOutgoing !== undefined
        ? { logOutgoing: options.protocolLogging.logOutgoing }
        : {}),
      ...(options.protocolLogging?.logger ? { logger: options.protocolLogging.logger } : {}),
      ...(options.onIncomingRequest ? { onIncomingRequest: options.onIncomingRequest } : {}),
      onTermination: (error) =>
        recordTermination(error).pipe(
          Effect.ensuring(
            Scope.close(runtimeScope, Exit.fail(error)).pipe(Effect.forkDetach, Effect.asVoid),
          ),
        ),
      ...(options.onOutgoingResponseFailure
        ? { onOutgoingResponseFailure: options.onOutgoingResponseFailure }
        : {}),
      ...(options.onOutgoingResponse ? { onOutgoingResponse: options.onOutgoingResponse } : {}),
      ...(options.onUndecodableNotification
        ? { onUndecodableNotification: options.onUndecodableNotification }
        : {}),
    }),
  ).pipe(Effect.provideService(Scope.Scope, runtimeScope));

  const acp = yield* Effect.service(EffectAcpClient.AcpClient).pipe(Effect.provide(acpContext));

  // Counts applied `config_option_update`s; see setConfigOption.
  const configOptionUpdates = yield* Ref.make(0);
  const MAX_RETIRED_SIDE_SESSIONS = 256;
  const sideSessions = new Map<
    string,
    {
      readonly onSessionUpdate: (
        notification: EffectAcpSchema.SessionNotification,
      ) => Effect.Effect<void>;
      readonly onToolRequest: (method: string) => Effect.Effect<void>;
    }
  >();
  // Keeps closed/failed-close fork IDs isolated so late agent traffic never reaches live handlers.
  const retiredSideSessions = new Set<string>();
  const retireSideSession = (sessionId: string) => {
    sideSessions.delete(sessionId);
    retiredSideSessions.delete(sessionId);
    retiredSideSessions.add(sessionId);
    if (retiredSideSessions.size > MAX_RETIRED_SIDE_SESSIONS) {
      const oldest = retiredSideSessions.values().next().value;
      if (oldest !== undefined) retiredSideSessions.delete(oldest);
    }
  };
  let requestPermissionHandler:
    | Parameters<EffectAcpClient.AcpClient["Service"]["handleRequestPermission"]>[0]
    | undefined;
  let elicitationHandler:
    | Parameters<EffectAcpClient.AcpClient["Service"]["handleElicitation"]>[0]
    | undefined;
  let readTextFileHandler:
    | Parameters<EffectAcpClient.AcpClient["Service"]["handleReadTextFile"]>[0]
    | undefined;
  let writeTextFileHandler:
    | Parameters<EffectAcpClient.AcpClient["Service"]["handleWriteTextFile"]>[0]
    | undefined;
  let createTerminalHandler:
    | Parameters<EffectAcpClient.AcpClient["Service"]["handleCreateTerminal"]>[0]
    | undefined;
  let terminalOutputHandler:
    | Parameters<EffectAcpClient.AcpClient["Service"]["handleTerminalOutput"]>[0]
    | undefined;
  let terminalWaitForExitHandler:
    | Parameters<EffectAcpClient.AcpClient["Service"]["handleTerminalWaitForExit"]>[0]
    | undefined;
  let terminalKillHandler:
    | Parameters<EffectAcpClient.AcpClient["Service"]["handleTerminalKill"]>[0]
    | undefined;
  let terminalReleaseHandler:
    | Parameters<EffectAcpClient.AcpClient["Service"]["handleTerminalRelease"]>[0]
    | undefined;

  const sideSessionToolDisabledError = (method: string) =>
    Effect.fail(
      new EffectAcpErrors.AcpRequestError({
        code: -32601,
        method,
        errorMessage: "Tools are disabled for side sessions.",
      }),
    );

  const rejectSideSessionToolRequest = (
    side: { readonly onToolRequest: (method: string) => Effect.Effect<void> },
    method: string,
  ) => side.onToolRequest(method).pipe(Effect.andThen(sideSessionToolDisabledError(method)));

  yield* acp.handleRequestPermission((request, context) => {
    const side = sideSessions.get(request.sessionId);
    if (side !== undefined) {
      return side
        .onToolRequest("session/request_permission")
        .pipe(Effect.as({ outcome: { outcome: "cancelled" as const } }));
    }
    if (retiredSideSessions.has(request.sessionId)) {
      return Effect.succeed({ outcome: { outcome: "cancelled" as const } });
    }
    if (requestPermissionHandler !== undefined) {
      return requestPermissionHandler(request, context);
    }
    return Effect.fail(
      EffectAcpErrors.AcpRequestError.methodNotFound("session/request_permission"),
    );
  });
  yield* acp.handleElicitation((request, context) => {
    const sideSessionId =
      "sessionId" in request && typeof request.sessionId === "string"
        ? request.sessionId
        : undefined;
    const side = sideSessionId === undefined ? undefined : sideSessions.get(sideSessionId);
    if (side !== undefined) {
      return side
        .onToolRequest("elicitation/create")
        .pipe(Effect.as({ action: "decline" as const }));
    }
    if (sideSessionId !== undefined && retiredSideSessions.has(sideSessionId)) {
      return Effect.succeed({ action: "decline" as const });
    }
    if (elicitationHandler !== undefined) {
      return elicitationHandler(request, context);
    }
    return Effect.fail(EffectAcpErrors.AcpRequestError.methodNotFound("elicitation/create"));
  });
  yield* acp.handleReadTextFile((request, context) => {
    const side = sideSessions.get(request.sessionId);
    if (side !== undefined) return rejectSideSessionToolRequest(side, "fs/read_text_file");
    if (retiredSideSessions.has(request.sessionId)) {
      return sideSessionToolDisabledError("fs/read_text_file");
    }
    if (readTextFileHandler !== undefined) return readTextFileHandler(request, context);
    return Effect.fail(EffectAcpErrors.AcpRequestError.methodNotFound("fs/read_text_file"));
  });
  yield* acp.handleWriteTextFile((request, context) => {
    const side = sideSessions.get(request.sessionId);
    if (side !== undefined) return rejectSideSessionToolRequest(side, "fs/write_text_file");
    if (retiredSideSessions.has(request.sessionId)) {
      return sideSessionToolDisabledError("fs/write_text_file");
    }
    if (writeTextFileHandler !== undefined) return writeTextFileHandler(request, context);
    return Effect.fail(EffectAcpErrors.AcpRequestError.methodNotFound("fs/write_text_file"));
  });
  yield* acp.handleCreateTerminal((request, context) => {
    const side = sideSessions.get(request.sessionId);
    if (side !== undefined) return rejectSideSessionToolRequest(side, "terminal/create");
    if (retiredSideSessions.has(request.sessionId)) {
      return sideSessionToolDisabledError("terminal/create");
    }
    if (createTerminalHandler !== undefined) return createTerminalHandler(request, context);
    return Effect.fail(EffectAcpErrors.AcpRequestError.methodNotFound("terminal/create"));
  });
  yield* acp.handleTerminalOutput((request, context) => {
    const side = sideSessions.get(request.sessionId);
    if (side !== undefined) return rejectSideSessionToolRequest(side, "terminal/output");
    if (retiredSideSessions.has(request.sessionId)) {
      return sideSessionToolDisabledError("terminal/output");
    }
    if (terminalOutputHandler !== undefined) return terminalOutputHandler(request, context);
    return Effect.fail(EffectAcpErrors.AcpRequestError.methodNotFound("terminal/output"));
  });
  yield* acp.handleTerminalWaitForExit((request, context) => {
    const side = sideSessions.get(request.sessionId);
    if (side !== undefined) return rejectSideSessionToolRequest(side, "terminal/wait_for_exit");
    if (retiredSideSessions.has(request.sessionId)) {
      return sideSessionToolDisabledError("terminal/wait_for_exit");
    }
    if (terminalWaitForExitHandler !== undefined)
      return terminalWaitForExitHandler(request, context);
    return Effect.fail(EffectAcpErrors.AcpRequestError.methodNotFound("terminal/wait_for_exit"));
  });
  yield* acp.handleTerminalKill((request, context) => {
    const side = sideSessions.get(request.sessionId);
    if (side !== undefined) return rejectSideSessionToolRequest(side, "terminal/kill");
    if (retiredSideSessions.has(request.sessionId)) {
      return sideSessionToolDisabledError("terminal/kill");
    }
    if (terminalKillHandler !== undefined) return terminalKillHandler(request, context);
    return Effect.fail(EffectAcpErrors.AcpRequestError.methodNotFound("terminal/kill"));
  });
  yield* acp.handleTerminalRelease((request, context) => {
    const side = sideSessions.get(request.sessionId);
    if (side !== undefined) return rejectSideSessionToolRequest(side, "terminal/release");
    if (retiredSideSessions.has(request.sessionId)) {
      return sideSessionToolDisabledError("terminal/release");
    }
    if (terminalReleaseHandler !== undefined) return terminalReleaseHandler(request, context);
    return Effect.fail(EffectAcpErrors.AcpRequestError.methodNotFound("terminal/release"));
  });

  const processSessionUpdate = (notification: EffectAcpSchema.SessionNotification) =>
    (notification.update.sessionUpdate === "config_option_update"
      ? Ref.update(configOptionUpdates, (count) => count + 1).pipe(
          Effect.andThen(Ref.update(sessionChangeCountRef, (count) => count + 1)),
        )
      : notification.update.sessionUpdate === "current_mode_update"
        ? Ref.update(sessionChangeCountRef, (count) => count + 1)
        : Effect.void
    ).pipe(
      Effect.andThen(
        handleSessionUpdate({
          queue: eventQueue,
          modeStateRef,
          configOptionsRef,
          toolCallsRef,
          shownToolCallIds,
          assistantSegmentRef,
          assistantItemRuntimeId,
          params: notification,
        }),
      ),
    );

  yield* acp.handleSessionUpdate((notification) => {
    const side = sideSessions.get(notification.sessionId);
    if (side !== undefined) return side.onSessionUpdate(notification);
    if (retiredSideSessions.has(notification.sessionId)) return Effect.void;
    return notificationSemaphore.withPermit(
      Effect.gen(function* () {
        if (Option.isSome(yield* Ref.get(terminationErrorRef))) {
          return;
        }
        const gate = yield* Ref.get(sessionLoadGateRef);
        // A different session can still have an in-flight prompt while this
        // load replays history, so quarantine only the loading session.
        const loadingThisSession =
          Option.isSome(gate) &&
          gate.value.active &&
          notification.sessionId === gate.value.sessionId;
        if (
          loadingThisSession &&
          sessionUpdateCountsAsLoadReplayActivity(notification, gate.value.sessionId)
        ) {
          const lastActivityAtMillis = yield* Clock.currentTimeMillis;
          yield* Ref.set(
            sessionLoadGateRef,
            Option.some({
              ...gate.value,
              lastActivityAtMillis,
            }),
          );
        }
        if (sessionUpdateIsReplay(notification)) {
          return;
        }
        const startState = yield* Ref.get(startStateRef);
        if (startState._tag === "Starting") {
          if (isStartupMetadataUpdate(notification)) {
            yield* Ref.update(startupMetadataRef, (current) =>
              [
                ...current.filter(
                  (previous) =>
                    previous.sessionId !== notification.sessionId ||
                    previous.update.sessionUpdate !== notification.update.sessionUpdate,
                ),
                notification,
              ].slice(-maxStartupMetadataUpdates),
            );
          }
          return;
        }
        if (loadingThisSession) {
          if (notification.update.sessionUpdate === "config_option_update") {
            const candidateConfigOptions = notification.update.configOptions;
            yield* Ref.update(sessionLoadGateRef, (current) =>
              Option.isSome(current)
                ? Option.some({ ...current.value, candidateConfigOptions })
                : current,
            );
          }
          return;
        }
        // One runtime projects one root ACP session. Child-session updates need
        // explicit lineage routing and must never be flattened into this stream.
        if (
          startState._tag !== "Started" ||
          notification.sessionId !== startState.result.sessionId
        ) {
          return;
        }
        if (
          !(yield* Ref.get(assistantUpdatesOpenRef)) &&
          (notification.update.sessionUpdate === "agent_message_chunk" ||
            notification.update.sessionUpdate === "agent_thought_chunk")
        ) {
          return;
        }
        yield* processSessionUpdate(notification);
      }),
    );
  });
  yield* Scope.addFinalizer(
    runtimeScope,
    Ref.set(stoppingRef, true).pipe(Effect.andThen(Deferred.succeed(runtimeClosed, undefined))),
  );
  const initializeClientCapabilities = {
    fs: {
      readTextFile: false,
      writeTextFile: false,
      ...options.clientCapabilities?.fs,
    },
    terminal: options.clientCapabilities?.terminal ?? false,
    // ACP v1 agents send session notices and compaction updates only to clients that advertise
    // them; v2 needs no capability.
    session: { ...options.clientCapabilities?.session, notices: {}, compaction: {} },
    ...(options.clientCapabilities?.plan ? { plan: options.clientCapabilities.plan } : {}),
    ...(options.clientCapabilities?.auth ? { auth: options.clientCapabilities.auth } : {}),
    ...(options.clientCapabilities?.elicitation
      ? { elicitation: options.clientCapabilities.elicitation }
      : {}),
    ...(options.clientCapabilities?._meta ? { _meta: options.clientCapabilities._meta } : {}),
  } satisfies NonNullable<EffectAcpSchema.InitializeRequest["clientCapabilities"]>;

  const getStartedState = Effect.gen(function* () {
    yield* ensureConnected;
    const state = yield* Ref.get(startStateRef);
    if (state._tag === "Started") {
      return state.result;
    }
    return yield* new EffectAcpErrors.AcpTransportError({
      detail: "ACP session runtime has not been started",
      cause: "ACP session runtime has not been started",
    });
  });

  const validateConfigOptionValue = Effect.fn("AcpSessionRuntime.validateConfigOptionValue")(
    function* (
      configId: string,
      value: string | boolean,
      allowUnlistedValue: boolean,
    ): Effect.fn.Return<void, EffectAcpErrors.AcpError> {
      const configOptions = yield* SubscriptionRef.get(configOptionsRef);
      const configOption = findSessionConfigOption(configOptions, configId);
      if (!configOption) {
        return;
      }
      if (configOption.type === "boolean") {
        if (typeof value === "boolean") {
          return;
        }
        return yield* new EffectAcpErrors.AcpRequestError({
          code: -32602,
          errorMessage: `Invalid value ${formatConfigOptionValue(value)} for session config option "${configOption.id}": expected boolean`,
          data: {
            configId: configOption.id,
            expectedType: "boolean",
            receivedValue: value,
          },
        });
      }
      if (typeof value !== "string") {
        return yield* new EffectAcpErrors.AcpRequestError({
          code: -32602,
          errorMessage: `Invalid value ${formatConfigOptionValue(value)} for session config option "${configOption.id}": expected string`,
          data: {
            configId: configOption.id,
            expectedType: "string",
            receivedValue: value,
          },
        });
      }
      const allowedValues = collectSessionConfigOptionValues(configOption);
      if (allowUnlistedValue || allowedValues.includes(value)) {
        return;
      }
      if (
        configOption === findModelConfigOption(configOptions) &&
        options.customModels?.includes(value)
      ) {
        return;
      }
      return yield* new EffectAcpErrors.AcpRequestError({
        code: -32602,
        errorMessage: `Invalid value ${formatConfigOptionValue(value)} for session config option "${configOption.id}": expected one of ${allowedValues.join(", ")}`,
        data: {
          configId: configOption.id,
          allowedValues,
          receivedValue: value,
        },
      });
    },
  );

  const updateConfigOptions = Effect.fn("AcpSessionRuntime.updateConfigOptions")(function* (
    response:
      | EffectAcpSchema.SetSessionConfigOptionResponse
      | EffectAcpSchema.ForkSessionResponse
      | EffectAcpSchema.LoadSessionResponse
      | EffectAcpSchema.NewSessionResponse
      | EffectAcpSchema.ResumeSessionResponse,
  ) {
    const configOptions = sessionConfigOptionsFromSetup(response);
    yield* SubscriptionRef.set(configOptionsRef, configOptions);
    yield* Queue.offer(eventQueue, {
      _tag: "ConfigOptionsUpdated",
      configOptions,
      rawPayload: response,
    });
  });

  const updateCurrentModeId = (modeId: string): Effect.Effect<void> =>
    Ref.update(modeStateRef, (current) =>
      current ? { ...current, currentModeId: modeId } : current,
    );

  const adoptSession = Effect.fn("AcpSessionRuntime.adoptSession")(function* (
    sessionId: string,
    sessionSetupResult:
      | EffectAcpSchema.ForkSessionResponse
      | EffectAcpSchema.LoadSessionResponse
      | EffectAcpSchema.NewSessionResponse
      | EffectAcpSchema.ResumeSessionResponse,
  ): Effect.fn.Return<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError> {
    const current = yield* getStartedState;
    const meta = sessionSetupResult._meta;
    const syntheticReplayIdle =
      meta !== null &&
      typeof meta === "object" &&
      !Array.isArray(meta) &&
      (meta as { readonly t3SessionLoadReady?: unknown }).t3SessionLoadReady === "replay_idle";
    const extractedModelConfigId = extractModelConfigId(sessionSetupResult);
    const nextModelConfigId =
      extractedModelConfigId ?? (syntheticReplayIdle ? current.modelConfigId : undefined);
    const nextModeState = parseSessionModeState(sessionSetupResult);
    if (nextModeState !== undefined) {
      yield* Ref.set(modeStateRef, nextModeState);
    } else if (!syntheticReplayIdle) {
      yield* Ref.set(modeStateRef, undefined);
    }
    // Synthetic replay-idle load responses only carry initialize model/mode
    // meta; preserve live configOptions so setConfigOption still validates.
    if (
      sessionSetupResult.configOptions !== undefined &&
      sessionSetupResult.configOptions !== null
    ) {
      yield* SubscriptionRef.set(
        configOptionsRef,
        sessionConfigOptionsFromSetup(sessionSetupResult),
      );
    } else if (!syntheticReplayIdle) {
      yield* SubscriptionRef.set(
        configOptionsRef,
        sessionConfigOptionsFromSetup(sessionSetupResult),
      );
    }
    const nextState = {
      sessionId,
      initializeResult: current.initializeResult,
      sessionSetupResult,
      modelConfigId: nextModelConfigId,
      acceptsHttpMcpServers: acceptsHttpMcpServers(
        current.initializeResult,
        options.acceptsUnadvertisedHttpMcp,
      ),
    } satisfies AcpStartedState;
    yield* Ref.set(toolCallsRef, new Map());
    yield* Ref.set(assistantSegmentRef, { nextSegmentIndex: 0 });
    yield* Ref.set(startStateRef, { _tag: "Started", result: nextState });
    return nextState;
  });

  const cancelLateSessionLoad = Ref.getAndSet(lateSessionLoadRef, Option.none()).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (late) => Fiber.interrupt(late.response),
      }),
    ),
    Effect.asVoid,
  );

  // Adopts the agent's real session/load response after a replay-idle start.
  // Anything that changed the session or its configuration in between is newer
  // than this response, so the response is dropped instead of applied.
  const followLateSessionLoad = Effect.fn("AcpSessionRuntime.followLateSessionLoad")(function* (
    started: AcpStartedState,
    // Notifications counted after this baseline are newer than the response.
    provisionalChangeCount?: number,
  ) {
    const late = yield* Ref.get(lateSessionLoadRef);
    if (Option.isNone(late) || late.value.provisional !== started.sessionSetupResult) {
      return;
    }
    const { payload, response: lateFiber } = late.value;
    const provisionalConfigOptions = yield* SubscriptionRef.get(configOptionsRef);
    const provisionalModeState = yield* Ref.get(modeStateRef);
    const baselineChangeCount = provisionalChangeCount ?? (yield* Ref.get(sessionChangeCountRef));
    const adoptLateResponse = Effect.fn("AcpSessionRuntime.adoptLateSessionLoad")(function* (
      response: EffectAcpSchema.LoadSessionResponse,
    ) {
      const current = yield* Ref.get(lateSessionLoadRef);
      const startState = yield* Ref.get(startStateRef);
      if (
        Option.isNone(current) ||
        current.value.response !== lateFiber ||
        startState._tag !== "Started" ||
        startState.result !== started ||
        (yield* Ref.get(stoppingRef)) ||
        (yield* SubscriptionRef.get(configOptionsRef)) !== provisionalConfigOptions ||
        (yield* Ref.get(modeStateRef)) !== provisionalModeState ||
        (yield* Ref.get(sessionChangeCountRef)) !== baselineChangeCount
      ) {
        return;
      }
      yield* Ref.set(lateSessionLoadRef, Option.none());
      const result = {
        ...started,
        sessionSetupResult: response,
        modelConfigId: extractModelConfigId(response) ?? started.modelConfigId,
      };
      yield* Ref.set(startStateRef, { _tag: "Started", result });
      const modeState = parseSessionModeState(response);
      if (modeState !== undefined) {
        yield* Ref.set(modeStateRef, modeState);
      }
      if (response.configOptions != null) {
        yield* processSessionUpdate({
          sessionId: started.sessionId,
          update: { sessionUpdate: "config_option_update", configOptions: response.configOptions },
        });
      } else if (modeState !== undefined) {
        yield* processSessionUpdate({
          sessionId: started.sessionId,
          update: { sessionUpdate: "current_mode_update", currentModeId: modeState.currentModeId },
        });
      }
      yield* Queue.offer(eventQueue, { _tag: "SessionSetupAdopted", result });
    });
    yield* Fiber.join(lateFiber).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              new EffectAcpErrors.AcpTransportError({
                operation: "call-rpc",
                method: "session/load",
                detail: "session/load timed out after replay idle",
                cause: undefined,
              }),
            ),
          onSome: (response) =>
            notificationSemaphore.withPermit(adoptLateResponse(response)).pipe(
              Effect.andThen(
                logRequest({
                  method: "session/load",
                  payload,
                  status: "succeeded",
                  result: response,
                }),
              ),
            ),
        }),
      ),
      // Supersession and shutdown interrupt the request; only a real failure
      // or timeout is worth a failed log.
      Effect.onError((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : logRequest({ method: "session/load", payload, status: "failed", cause }),
      ),
      Effect.ignore,
      Effect.forkIn(runtimeScope),
    );
  });

  const runLoadSessionWithReplayIdle = (
    loadPayload: EffectAcpSchema.LoadSessionRequest,
    initializeResult: EffectAcpSchema.InitializeResponse,
  ): Effect.Effect<EffectAcpSchema.LoadSessionResponse, EffectAcpErrors.AcpError> =>
    sessionLoadSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const sessionLoadTimeout = Duration.fromInputUnsafe(
          options.sessionLoadTimeout ?? defaultSessionLoadTimeout,
        );
        const sessionLoadReplayIdleGap = Duration.fromInputUnsafe(
          options.sessionLoadReplayIdleGap ?? defaultSessionLoadReplayIdleGap,
        );

        yield* Ref.set(
          sessionLoadGateRef,
          Option.some({
            active: true,
            sessionId: loadPayload.sessionId,
            lastActivityAtMillis: undefined,
            idleGap: sessionLoadReplayIdleGap,
            initializeResult,
          }),
        );

        yield* cancelLateSessionLoad;
        return yield* Effect.gen(function* () {
          yield* logRequest({
            method: "session/load",
            payload: loadPayload,
            status: "started",
          });

          // Forked so a replay-idle win leaves the request running; the timeout
          // still bounds it and the runtime scope cancels it on shutdown.
          const responseFiber = yield* acp.agent
            .loadSession(loadPayload)
            .pipe(Effect.timeoutOption(sessionLoadTimeout), Effect.forkIn(runtimeScope));
          const awaitResponse = Fiber.join(responseFiber).pipe(
            Effect.map(Option.map((response) => ({ response, provisional: false }))),
          );
          const loadOrReplayIdle =
            options.sessionLoadReplayIdleReadiness === true
              ? Effect.gen(function* () {
                  const idleFiber = yield* waitForSessionLoadReplayIdle({
                    gateRef: sessionLoadGateRef,
                  }).pipe(Effect.forkIn(runtimeScope));
                  return yield* Effect.raceFirst(
                    awaitResponse,
                    Fiber.join(idleFiber).pipe(
                      Effect.map((response) => Option.some({ response, provisional: true })),
                    ),
                  ).pipe(Effect.ensuring(Fiber.interrupt(idleFiber).pipe(Effect.ignore)));
                })
              : awaitResponse;
          const loaded = yield* loadOrReplayIdle.pipe(
            Effect.timeoutOption(sessionLoadTimeout),
            Effect.flatMap((result) =>
              Effect.fromOption(
                Option.flatten(result),
                () =>
                  new EffectAcpErrors.AcpTransportError({
                    operation: "call-rpc",
                    method: "session/load",
                    detail: "session/load timed out waiting for RPC response or replay idle gap",
                    cause: undefined,
                  }),
              ),
            ),
            Effect.onExit((exit) =>
              Exit.isSuccess(exit) && exit.value.provisional
                ? Effect.void
                : Fiber.interrupt(responseFiber).pipe(Effect.ignore),
            ),
            Effect.tap(({ response }) =>
              logRequest({
                method: "session/load",
                payload: loadPayload,
                status: "succeeded",
                result: response,
              }),
            ),
            Effect.onError((cause) =>
              logRequest({
                method: "session/load",
                payload: loadPayload,
                status: "failed",
                cause,
              }),
            ),
          );

          const gate = yield* Ref.get(sessionLoadGateRef);
          const candidateConfigOptions = Option.isSome(gate)
            ? gate.value.candidateConfigOptions
            : undefined;
          const response =
            loaded.response.configOptions == null && candidateConfigOptions !== undefined
              ? { ...loaded.response, configOptions: candidateConfigOptions }
              : loaded.response;
          if (loaded.provisional) {
            yield* Ref.set(
              lateSessionLoadRef,
              Option.some({ payload: loadPayload, provisional: response, response: responseFiber }),
            );
          }
          return response;
        }).pipe(Effect.ensuring(Ref.set(sessionLoadGateRef, Option.none())));
      }),
    );

  const setConfigOption = (
    configId: string,
    value: string | boolean,
    options?: {
      readonly allowUnlistedValue?: boolean;
      readonly resendCurrentValue?: boolean;
    },
  ): Effect.Effect<EffectAcpSchema.SetSessionConfigOptionResponse, EffectAcpErrors.AcpError> =>
    validateConfigOptionValue(configId, value, options?.allowUnlistedValue === true).pipe(
      Effect.andThen(getStartedState),
      Effect.flatMap((started) =>
        SubscriptionRef.get(configOptionsRef).pipe(
          Effect.flatMap((configOptions) => {
            const existing = findSessionConfigOption(configOptions, configId);
            if (
              existing &&
              options?.resendCurrentValue !== true &&
              configOptionCurrentValueMatches(existing, value)
            ) {
              return Effect.succeed({
                configOptions,
              } satisfies EffectAcpSchema.SetSessionConfigOptionResponse);
            }
            const requestPayload =
              typeof value === "boolean"
                ? ({
                    sessionId: started.sessionId,
                    configId,
                    type: "boolean",
                    value,
                  } satisfies EffectAcpSchema.SetSessionConfigOptionRequest)
                : ({
                    sessionId: started.sessionId,
                    configId,
                    value: String(value),
                  } satisfies EffectAcpSchema.SetSessionConfigOptionRequest);
            // An update the agent pushed while the write was in flight is
            // newer than its result: Kiro 2.32 answers a `model` write
            // without `model`, then advertises it, and that update can be
            // handled before this fiber resumes. The result then stays out.
            return Ref.get(configOptionUpdates).pipe(
              Effect.flatMap((updatesBefore) =>
                runLoggedSessionWrite(
                  "session/set_config_option",
                  requestPayload,
                  acp.agent.setSessionConfigOption(requestPayload),
                ).pipe(
                  Effect.tap((response) =>
                    Ref.get(configOptionUpdates).pipe(
                      Effect.flatMap((updatesNow) =>
                        updatesNow === updatesBefore ? updateConfigOptions(response) : Effect.void,
                      ),
                    ),
                  ),
                ),
              ),
            );
          }),
        ),
      ),
    );

  const initializeOnce = Effect.gen(function* () {
    const initializePayload = {
      protocolVersion: 2,
      clientCapabilities: initializeClientCapabilities,
      clientInfo: options.clientInfo,
      ...(options.initializeMeta === undefined ? {} : { _meta: options.initializeMeta }),
    } satisfies EffectAcpSchema.InitializeRequest;

    const initializeResult = yield* runLoggedRequest(
      "initialize",
      initializePayload,
      withStartupTimeout("initialize", acp.agent.initialize(initializePayload)),
    );
    yield* options.onInitialized?.(initializeResult) ?? Effect.void;
    return initializeResult;
  });

  const initialize = Effect.gen(function* () {
    yield* ensureConnected;
    const deferred = yield* Deferred.make<
      EffectAcpSchema.InitializeResponse,
      EffectAcpErrors.AcpError
    >();
    const effect = yield* Ref.modify(initializeStateRef, (state) => {
      switch (state._tag) {
        case "Started":
          return [Effect.succeed(state.result), state] as const;
        case "Starting":
          return [Deferred.await(state.deferred), state] as const;
        case "NotStarted":
          return [
            initializeOnce.pipe(
              Effect.tap((result) =>
                Ref.set(initializeStateRef, { _tag: "Started", result }).pipe(
                  Effect.andThen(Deferred.succeed(deferred, result)),
                ),
              ),
              Effect.onError((cause) =>
                Deferred.failCause(deferred, cause).pipe(
                  Effect.andThen(Ref.set(initializeStateRef, { _tag: "NotStarted" })),
                ),
              ),
            ),
            { _tag: "Starting", deferred } satisfies AcpInitializeState,
          ] as const;
      }
    });
    return yield* effect;
  });

  const sessionMcpServers = (
    initializeResult: EffectAcpSchema.InitializeResponse,
    activationOptions?: AcpSessionActivationOptions,
  ): ReadonlyArray<EffectAcpSchema.McpServer> => {
    const mcpCapabilities = initializeResult.agentCapabilities?.mcpCapabilities;
    const acpServers = activationOptions?.acpMcpServers ?? options.acpMcpServers ?? [];
    const httpServers = activationOptions?.httpMcpServers ?? options.httpMcpServers ?? [];
    const selected =
      mcpCapabilities?.acp === true && acpServers.length > 0
        ? acpServers
        : mcpCapabilities?.http === true && httpServers.length > 0
          ? httpServers
          : (activationOptions?.mcpServers ?? options.mcpServers ?? []);
    // Stdio is the only transport every agent must accept; an agent that
    // does not advertise http rejects the whole session over one entry.
    return acceptsHttpMcpServers(initializeResult, options.acceptsUnadvertisedHttpMcp)
      ? selected
      : selected.filter((server) => !("type" in server) || server.type !== "http");
  };

  const sessionSetupFields = (initializeResult: EffectAcpSchema.InitializeResponse) => {
    const meta = options.sessionMeta?.(initializeResult);
    const additionalDirectories = [
      ...(options.additionalDirectories ?? []),
      ...(initializeResult.agentCapabilities?.sessionCapabilities?.additionalDirectories == null
        ? []
        : (options.extraRoots ?? [])),
    ];
    return {
      ...(additionalDirectories.length > 0 ? { additionalDirectories } : {}),
      ...(meta == null ? {} : { _meta: meta }),
    };
  };

  const startOnce = Effect.gen(function* () {
    const initializeResult = yield* initialize;
    const configuredAuthMethodId = (
      typeof options.authMethodId === "function"
        ? options.authMethodId(initializeResult)
        : options.authMethodId
    )?.trim();

    const authenticateAfterRequired = Effect.fn("AcpSessionRuntime.authenticateAfterRequired")(
      function* (
        authRequiredError: EffectAcpErrors.AcpError,
      ): Effect.fn.Return<void, EffectAcpErrors.AcpError> {
        const authMethod = selectAcpAgentAuthMethod(
          initializeResult.authMethods,
          configuredAuthMethodId,
        );
        if (
          configuredAuthMethodId &&
          initializeResult.authMethods !== undefined &&
          authMethod === undefined
        ) {
          return yield* new EffectAcpErrors.AcpTransportError({
            detail: `ACP agent did not advertise configured authentication method "${configuredAuthMethodId}"`,
            cause: { configuredAuthMethodId, authMethods: initializeResult.authMethods },
          });
        }
        if (
          authMethod !== undefined &&
          authMethod.type !== undefined &&
          authMethod.type !== "agent"
        ) {
          return yield* new EffectAcpErrors.AcpTransportError({
            detail: `ACP authentication method "${authMethod.id}" requires ${authMethod.type} authentication, which cannot run inside a headless provider session`,
            cause: authMethod,
          });
        }

        const authMethodId = authMethod?.id ?? configuredAuthMethodId;
        if (!authMethodId) {
          return yield* authRequiredError;
        }

        const authenticatePayload = {
          methodId: authMethodId,
        } satisfies EffectAcpSchema.AuthenticateRequest;
        yield* runLoggedRequest(
          "authenticate",
          authenticatePayload,
          acp.agent.authenticate(authenticatePayload),
        );
      },
    );

    const setupSession = Effect.gen(function* () {
      let sessionId: string;
      let sessionSetupResult:
        | EffectAcpSchema.LoadSessionResponse
        | EffectAcpSchema.NewSessionResponse
        | EffectAcpSchema.ResumeSessionResponse;
      const additionalDirectories = sessionSetupFields(initializeResult);
      if (options.resumeSessionId) {
        sessionId = options.resumeSessionId;
        if (
          initializeResult.agentCapabilities?.loadSession === true &&
          options.resumeMethod !== "resume"
        ) {
          const loadPayload = {
            sessionId,
            cwd: options.cwd,
            ...additionalDirectories,
            mcpServers: sessionMcpServers(initializeResult),
          } satisfies EffectAcpSchema.LoadSessionRequest;
          sessionSetupResult = yield* runLoadSessionWithReplayIdle(loadPayload, initializeResult);
        } else if (initializeResult.agentCapabilities?.sessionCapabilities?.resume != null) {
          const resumePayload = {
            sessionId,
            cwd: options.cwd,
            ...additionalDirectories,
            mcpServers: sessionMcpServers(initializeResult),
          } satisfies EffectAcpSchema.ResumeSessionRequest;
          sessionSetupResult = yield* runLoggedRequest(
            "session/resume",
            resumePayload,
            withStartupTimeout("session/resume", acp.agent.resumeSession(resumePayload)),
          );
        } else {
          return yield* new EffectAcpErrors.AcpRequestError({
            code: -32601,
            method: options.resumeMethod === "resume" ? "session/resume" : "session/load",
            errorMessage: "ACP agent does not advertise session/load or session/resume support",
          });
        }
      } else {
        const createPayload = {
          cwd: options.cwd,
          mcpServers: sessionMcpServers(initializeResult),
          ...additionalDirectories,
        } satisfies EffectAcpSchema.NewSessionRequest;
        const created = yield* runLoggedRequest(
          "session/new",
          createPayload,
          withStartupTimeout("session/new", acp.agent.createSession(createPayload)),
        );
        sessionId = created.sessionId;
        sessionSetupResult = created;
      }

      return { sessionId, sessionSetupResult };
    });

    if (options.authenticateEagerly === true) {
      // The configured method is authoritative here: Antigravity accepts
      // methods (API key, Vertex) it does not list in `initialize`.
      const authenticatePayload = {
        methodId: configuredAuthMethodId ?? "",
      } satisfies EffectAcpSchema.AuthenticateRequest;
      yield* runLoggedRequest(
        "authenticate",
        authenticatePayload,
        acp.agent.authenticate(authenticatePayload),
      );
    }
    const { sessionId, sessionSetupResult } = yield* setupSession.pipe(
      Effect.catchIf(
        (error) =>
          !(!isAcpAuthenticationRequired(error) || options.authenticateOnAuthRequired === false),
        (error) => authenticateAfterRequired(error).pipe(Effect.andThen(setupSession)),
      ),
    );

    yield* Ref.set(modeStateRef, parseSessionModeState(sessionSetupResult));
    yield* SubscriptionRef.set(configOptionsRef, sessionConfigOptionsFromSetup(sessionSetupResult));

    const nextState = {
      sessionId,
      initializeResult,
      sessionSetupResult,
      modelConfigId: extractModelConfigId(sessionSetupResult),
      acceptsHttpMcpServers: acceptsHttpMcpServers(
        initializeResult,
        options.acceptsUnadvertisedHttpMcp,
      ),
    } satisfies AcpStartedState;
    return nextState;
  });

  const start = Effect.gen(function* () {
    yield* ensureConnected;
    const deferred = yield* Deferred.make<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError>();
    const effect = yield* Ref.modify(startStateRef, (state) => {
      switch (state._tag) {
        case "Started":
          return [Effect.succeed(state.result), state] as const;
        case "Starting":
          return [Deferred.await(state.deferred), state] as const;
        case "NotStarted":
          return [
            startOnce.pipe(
              Effect.tap((result) =>
                notificationSemaphore.withPermit(
                  Effect.gen(function* () {
                    const error = yield* Ref.get(terminationErrorRef);
                    if (Option.isSome(error)) {
                      return yield* error.value;
                    }
                    yield* Ref.set(startStateRef, { _tag: "Started", result });
                    const changeCountBeforeMetadata = yield* Ref.get(sessionChangeCountRef);
                    const metadata = yield* Ref.getAndSet(startupMetadataRef, []);
                    for (const notification of metadata) {
                      if (notification.sessionId === result.sessionId) {
                        yield* processSessionUpdate(notification);
                      }
                    }
                    yield* followLateSessionLoad(result, changeCountBeforeMetadata);
                    yield* Deferred.succeed(deferred, result);
                  }),
                ),
              ),
              Effect.onError((cause) =>
                Deferred.failCause(deferred, cause).pipe(
                  Effect.andThen(Ref.set(startStateRef, { _tag: "NotStarted" })),
                  Effect.andThen(Ref.set(startupMetadataRef, [])),
                ),
              ),
            ),
            { _tag: "Starting", deferred } satisfies AcpStartState,
          ] as const;
      }
    });
    return yield* effect;
  });

  const drainEvents = Effect.gen(function* () {
    if (yield* Ref.get(stoppingRef)) {
      return;
    }
    const acknowledge = yield* Deferred.make<void>();
    yield* notificationSemaphore.withPermit(
      Effect.gen(function* () {
        const startState = yield* Ref.get(startStateRef);
        const currentSessionId =
          startState._tag === "Started" ? startState.result.sessionId : undefined;
        if (
          currentSessionId === undefined ||
          !hasInFlightPromptForSession(yield* Ref.get(inFlightPromptsRef), currentSessionId)
        ) {
          yield* Ref.set(assistantUpdatesOpenRef, false);
          yield* closeActiveAssistantSegment({ queue: eventQueue, assistantSegmentRef });
        }
        yield* Queue.offer(eventQueue, { _tag: "EventStreamBarrier", acknowledge });
      }),
    );
    yield* Effect.raceFirst(Deferred.await(acknowledge), Deferred.await(runtimeClosed));
  });

  const retireRuntime = Effect.fn("AcpSessionRuntime.retireRuntime")(function* (
    error: EffectAcpErrors.AcpError,
  ) {
    yield* recordTermination(error);
    yield* child.kill({ forceKillAfter: "1 second" }).pipe(Effect.ignore);
  });

  const joinPrompt = (
    fiber: Fiber.Fiber<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>,
  ) =>
    Fiber.join(fiber).pipe(
      Effect.catchCauseIf(
        (cause) => options.cancelBehavior !== "wait-for-prompt" && Cause.hasInterruptsOnly(cause),
        (_cause) =>
          Effect.succeed({ stopReason: "cancelled" } satisfies EffectAcpSchema.PromptResponse),
      ),
    );

  const cancel = Effect.gen(function* () {
    const started = yield* getStartedState;
    const activePrompts = Array.from(yield* Ref.get(inFlightPromptsRef)).filter(
      (prompt) => prompt.sessionId === started.sessionId,
    );
    const cancelPayload = {
      sessionId: started.sessionId,
      ...(options.cancelMeta === undefined ? {} : { _meta: options.cancelMeta }),
    } satisfies EffectAcpSchema.CancelNotification;
    const sendCancel = (ignoreSendFailure: boolean) =>
      Effect.raceFirst(
        ignoreSendFailure
          ? acp.agent.cancel(cancelPayload).pipe(Effect.ignore)
          : acp.agent.cancel(cancelPayload),
        Deferred.await(runtimeClosed).pipe(
          Effect.andThen(Ref.get(terminationErrorRef)),
          Effect.flatMap((error) =>
            Effect.fail(
              Option.getOrElse(
                error,
                () =>
                  new EffectAcpErrors.AcpTransportError({
                    operation: "call-rpc",
                    method: "session/cancel",
                    detail: "The ACP runtime closed before session/cancel completed.",
                    cause: undefined,
                  }),
              ),
            ),
          ),
        ),
      );
    // An agent drops a cancel that reaches it before the prompt it targets, so the cancel waits
    // until every in-flight prompt for this session is queued, for at most the cancel timeout.
    const promptQueued =
      activePrompts.length > 0
        ? Effect.forEach(activePrompts, awaitPromptQueued, {
            concurrency: "unbounded",
            discard: true,
          }).pipe(Effect.timeoutOption(options.cancelTimeout ?? defaultCancelTimeout))
        : Effect.void;
    if (options.cancelBehavior !== "wait-for-prompt") {
      if (options.interruptPromptOnCancel === false) {
        yield* promptQueued;
        return yield* sendCancel(false);
      }
      if (activePrompts.length > 0) {
        yield* Effect.forEach(
          activePrompts,
          (prompt) =>
            Fiber.interrupt(prompt.fiber).pipe(
              Effect.ignore,
              Effect.andThen(removeInFlightPrompt(prompt)),
              Effect.andThen(Deferred.succeed(prompt.completed, undefined)),
            ),
          { concurrency: "unbounded", discard: true },
        );
      }
      // Write cancel before a replacement prompt can reach the agent.
      yield* sendCancel(true);
      return;
    }

    yield* promptQueued;
    yield* sendCancel(false);
    if (activePrompts.length === 0) {
      return;
    }
    const completed = yield* Effect.gen(function* () {
      const results: Array<Exit.Exit<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>> =
        [];
      for (const prompt of activePrompts) {
        const result = yield* Fiber.await(prompt.fiber);
        yield* removeInFlightPrompt(prompt);
        yield* Effect.raceFirst(Deferred.await(prompt.completed), Deferred.await(runtimeClosed));
        results.push(result);
      }
      if (Option.isNone(yield* Ref.get(terminationErrorRef))) {
        yield* drainEvents;
      }
      return results;
    }).pipe(Effect.timeoutOption(options.cancelTimeout ?? defaultCancelTimeout));
    if (Option.isNone(completed)) {
      const error = new EffectAcpErrors.AcpTransportError({
        operation: "call-rpc",
        method: "session/cancel",
        detail: "The ACP agent did not finish cancellation. Its process was stopped.",
        cause: undefined,
      });
      yield* retireRuntime(error);
      return yield* error;
    }
    const failed = completed.value.find(Exit.isFailure);
    if (failed !== undefined) {
      return yield* Effect.failCause(failed.cause);
    }
  });

  return {
    handleRequestPermission: (handler) =>
      Effect.sync(() => {
        requestPermissionHandler = handler;
      }),
    handleElicitation: (handler) =>
      Effect.sync(() => {
        elicitationHandler = handler;
      }),
    handleMcpConnect: acp.handleMcpConnect,
    handleMcpMessage: acp.handleMcpMessage,
    handleMcpDisconnect: acp.handleMcpDisconnect,
    handleMcpNotification: acp.handleMcpNotification,
    handleReadTextFile: (handler) =>
      Effect.sync(() => {
        readTextFileHandler = handler;
      }),
    handleWriteTextFile: (handler) =>
      Effect.sync(() => {
        writeTextFileHandler = handler;
      }),
    handleCreateTerminal: (handler) =>
      Effect.sync(() => {
        createTerminalHandler = handler;
      }),
    handleTerminalOutput: (handler) =>
      Effect.sync(() => {
        terminalOutputHandler = handler;
      }),
    handleTerminalWaitForExit: (handler) =>
      Effect.sync(() => {
        terminalWaitForExitHandler = handler;
      }),
    handleTerminalKill: (handler) =>
      Effect.sync(() => {
        terminalKillHandler = handler;
      }),
    handleTerminalRelease: (handler) =>
      Effect.sync(() => {
        terminalReleaseHandler = handler;
      }),
    handleSessionUpdate: (handler) =>
      acp.handleSessionUpdate((notification) =>
        sideSessions.has(notification.sessionId) || retiredSideSessions.has(notification.sessionId)
          ? Effect.void
          : handler(notification),
      ),
    handleElicitationComplete: acp.handleElicitationComplete,
    handleUnknownExtRequest: acp.handleUnknownExtRequest,
    handleUnknownExtNotification: acp.handleUnknownExtNotification,
    handleExtRequest: acp.handleExtRequest,
    handleExtNotification: acp.handleExtNotification,
    initialize: () => initialize,
    authenticate: (methodId) =>
      initialize.pipe(
        Effect.andThen(
          runLoggedRequest("authenticate", { methodId }, acp.agent.authenticate({ methodId })),
        ),
        Effect.asVoid,
      ),
    start: () => start,
    getEvents: () => Stream.fromQueue(eventQueue),
    drainEvents,
    getModeState: Ref.get(modeStateRef),
    getConfigOptions: SubscriptionRef.get(configOptionsRef),
    configOptionChanges: SubscriptionRef.changes(configOptionsRef),
    newSession: (activationOptions) =>
      start.pipe(
        Effect.tap(() => cancelLateSessionLoad),
        Effect.flatMap((started) => {
          const requestPayload = {
            cwd: options.cwd,
            ...sessionSetupFields(started.initializeResult),
            mcpServers: sessionMcpServers(started.initializeResult, activationOptions),
          } satisfies EffectAcpSchema.NewSessionRequest;
          return runLoggedRequest(
            "session/new",
            requestPayload,
            acp.agent.createSession(requestPayload),
          );
        }),
        Effect.flatMap((response) => adoptSession(response.sessionId, response)),
      ),
    loadSession: (sessionId, activationOptions) =>
      start.pipe(
        Effect.flatMap((started) => {
          const requestPayload = {
            sessionId,
            cwd: options.cwd,
            ...sessionSetupFields(started.initializeResult),
            mcpServers: sessionMcpServers(started.initializeResult, activationOptions),
          } satisfies EffectAcpSchema.LoadSessionRequest;
          return runLoadSessionWithReplayIdle(requestPayload, started.initializeResult);
        }),
        Effect.flatMap((response) => adoptSession(sessionId, response)),
        Effect.tap((started) => followLateSessionLoad(started)),
      ),
    resumeSession: (sessionId, activationOptions) =>
      start.pipe(
        Effect.tap(() => cancelLateSessionLoad),
        Effect.flatMap((started) => {
          const requestPayload = {
            sessionId,
            cwd: options.cwd,
            ...sessionSetupFields(started.initializeResult),
            mcpServers: sessionMcpServers(started.initializeResult, activationOptions),
          } satisfies EffectAcpSchema.ResumeSessionRequest;
          return runLoggedRequest(
            "session/resume",
            requestPayload,
            acp.agent.resumeSession(requestPayload),
          );
        }),
        Effect.flatMap((response) => adoptSession(sessionId, response)),
      ),
    forkSession: (sessionId, activationOptions, meta) =>
      start.pipe(
        Effect.tap(() => cancelLateSessionLoad),
        Effect.flatMap((started) => {
          const requestPayload = {
            sessionId,
            cwd: options.cwd,
            ...sessionSetupFields(started.initializeResult),
            mcpServers: sessionMcpServers(started.initializeResult, activationOptions),
            ...(meta === undefined ? {} : { _meta: meta }),
          } satisfies EffectAcpSchema.ForkSessionRequest;
          return runLoggedRequest(
            "session/fork",
            requestPayload,
            acp.agent.forkSession(requestPayload),
          );
        }),
        Effect.flatMap((response) => adoptSession(response.sessionId, response)),
      ),
    forkSideSession: (sessionId, forkOptions) => {
      const cleanupForkedSession = Effect.fnUntraced(function* (
        forkedSessionId: string,
        initializeResult: EffectAcpSchema.InitializeResponse,
        promptInFlight: boolean,
      ) {
        yield* Effect.gen(function* () {
          if (!(yield* Deferred.isDone(runtimeClosed))) {
            if (promptInFlight) {
              yield* acp.agent
                .cancel({ sessionId: forkedSessionId })
                .pipe(Effect.timeoutOption("1 second"), Effect.ignore);
            }
            if (initializeResult.agentCapabilities?.sessionCapabilities?.close != null) {
              const closePayload = {
                sessionId: forkedSessionId,
              } satisfies EffectAcpSchema.CloseSessionRequest;
              yield* runLoggedRequest(
                "session/close",
                closePayload,
                acp.agent.closeSession(closePayload),
              ).pipe(Effect.timeoutOption("2 seconds"), Effect.ignore);
            }
            if (initializeResult.agentCapabilities?.sessionCapabilities?.delete != null) {
              const deletePayload = {
                sessionId: forkedSessionId,
              } satisfies EffectAcpSchema.DeleteSessionRequest;
              yield* runLoggedRequest(
                "session/delete",
                deletePayload,
                acp.agent.deleteSession(deletePayload),
              ).pipe(Effect.timeoutOption("2 seconds"), Effect.ignore);
            }
          }
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              retireSideSession(forkedSessionId);
            }).pipe(Effect.andThen(forkOptions?.onAfterClose?.(forkedSessionId) ?? Effect.void)),
          ),
        );
      });

      return Effect.acquireRelease(
        Effect.gen(function* () {
          const started = yield* getStartedState;
          if (started.initializeResult.agentCapabilities?.sessionCapabilities?.fork == null) {
            return yield* new EffectAcpErrors.AcpRequestError({
              code: -32601,
              method: "session/fork",
              errorMessage: "ACP agent does not advertise session/fork support",
            });
          }
          const requestPayload = {
            sessionId,
            cwd: options.cwd,
            ...sessionSetupFields(started.initializeResult),
            mcpServers: sessionMcpServers(started.initializeResult, forkOptions),
          } satisfies EffectAcpSchema.ForkSessionRequest;
          const forkFiber = yield* runLoggedRequest(
            "session/fork",
            requestPayload,
            acp.agent.forkSession(requestPayload),
          ).pipe(Effect.forkIn(runtimeScope));
          const outcome = yield* Fiber.join(forkFiber).pipe(
            Effect.map((response) => ({ _tag: "Forked" as const, response })),
            Effect.raceFirst(
              Deferred.await(runtimeClosed).pipe(Effect.as({ _tag: "Closed" as const })),
            ),
            Effect.timeoutOption("10 seconds"),
          );
          if (Option.isNone(outcome)) {
            // A slow session/fork can still finish on the agent after we time out; close and clean it up.
            yield* Fiber.await(forkFiber).pipe(
              Effect.flatMap((exit) => {
                if (Exit.isFailure(exit)) return Effect.void;
                const lateId = exit.value.sessionId.trim();
                if (lateId.length === 0 || lateId === sessionId || lateId === started.sessionId) {
                  return Effect.void;
                }
                retireSideSession(lateId);
                return cleanupForkedSession(lateId, started.initializeResult, false);
              }),
              Effect.ignore,
              Effect.forkIn(runtimeScope),
            );
            return yield* new EffectAcpErrors.AcpTransportError({
              operation: "call-rpc",
              method: "session/fork",
              detail: "session/fork timed out waiting for RPC response",
              cause: undefined,
            });
          }
          if (outcome.value._tag === "Closed") {
            yield* Fiber.interrupt(forkFiber).pipe(Effect.ignore);
            return yield* new EffectAcpErrors.AcpTransportError({
              operation: "call-rpc",
              method: "session/fork",
              detail: "The ACP runtime closed before session/fork completed.",
              cause: undefined,
            });
          }
          const response = outcome.value.response;
          const forkedSessionId = response.sessionId.trim();
          if (
            forkedSessionId.length === 0 ||
            forkedSessionId === sessionId ||
            forkedSessionId === started.sessionId
          ) {
            return yield* new EffectAcpErrors.AcpTransportError({
              operation: "call-rpc",
              method: "session/fork",
              detail: "ACP session/fork did not return a distinct session id",
              cause: response.sessionId,
            });
          }
          let promptInFlight = false;
          sideSessions.set(forkedSessionId, {
            onSessionUpdate: forkOptions?.onSessionUpdate ?? (() => Effect.void),
            onToolRequest: forkOptions?.onToolRequest ?? (() => Effect.void),
          });
          return {
            forkedSessionId,
            response,
            initializeResult: started.initializeResult,
            isPromptInFlight: () => promptInFlight,
            setPromptInFlight: (value: boolean) => {
              promptInFlight = value;
            },
          };
        }),
        (handle) =>
          cleanupForkedSession(
            handle.forkedSessionId,
            handle.initializeResult,
            handle.isPromptInFlight(),
          ),
      ).pipe(
        Effect.map((handle): AcpSideSession => {
          const { forkedSessionId, response } = handle;
          return {
            sessionId: forkedSessionId,
            sessionSetupResult: response,
            setMode: Effect.fn("AcpSideSession.setMode")(function* (modeId) {
              const modeConfigOptions =
                response.configOptions != null
                  ? response.configOptions
                  : yield* SubscriptionRef.get(configOptionsRef);
              const modeConfigOption = modeConfigOptions.find(
                (option) => option.category === "mode" && option.type === "select",
              );
              if (modeConfigOption !== undefined) {
                const payload = {
                  sessionId: forkedSessionId,
                  configId: modeConfigOption.id,
                  value: modeId,
                } satisfies EffectAcpSchema.SetSessionConfigOptionRequest;
                const updated = yield* runLoggedRequest(
                  "session/set_config_option",
                  payload,
                  acp.agent.setSessionConfigOption(payload),
                );
                if (updated.configOptions.length > 0) {
                  const confirmed = updated.configOptions.find(
                    (option) =>
                      option.id === modeConfigOption.id ||
                      (option.category === "mode" && option.type === "select"),
                  );
                  if (confirmed?.currentValue !== modeId) {
                    return yield* new EffectAcpErrors.AcpRequestError({
                      code: -32602,
                      method: "session/set_config_option",
                      errorMessage: `Side session mode did not switch to "${modeId}"`,
                    });
                  }
                }
                return;
              }
              const payload = { sessionId: forkedSessionId, modeId };
              yield* runLoggedRequest(
                "session/set_mode",
                payload,
                acp.agent.setSessionMode(payload),
              );
            }),
            setConfigOption: (configId, value) => {
              const payload =
                typeof value === "boolean"
                  ? ({
                      sessionId: forkedSessionId,
                      configId,
                      type: "boolean",
                      value,
                    } satisfies EffectAcpSchema.SetSessionConfigOptionRequest)
                  : ({
                      sessionId: forkedSessionId,
                      configId,
                      value: String(value),
                    } satisfies EffectAcpSchema.SetSessionConfigOptionRequest);
              return runLoggedRequest(
                "session/set_config_option",
                payload,
                acp.agent.setSessionConfigOption(payload),
              );
            },
            prompt: (payload) =>
              Effect.suspend(() => {
                handle.setPromptInFlight(true);
                const requestPayload = {
                  sessionId: forkedSessionId,
                  ...payload,
                } satisfies EffectAcpSchema.PromptRequest;
                return runLoggedRequest(
                  "session/prompt",
                  requestPayload,
                  acp.agent.prompt(requestPayload),
                ).pipe(
                  Effect.onExit((exit) =>
                    Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)
                      ? Effect.void
                      : Effect.sync(() => {
                          handle.setPromptInFlight(false);
                        }),
                  ),
                );
              }),
            cancel: acp.agent.cancel({ sessionId: forkedSessionId }),
          };
        }),
      );
    },
    listSessions: (cursor) => {
      const requestPayload = {
        cwd: options.cwd,
        ...(cursor === undefined ? {} : { cursor }),
      } satisfies EffectAcpSchema.ListSessionsRequest;
      return initialize.pipe(
        Effect.filterOrFail(
          (initialized) => initialized.agentCapabilities?.sessionCapabilities?.list != null,
          () =>
            new EffectAcpErrors.AcpRequestError({
              code: -32601,
              errorMessage: "ACP agent does not advertise session/list support",
            }),
        ),
        Effect.andThen(
          runLoggedRequest("session/list", requestPayload, acp.agent.listSessions(requestPayload)),
        ),
      );
    },
    closeSession: (sessionId) =>
      start.pipe(
        Effect.flatMap((started) => {
          const requestPayload = {
            sessionId: sessionId ?? started.sessionId,
          } satisfies EffectAcpSchema.CloseSessionRequest;
          return runLoggedRequest(
            "session/close",
            requestPayload,
            acp.agent.closeSession(requestPayload),
          );
        }),
      ),
    deleteSession: (sessionId) =>
      initialize.pipe(
        Effect.filterOrFail(
          (initialized) => initialized.agentCapabilities?.sessionCapabilities?.delete != null,
          () =>
            new EffectAcpErrors.AcpRequestError({
              code: -32601,
              errorMessage: "ACP agent does not advertise session/delete support",
            }),
        ),
        Effect.andThen(
          runLoggedRequest("session/delete", { sessionId }, acp.agent.deleteSession({ sessionId })),
        ),
      ),
    listProviders: initialize.pipe(
      Effect.filterOrFail(
        (initialized) => initialized.agentCapabilities?.providers != null,
        () =>
          new EffectAcpErrors.AcpRequestError({
            code: -32601,
            errorMessage: "ACP agent does not advertise provider configuration support",
          }),
      ),
      Effect.andThen(runLoggedRequest("providers/list", {}, acp.agent.listProviders({}))),
    ),
    setProvider: (provider) =>
      initialize.pipe(
        Effect.filterOrFail(
          (initialized) => initialized.agentCapabilities?.providers != null,
          () =>
            new EffectAcpErrors.AcpRequestError({
              code: -32601,
              errorMessage: "ACP agent does not advertise provider configuration support",
            }),
        ),
        Effect.andThen(
          runLoggedRequest(
            "providers/set",
            {
              ...provider,
              ...(provider.headers === undefined
                ? {}
                : {
                    headers: Object.fromEntries(
                      Object.keys(provider.headers).map((name) => [name, "[redacted]"]),
                    ),
                  }),
            },
            acp.agent.setProvider(provider),
          ),
        ),
      ),
    disableProvider: (providerId) => {
      const request = { providerId } satisfies EffectAcpSchema.DisableProviderRequest;
      return initialize.pipe(
        Effect.filterOrFail(
          (initialized) => initialized.agentCapabilities?.providers != null,
          () =>
            new EffectAcpErrors.AcpRequestError({
              code: -32601,
              errorMessage: "ACP agent does not advertise provider configuration support",
            }),
        ),
        Effect.andThen(
          runLoggedRequest("providers/disable", request, acp.agent.disableProvider(request)),
        ),
      );
    },
    logout: initialize.pipe(
      Effect.filterOrFail(
        (initialized) => initialized.agentCapabilities?.auth?.logout != null,
        () =>
          new EffectAcpErrors.AcpRequestError({
            code: -32601,
            errorMessage: "ACP agent does not advertise logout support",
          }),
      ),
      Effect.andThen(runLoggedRequest("logout", {}, acp.agent.logout({}))),
    ),
    prompt: (payload, promptOptions?) =>
      promptSerializationSemaphore
        .withPermit(
          Effect.acquireUseRelease(
            promptDispatchSemaphore.withPermit(
              Effect.gen(function* () {
                const started = yield* getStartedState;
                yield* closeActiveAssistantSegment({ queue: eventQueue, assistantSegmentRef });
                yield* Ref.set(assistantUpdatesOpenRef, true);
                const requestPayload = {
                  sessionId: started.sessionId,
                  ...payload,
                } satisfies EffectAcpSchema.PromptRequest;
                const completed = yield* Deferred.make<void>();
                const queued = yield* Deferred.make<void>();
                let active: AcpActivePrompt | undefined;
                let exited = false;
                const finishPrompt = Effect.suspend(() => {
                  exited = true;
                  return (active === undefined ? Effect.void : removeInFlightPrompt(active)).pipe(
                    Effect.andThen(Deferred.succeed(completed, undefined)),
                  );
                });
                const fiber = yield* runLoggedRequest(
                  "session/prompt",
                  requestPayload,
                  acp.agent
                    .prompt(requestPayload)
                    .pipe(
                      Effect.provideService(EffectAcpProtocol.AcpOutgoingQueued, queued),
                      Effect.ensuring(Deferred.succeed(queued, undefined)),
                    ),
                ).pipe(Effect.ensuring(finishPrompt), Effect.forkIn(runtimeScope));
                active = {
                  sessionId: started.sessionId,
                  fiber,
                  completed,
                  queued,
                } satisfies AcpActivePrompt;
                const registered = active;
                if (!exited) {
                  yield* Ref.update(inFlightPromptsRef, (current) => {
                    const next = new Set(current);
                    next.add(registered);
                    return next;
                  });
                }
                if (promptOptions?.dispatched) {
                  yield* Deferred.succeed(promptOptions.dispatched, undefined);
                }
                return active;
              }).pipe(notificationSemaphore.withPermit),
            ),
            (activePrompt) => {
              const settled = joinPrompt(activePrompt.fiber).pipe(
                Effect.tap(() =>
                  closeActiveAssistantSegment({ queue: eventQueue, assistantSegmentRef }),
                ),
                Effect.map((response) => ({ _tag: "Settled" as const, response })),
              );
              return promptOptions?.released === undefined
                ? settled
                : Effect.raceFirst(
                    settled,
                    Deferred.await(promptOptions.released).pipe(
                      Effect.as({ _tag: "Released" as const, fiber: activePrompt.fiber }),
                    ),
                  );
            },
            (activePrompt, result) =>
              Effect.gen(function* () {
                if (Exit.isSuccess(result) && result.value._tag === "Released") {
                  return;
                }
                if (
                  options.cancelBehavior === "wait-for-prompt" &&
                  Exit.isFailure(result) &&
                  Cause.hasInterrupts(result.cause)
                ) {
                  yield* retireRuntime(
                    new EffectAcpErrors.AcpTransportError({
                      method: "session/prompt",
                      detail: "The ACP prompt stopped before the agent confirmed completion.",
                      cause: undefined,
                    }),
                  );
                }
                yield* Fiber.interrupt(activePrompt.fiber).pipe(Effect.ignore);
                yield* removeInFlightPrompt(activePrompt);
                yield* Deferred.succeed(activePrompt.completed, undefined);
              }),
          ),
        )
        .pipe(
          Effect.flatMap((outcome) =>
            outcome._tag === "Settled"
              ? Effect.succeed(outcome.response)
              : joinPrompt(outcome.fiber),
          ),
        ),
    // Cancel holds the dispatch permit so a replacement prompt cannot reach the agent ahead of
    // it and take the cancel meant for the prompt before.
    cancel: promptDispatchSemaphore.withPermit(cancel),
    ...(options.ownDetachedProcessGroup === true ? { terminateProcessGroup } : {}),
    // A session's mode is its `category: "mode"` config option. ACP v1 agents
    // that only advertise `modes` (gemini-cli) take `session/set_mode`
    // instead, which ACP v2 removed.
    setMode: Effect.fn("AcpSessionRuntime.setMode")(function* (modeId) {
      const modeState = yield* Ref.get(modeStateRef);
      if (modeState?.currentModeId === modeId) {
        return {} satisfies EffectAcpSchema.SetSessionModeResponse;
      }
      const modeConfigOption = (yield* SubscriptionRef.get(configOptionsRef))?.find(
        (option) => option.category === "mode" && option.type === "select",
      );
      if (modeConfigOption === undefined && modeState !== undefined) {
        const started = yield* getStartedState;
        const payload = { sessionId: started.sessionId, modeId };
        yield* runLoggedSessionWrite(
          "session/set_mode",
          payload,
          acp.agent.setSessionMode(payload),
        );
        yield* updateCurrentModeId(modeId);
        return {} satisfies EffectAcpSchema.SetSessionModeResponse;
      }
      const response = yield* setConfigOption(modeConfigOption?.id ?? "mode", modeId);
      const reported = parseSessionModeState({ configOptions: response.configOptions });
      if (reported === undefined) {
        yield* updateCurrentModeId(modeId);
      } else {
        yield* updateCurrentModeId(reported.currentModeId);
      }
      return {} satisfies EffectAcpSchema.SetSessionModeResponse;
    }),
    setSessionModel: (modelId, meta) =>
      getStartedState.pipe(
        Effect.flatMap((started) => {
          const payload = {
            sessionId: started.sessionId,
            modelId,
            ...(meta === undefined ? {} : { _meta: meta }),
          };
          return runLoggedSessionWrite(
            "session/set_model",
            payload,
            acp.agent.setSessionModel(payload),
          );
        }),
      ),
    setConfigOption,
    setModel: (model) =>
      getStartedState.pipe(
        Effect.flatMap((started) => setConfigOption(started.modelConfigId ?? "model", model)),
        Effect.asVoid,
      ),

    request: (method, payload) =>
      ensureConnected.pipe(
        Effect.andThen(runLoggedRequest(method, payload, acp.raw.request(method, payload))),
      ),
    notify: (method, payload) =>
      ensureConnected.pipe(Effect.andThen(acp.raw.notify(method, payload))),
  } satisfies AcpSessionRuntime["Service"];
});

export const layer = (
  options: AcpSessionRuntimeOptions,
): Layer.Layer<
  AcpSessionRuntime,
  EffectAcpErrors.AcpError,
  ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom
> => Layer.effect(AcpSessionRuntime, make(options));

function sessionConfigOptionsFromSetup(
  response:
    | {
        readonly configOptions?: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null;
      }
    | undefined,
): ReadonlyArray<EffectAcpSchema.SessionConfigOption> {
  return response?.configOptions ?? [];
}

function configOptionCurrentValueMatches(
  configOption: EffectAcpSchema.SessionConfigOption,
  value: string | boolean,
): boolean {
  const currentValue = configOption.currentValue;
  if (configOption.type === "boolean") {
    return currentValue === value;
  }
  if (typeof currentValue !== "string") {
    return false;
  }
  return currentValue.trim() === String(value).trim();
}

function isStartupMetadataUpdate(notification: EffectAcpSchema.SessionNotification): boolean {
  switch (notification.update.sessionUpdate) {
    case "current_mode_update":
    case "config_option_update":
    case "available_commands_update":
      return true;
    default:
      return false;
  }
}

const handleSessionUpdate =
  /* Provider events include streaming deltas; avoid a span for each update. */
  Effect.fnUntraced(function* ({
    queue,
    modeStateRef,
    configOptionsRef,
    toolCallsRef,
    shownToolCallIds,
    assistantSegmentRef,
    assistantItemRuntimeId,
    params,
  }: {
    readonly queue: Queue.Queue<AcpSessionRuntimeEvent>;
    readonly modeStateRef: Ref.Ref<AcpSessionModeState | undefined>;
    readonly configOptionsRef: SubscriptionRef.SubscriptionRef<
      ReadonlyArray<EffectAcpSchema.SessionConfigOption>
    >;
    readonly toolCallsRef: Ref.Ref<Map<string, AcpToolCallTrackedState>>;
    readonly shownToolCallIds: Set<string>;
    readonly assistantSegmentRef: Ref.Ref<AcpAssistantSegmentState>;
    readonly assistantItemRuntimeId: string;
    readonly params: EffectAcpSchema.SessionNotification;
  }): Effect.fn.Return<void> {
    if (params.update.sessionUpdate === "config_option_update") {
      const configOptions = params.update.configOptions;
      yield* SubscriptionRef.set(configOptionsRef, configOptions);
      yield* Ref.update(
        modeStateRef,
        (current) => parseSessionModeState({ configOptions }) ?? current,
      );
    }
    const parsed = parseSessionUpdateEvent(params);
    const modeId = parsed.modeId;
    if (modeId !== undefined) {
      yield* Ref.update(modeStateRef, (current) =>
        current === undefined ? current : updateModeState(current, modeId),
      );
      // A mode-only update would otherwise leave the mode option showing the old mode.
      const configOptions = yield* SubscriptionRef.get(configOptionsRef);
      const isStaleMode = (option: (typeof configOptions)[number]) =>
        option.category === "mode" &&
        option.type === "select" &&
        option.currentValue !== modeId &&
        (modeId !== "" || collectSessionConfigOptionValues(option).includes(""));
      if (configOptions.some(isStaleMode)) {
        yield* SubscriptionRef.set(
          configOptionsRef,
          configOptions.map((option) =>
            option.type === "select" && isStaleMode(option)
              ? { ...option, currentValue: modeId }
              : option,
          ),
        );
      }
    }
    for (const event of parsed.events) {
      if (event._tag === "ToolCallUpdated") {
        const { merged, decision, active } = yield* Ref.modify(toolCallsRef, (current) => {
          const tracked = current.get(event.toolCall.toolCallId);
          const previous = tracked?.state;
          const nextToolCall = mergeToolCallState(previous, event.toolCall);
          const decision = decideToolCallUpdateEmission({
            previous,
            next: nextToolCall,
            lastEmittedDetailLength: tracked?.lastEmittedDetailLength,
            skippedSinceEmit: tracked?.skippedSinceEmit ?? 0,
          });
          const next = new Map(current);
          if (nextToolCall.status === "completed" || nextToolCall.status === "failed") {
            next.delete(nextToolCall.toolCallId);
          } else {
            next.set(nextToolCall.toolCallId, {
              state: nextToolCall,
              lastEmittedDetailLength: decision.emit
                ? toolCallProgressLength(nextToolCall)
                : tracked?.lastEmittedDetailLength,
              skippedSinceEmit: decision.skippedSinceEmit,
            });
          }
          return [{ merged: nextToolCall, decision, active: tracked !== undefined }, next] as const;
        });
        if (!decision.emit) {
          continue;
        }
        if (!shownToolCallIds.has(merged.toolCallId)) {
          shownToolCallIds.add(merged.toolCallId);
          if (shownToolCallIds.size > MAX_SHOWN_TOOL_CALL_IDS) {
            shownToolCallIds.delete(shownToolCallIds.values().next().value!);
          }
          if (!active) yield* closeActiveAssistantSegment({ queue, assistantSegmentRef });
        }
        yield* Queue.offer(queue, {
          _tag: "ToolCallUpdated",
          toolCall: merged,
          rawPayload: event.rawPayload,
        });
        continue;
      }
      if (event._tag === "ContentDelta") {
        if (event.text.trim().length === 0) {
          const assistantSegmentState = yield* Ref.get(assistantSegmentRef);
          if (!assistantSegmentState.activeItemId) {
            continue;
          }
        }
        const itemId = yield* ensureActiveAssistantSegment({
          queue,
          assistantSegmentRef,
          sessionId: params.sessionId,
          assistantItemRuntimeId,
        });
        yield* Queue.offer(queue, {
          ...event,
          itemId,
        });
        continue;
      }
      yield* Queue.offer(queue, event);
    }
  });

function updateModeState(modeState: AcpSessionModeState, nextModeId: string): AcpSessionModeState {
  const normalized = nextModeId.trim();
  if (!normalized) {
    return modeState;
  }
  return modeState.availableModes.some((mode) => mode.id === normalized)
    ? {
        ...modeState,
        currentModeId: normalized,
      }
    : modeState;
}

const assistantItemId = (sessionId: string, runtimeId: string, segmentIndex: number) =>
  `assistant:${sessionId}:runtime:${runtimeId}:segment:${segmentIndex}`;

const ensureActiveAssistantSegment = ({
  queue,
  assistantSegmentRef,
  sessionId,
  assistantItemRuntimeId,
}: {
  readonly queue: Queue.Queue<AcpSessionRuntimeEvent>;
  readonly assistantSegmentRef: Ref.Ref<AcpAssistantSegmentState>;
  readonly sessionId: string;
  readonly assistantItemRuntimeId: string;
}) =>
  Ref.modify<AcpAssistantSegmentState, EnsureActiveAssistantSegmentResult>(
    assistantSegmentRef,
    (current) => {
      if (current.activeItemId) {
        return [{ itemId: current.activeItemId }, current] as const;
      }
      const itemId = assistantItemId(sessionId, assistantItemRuntimeId, current.nextSegmentIndex);
      return [
        {
          itemId,
          startedEvent: {
            _tag: "AssistantItemStarted",
            itemId,
          } satisfies Extract<AcpParsedSessionEvent, { readonly _tag: "AssistantItemStarted" }>,
        },
        {
          nextSegmentIndex: current.nextSegmentIndex + 1,
          activeItemId: itemId,
        } satisfies AcpAssistantSegmentState,
      ] as const;
    },
  ).pipe(
    Effect.flatMap((result) =>
      result.startedEvent
        ? Queue.offer(queue, result.startedEvent).pipe(Effect.as(result.itemId))
        : Effect.succeed(result.itemId),
    ),
  );

const closeActiveAssistantSegment = ({
  queue,
  assistantSegmentRef,
}: {
  readonly queue: Queue.Queue<AcpSessionRuntimeEvent>;
  readonly assistantSegmentRef: Ref.Ref<AcpAssistantSegmentState>;
}) =>
  Ref.modify(assistantSegmentRef, (current) => {
    if (!current.activeItemId) {
      return [undefined, current] as const;
    }
    return [
      {
        _tag: "AssistantItemCompleted",
        itemId: current.activeItemId,
      } satisfies AcpParsedSessionEvent,
      {
        nextSegmentIndex: current.nextSegmentIndex,
      } satisfies AcpAssistantSegmentState,
    ] as const;
  }).pipe(Effect.flatMap((event) => (event ? Queue.offer(queue, event) : Effect.void)));
