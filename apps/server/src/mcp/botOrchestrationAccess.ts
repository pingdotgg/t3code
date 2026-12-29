import { type BotAsker } from "@t3tools/contracts/bots";
import { isRuntimeModeAbove, type RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { Project } from "@t3tools/contracts/project";
import { ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Tool from "effect/ai/Tool";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as BotThreads from "../bots/BotThreads.ts";
import { botsFolderRoot } from "../bots/BotWorkspace.ts";
import * as ServerConfig from "../config.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";

// Covers remote hosts and alternate local profiles where ServerConfig.baseDir differs.
const BUILTIN_BOTS_ROOT_PATTERN = /(^|[\\/])(?:\.thehub|\.trucode|\.t3)[\\/]bots(?:[\\/]|$)/iu;

const normalizeCrossPlatformPath = (raw: string): string | undefined => {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.includes("\0")) return undefined;
  const slashes = trimmed.replaceAll("\\", "/");
  let prefix = "";
  let rest = slashes;
  const drive = /^[a-zA-Z]:/u.exec(slashes);
  if (drive !== null) {
    prefix = `${drive[0].toLowerCase()}/`;
    rest = slashes.slice(2);
    if (!rest.startsWith("/")) return undefined;
  } else if (slashes.startsWith("//")) {
    prefix = "//";
    rest = slashes.slice(2);
  } else if (slashes.startsWith("/")) {
    prefix = "/";
    rest = slashes.slice(1);
  } else {
    return undefined;
  }
  const segments: Array<string> = [];
  for (const segment of rest.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.length > 0) segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return `${prefix}${segments.join("/")}`;
};

const parentOfNormalizedPath = (normalized: string): string | undefined => {
  if (normalized === "/" || /^[a-z]:\/$/u.test(normalized)) return undefined;
  const idx = normalized.lastIndexOf("/");
  if (idx < 0) return undefined;
  if (normalized.startsWith("//")) {
    const parts = normalized.slice(2).split("/");
    if (parts.length <= 3) return undefined;
    return normalized.slice(0, idx);
  }
  if (/^[a-z]:\//u.test(normalized)) {
    if (idx <= 2) return undefined;
    return normalized.slice(0, idx);
  }
  if (idx === 0) return undefined;
  return normalized.slice(0, idx);
};

const isWithinRemoteRoot = (root: string, candidate: string): boolean => {
  const normalizedRoot = normalizeCrossPlatformPath(root);
  const normalizedCandidate = normalizeCrossPlatformPath(candidate);
  if (normalizedRoot === undefined || normalizedCandidate === undefined) return false;
  const left = normalizedRoot.toLowerCase();
  const right = normalizedCandidate.toLowerCase();
  if (left === right) return true;
  const prefix = left.endsWith("/") ? left : `${left}/`;
  return right.startsWith(prefix);
};

/**
 * Derives authoritative remote brain roots from `t3_bot_list` brain paths: each bot's brain
 * folder and its parent bots directory (which `BotService` guarantees is `botsFolderRoot`).
 */
export const remoteBrainRootsFromBotPaths = (
  brainPaths: ReadonlyArray<string | undefined>,
): ReadonlyArray<string> => {
  const roots = new Set<string>();
  for (const brainPath of brainPaths) {
    if (brainPath === undefined) continue;
    const normalized = normalizeCrossPlatformPath(brainPath);
    if (normalized === undefined) continue;
    roots.add(normalized);
    const parent = parentOfNormalizedPath(normalized);
    if (parent !== undefined) roots.add(parent);
  }
  return [...roots];
};

/** Lightweight descriptor for querying remote bot brain roots without importing BotFleetToolkit. */
export const RemoteBotListTool = Tool.make("t3_bot_list", {
  parameters: Schema.Struct({
    includeDisabled: Schema.optionalKey(Schema.Boolean),
  }),
  success: Schema.Struct({
    bots: Schema.Array(
      Schema.Struct({
        brainPath: Schema.optionalKey(Schema.String),
      }),
    ),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
});

/** Lightweight descriptor for authoritatively inspecting a remote project without circular imports. */
export const RemoteProjectReadTool = Tool.make("t3_project_read", {
  parameters: Schema.Struct({
    projectId: ProjectId,
  }),
  success: Project,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
});

/** True when a peer either does not expose `t3_bot_list` or has Bots disabled in settings. */
export const isRemoteBotListUnavailable = (error: OrchestratorMcpFailure): boolean =>
  error.code === "invalid_request" ||
  (error.code === "capability_denied" && /bots are off/iu.test(error.message));

const MAX_SYMLINK_HOPS = 16;

const isWithinRoot = (
  path: Path.Path,
  root: string,
  candidate: string,
  caseInsensitive: boolean,
): boolean => {
  const resolvedRoot = path.resolve(root);
  const resolvedCandidate = path.resolve(candidate);
  const left = caseInsensitive ? resolvedRoot.toLowerCase() : resolvedRoot;
  const right = caseInsensitive ? resolvedCandidate.toLowerCase() : resolvedCandidate;
  const relative = path.relative(left, right);
  return (
    relative === "" ||
    (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep))
  );
};

// Follows symlinks including non-existent descendants; fails closed on symlink loops.
const resolveExistingRealPath = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  target: string,
): Effect.fn.Return<
  { readonly status: "resolved"; readonly path: string } | { readonly status: "loop" } | undefined
> {
  const directReal = yield* fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => undefined));
  if (directReal !== undefined) {
    return { status: "resolved", path: directReal };
  }
  let ancestor = path.isAbsolute(target) ? target : path.resolve(target);
  const missing: Array<string> = [];
  const visitedLinks = new Set<string>();
  let hops = 0;
  for (;;) {
    const real = yield* fileSystem.realPath(ancestor).pipe(Effect.orElseSucceed(() => undefined));
    if (real !== undefined) {
      return {
        status: "resolved",
        path: missing.length === 0 ? real : path.join(real, ...missing.toReversed()),
      };
    }
    const linkTarget = yield* fileSystem
      .readLink(ancestor)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (linkTarget !== undefined) {
      if (visitedLinks.has(ancestor) || hops >= MAX_SYMLINK_HOPS) {
        return { status: "loop" };
      }
      visitedLinks.add(ancestor);
      hops += 1;
      const parentDir = yield* fileSystem
        .realPath(path.dirname(ancestor))
        .pipe(Effect.orElseSucceed(() => path.dirname(ancestor)));
      ancestor = path.resolve(parentDir, linkTarget);
      continue;
    }
    const base = path.basename(ancestor);
    if (base === "." || base === "..") {
      const normalized = path.resolve(ancestor);
      if (normalized === ancestor) return undefined;
      ancestor = normalized;
      continue;
    }
    const parent = path.dirname(ancestor);
    if (parent === ancestor) return undefined;
    missing.push(base);
    ancestor = parent;
  }
});

export const isBrainProjectWorkspace = Effect.fnUntraced(function* (
  workspaceRoot: string,
  remote: boolean,
  extraBrainRoots?: ReadonlyArray<string>,
) {
  if (workspaceRoot.trim() === "" || workspaceRoot.includes("\0")) return false;
  if (BUILTIN_BOTS_ROOT_PATTERN.test(workspaceRoot)) return true;
  const normalizedCrossPlatform = normalizeCrossPlatformPath(workspaceRoot);
  if (
    normalizedCrossPlatform !== undefined &&
    BUILTIN_BOTS_ROOT_PATTERN.test(normalizedCrossPlatform)
  ) {
    return true;
  }
  if (
    extraBrainRoots !== undefined &&
    extraBrainRoots.some((root) => isWithinRemoteRoot(root, workspaceRoot))
  ) {
    return true;
  }
  if (remote) return false;
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const path = yield* Effect.serviceOption(Path.Path);
  const fs = yield* Effect.serviceOption(FileSystem.FileSystem);
  const platform = Option.getOrUndefined(yield* Effect.serviceOption(HostProcess.Platform));
  const caseInsensitive = platform === "darwin" || platform === "win32";
  if (Option.isNone(path)) {
    if (Option.isNone(config)) return false;
    const fallbackRoot = `${config.value.baseDir.replaceAll("\\", "/").replace(/\/+$/u, "")}/bots`;
    return isWithinRemoteRoot(fallbackRoot, workspaceRoot);
  }
  const lexicalCandidate = path.value.resolve(workspaceRoot);
  if (BUILTIN_BOTS_ROOT_PATTERN.test(lexicalCandidate)) return true;
  const root = Option.isSome(config) ? botsFolderRoot(config.value.baseDir, path.value) : undefined;
  if (root !== undefined && isWithinRoot(path.value, root, workspaceRoot, caseInsensitive)) {
    return true;
  }
  if (Option.isNone(fs)) return false;
  const resolvedCandidate = yield* resolveExistingRealPath(fs.value, path.value, workspaceRoot);
  if (resolvedCandidate?.status === "loop") return true;
  if (resolvedCandidate === undefined) return false;
  if (BUILTIN_BOTS_ROOT_PATTERN.test(resolvedCandidate.path)) return true;
  if (root === undefined) return false;
  if (isWithinRoot(path.value, root, resolvedCandidate.path, caseInsensitive)) return true;
  const resolvedRoot = yield* resolveExistingRealPath(fs.value, path.value, root);
  return (
    resolvedRoot?.status === "resolved" &&
    isWithinRoot(path.value, resolvedRoot.path, resolvedCandidate.path, caseInsensitive)
  );
});

export const isHiddenBotProject = Effect.fnUntraced(function* (
  // List rows may leave out archivedAt and deletedAt when they are unset.
  project: {
    readonly workspaceRoot: string;
    readonly archivedAt?: Project["archivedAt"] | undefined;
    readonly deletedAt?: Project["deletedAt"] | undefined;
  },
  remote: boolean,
  extraBrainRoots?: ReadonlyArray<string>,
) {
  if (project.archivedAt != null || project.deletedAt != null) return true;
  return yield* isBrainProjectWorkspace(project.workspaceRoot, remote, extraBrainRoots);
});

const assertDelegatedProjectAllowed = Effect.fnUntraced(function* (
  project: Pick<Project, "id" | "workspaceRoot" | "archivedAt" | "deletedAt">,
  remote: boolean,
  extraBrainRoots?: ReadonlyArray<string>,
) {
  if (project.deletedAt != null || project.archivedAt != null) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `Project ${project.id} is archived or deleted and cannot be targeted for delegation.`,
    });
  }
  if (yield* isBrainProjectWorkspace(project.workspaceRoot, remote, extraBrainRoots)) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Bot brain projects cannot be targeted for delegation.",
    });
  }
});

export const assertLocalDelegatedProjectAllowed = Effect.fnUntraced(function* (
  project: Pick<Project, "id" | "workspaceRoot" | "archivedAt" | "deletedAt">,
) {
  return yield* assertDelegatedProjectAllowed(project, false);
});

export const assertRemoteBotProjectAllowed = Effect.fnUntraced(function* (
  project: Pick<Project, "id" | "workspaceRoot" | "archivedAt" | "deletedAt">,
  extraBrainRoots?: ReadonlyArray<string>,
) {
  return yield* assertDelegatedProjectAllowed(project, true, extraBrainRoots);
});

const capRuntimeMode = (mode: RuntimeMode, ceiling: RuntimeMode | undefined): RuntimeMode =>
  ceiling !== undefined && isRuntimeModeAbove(mode, ceiling) ? ceiling : mode;

const narrowerRuntimeMode = (
  left: RuntimeMode | undefined,
  right: RuntimeMode | undefined,
): RuntimeMode | undefined => {
  if (left === undefined) return right;
  if (right === undefined) return left;
  return isRuntimeModeAbove(left, right) ? right : left;
};

/**
 * Resolves the caller's effective runtime mode: `bot.runtimeMode` for bot threads or the caller's
 * own runtime mode for ordinary threads, always capped by any managed ceiling.
 */
export const resolveEffectiveCallerRuntimeMode = Effect.fnUntraced(function* (input: {
  readonly scope: McpInvocationScope;
  readonly fallbackRuntimeMode: RuntimeMode;
  readonly botThreads?: Option.Option<BotThreads.BotThreads["Service"]>;
  readonly managedPolicy?: Option.Option<ManagedPolicy.ManagedPolicy["Service"]>;
}): Effect.fn.Return<
  {
    readonly runtimeMode: RuntimeMode;
    readonly bot: BotThreads.BotThreadPolicy | undefined;
    readonly ceiling: RuntimeMode | undefined;
  },
  OrchestratorMcpFailure
> {
  const policyOpt = Option.orElse(
    yield* Effect.serviceOption(ManagedPolicy.ManagedPolicy),
    () => input.managedPolicy ?? Option.none(),
  );
  const ceiling = narrowerRuntimeMode(
    input.scope.runtimeModeCeiling,
    Option.getOrUndefined(policyOpt)?.document?.limits?.maxRuntimeMode,
  );
  let bot: BotThreads.BotThreadPolicy | undefined;
  if (input.scope.thread !== undefined) {
    const botsOpt = Option.orElse(
      yield* Effect.serviceOption(BotThreads.BotThreads),
      () => input.botThreads ?? Option.none(),
    );
    if (Option.isSome(botsOpt)) {
      const lookedUp = yield* botsOpt.value
        .forThread(input.scope.thread.threadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (lookedUp === null) {
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Unable to verify bot permissions for this thread.",
        });
      }
      bot = lookedUp;
    }
  }
  const baseMode = bot !== undefined ? bot.runtimeMode : input.fallbackRuntimeMode;
  return {
    runtimeMode: capRuntimeMode(baseMode, ceiling),
    bot,
    ceiling,
  };
});

type BotPersonalOwnerAccess =
  | { readonly status: "not_bot" }
  | {
      readonly status: "allowed";
      readonly bot: BotThreads.BotThreadPolicy;
      readonly asker: BotAsker;
    }
  | { readonly status: "denied"; readonly reason: string };

/**
 * Verifies that a bot caller is an enabled, top-level personal bot running an active turn
 * requested directly by its owner (never a guest, sibling bot, team bot, or helper subagent).
 */
export const resolveBotPersonalOwnerAccess = Effect.fnUntraced(function* (
  scope: McpInvocationScope,
  options?: { readonly requireDirectOwnerTurn?: boolean },
): Effect.fn.Return<BotPersonalOwnerAccess> {
  const caller = scope.thread;
  if (caller === undefined) return { status: "not_bot" };
  const bots = yield* Effect.serviceOption(BotThreads.BotThreads);
  if (Option.isNone(bots)) return { status: "not_bot" };
  const bot = yield* bots.value.forThread(caller.threadId).pipe(Effect.orElseSucceed(() => null));
  if (bot === null) {
    return { status: "denied", reason: "Unable to verify bot permissions for this thread." };
  }
  if (bot === undefined) return { status: "not_bot" };
  if (!bot.enabled) return { status: "denied", reason: "This bot is disabled." };
  if (bot.kind !== "personal") {
    return {
      status: "denied",
      reason:
        "Only a personal bot working for its owner can access local projects or linked machines.",
    };
  }
  if (caller.subagent === true) {
    return {
      status: "denied",
      reason: "A bot's helper sub-agent cannot access other projects or linked machines.",
    };
  }
  const threads = yield* Effect.serviceOption(ThreadManagementService.ThreadManagementService);
  if (Option.isNone(threads)) {
    return { status: "denied", reason: "Unable to verify the active bot turn." };
  }
  const shell = yield* threads.value
    .getThreadShell(caller.threadId)
    .pipe(Effect.orElseSucceed(() => null));
  if (
    shell === null ||
    shell.deletedAt != null ||
    shell.activeRunId == null ||
    shell.lineage.relationshipToParent === "subagent" ||
    shell.providerInstanceId !== caller.providerInstanceId
  ) {
    return {
      status: "denied",
      reason: "This action requires an active owner turn in a top-level personal bot chat.",
    };
  }
  const runId = shell.activeRunId;
  const records = yield* threads.value
    .getThreadRecords(caller.threadId, ["runs"], { runIds: [runId] })
    .pipe(Effect.orElseSucceed(() => null));
  const run = records?.runs.find((entry) => entry.id === runId);
  if (
    run === undefined ||
    (run.providerInstanceId !== undefined && run.providerInstanceId !== caller.providerInstanceId)
  ) {
    return {
      status: "denied",
      reason: "This action requires an active owner turn owned by this provider session.",
    };
  }
  const asker = yield* bots.value
    .askerForMessage(caller.threadId, run.userMessageId)
    .pipe(Effect.orElseSucceed(() => undefined));
  if (asker === undefined || !BotThreads.canRunUnfenced(bot.kind, asker)) {
    return {
      status: "denied",
      reason:
        "Only the owner of a personal bot can access local projects or linked machines. Guests, sibling bots, and team bots are not allowed.",
    };
  }
  if (
    options?.requireDirectOwnerTurn === true &&
    !BotThreads.isDirectPersonalOwnerTurn(bot.kind, asker)
  ) {
    return {
      status: "denied",
      reason:
        "Automated routines and proactive checks cannot launch, create, or send to Code threads; this requires a direct request from the owner.",
    };
  }
  return { status: "allowed", bot, asker };
});

export const assertBotPersonalOwnerAccess = Effect.fnUntraced(function* (
  scope: McpInvocationScope,
  options?: { readonly requireDirectOwnerTurn?: boolean },
) {
  const access = yield* resolveBotPersonalOwnerAccess(scope, options);
  if (access.status === "denied") {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: access.reason,
    });
  }
  return access;
});

/**
 * A bot may message a thread only on its owner's own turn of an enabled, top-level personal bot,
 * and never another bot's thread: that would let one bot drive another. Others pass unchanged.
 */
export const assertBotMaySendTo = Effect.fnUntraced(function* (
  scope: McpInvocationScope,
  threadId: ThreadId,
) {
  const access = yield* resolveBotPersonalOwnerAccess(scope, { requireDirectOwnerTurn: true });
  if (access.status === "not_bot") return;
  if (access.status === "denied") {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: `A bot can message its owner's threads only when its owner asked, in a personal bot chat. ${access.reason}`,
    });
  }
  const bots = yield* Effect.serviceOption(BotThreads.BotThreads);
  const target = Option.isNone(bots)
    ? null
    : yield* bots.value.forThread(threadId).pipe(Effect.orElseSucceed(() => null));
  if (target !== undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "A bot cannot message another bot's thread.",
    });
  }
});
