import {
  CommandId,
  DesktopToolError,
  type DesktopLevel,
  type DesktopRuntimeStatus,
  type DesktopStopAllResult,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as CodexCliSessions from "../codexCli/CodexCliSessions.ts";
import {
  decide,
  hasSensitiveActionWording,
  normalizeProcessName,
  type Target,
} from "../policy/classify.ts";
import * as PolicyCheckpoint from "../policy/PolicyCheckpoint.ts";
import * as VanatorStore from "../policy/VanatorStore.ts";
import * as DesktopRuntime from "./DesktopRuntime.ts";
import {
  extractCallToolContent,
  parseVanatorResolveApp,
  parseVanatorResolveTarget,
  type DesktopToolContent,
  type VanatorPointInfo,
  type VanatorWindowInfo,
} from "./vanatorResolveParsing.ts";

export type DesktopWindowsMcpTool =
  | "Snapshot"
  | "Screenshot"
  | "Click"
  | "Type"
  | "Scroll"
  | "Move"
  | "Shortcut"
  | "App"
  | "Wait"
  | "WaitFor"
  | "MultiSelect"
  | "MultiEdit"
  | "Clipboard"
  | "DisplayInventory";

const OBSERVE_TOOLS = new Set<DesktopWindowsMcpTool>([
  "Snapshot",
  "Screenshot",
  "DisplayInventory",
  "Wait",
  "WaitFor",
]);

const SINGLE_POINT_TOOLS = new Set<DesktopWindowsMcpTool>(["Click", "Type", "Scroll", "Move"]);
const MAX_TRACKED_RUNS = 1_000;
const REPEATED_FAILURE_THRESHOLD = 2;
const REPEATED_FAILURE_FLOOR_RULE = "repeated_failure";
const REPEATED_FAILURE_REASON = "Two desktop actions in a row failed; confirm before continuing.";
const DEFAULT_STOP_REASON = "Desktop control stopped by user.";
const STOPPED_TOOL_REASON = "Desktop control was stopped for this run. Start a new turn to resume.";

function addBoundedSet(set: Set<string>, key: string): void {
  if (set.has(key)) return;
  if (set.size >= MAX_TRACKED_RUNS) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(key);
}

function setBoundedMap<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  if (map.size >= MAX_TRACKED_RUNS) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function runKeyOf(threadId: ThreadId, runId: RunId): string {
  return `${threadId}:${runId}`;
}

type PointTuple = readonly [number, number];

type VerificationPlan =
  | { readonly kind: "none" }
  | {
      readonly kind: "points";
      readonly locs: ReadonlyArray<PointTuple>;
      readonly authorized: ReadonlyArray<VanatorPointInfo>;
    }
  | {
      readonly kind: "foreground";
      readonly process: string | null;
    }
  | {
      readonly kind: "launch";
      readonly name: string;
      readonly appId: string;
    }
  | {
      readonly kind: "window";
      readonly windowName: string | undefined;
      readonly handle: number;
      readonly process: string | null;
    };

interface ResolvedCall {
  readonly rewrittenArgs: Record<string, unknown>;
  readonly target: Target | undefined;
  readonly verify: VerificationPlan;
  readonly launchIdentity?: string;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function executableBaseName(executablePath: string): string {
  const trimmed = executablePath.trim();
  const slashIndex = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return slashIndex >= 0 ? trimmed.slice(slashIndex + 1) : trimmed;
}

function sameProcess(a: string | null | undefined, b: string | null | undefined): boolean {
  const normA = a && a.trim().length > 0 ? normalizeProcessName(a) : "";
  const normB = b && b.trim().length > 0 ? normalizeProcessName(b) : "";
  return normA === normB;
}

function samePointIdentity(before: VanatorPointInfo, after: VanatorPointInfo): boolean {
  return (
    sameProcess(before.process, after.process) &&
    (before.element_name ?? "") === (after.element_name ?? "") &&
    (before.control_type ?? "") === (after.control_type ?? "") &&
    before.is_password === after.is_password
  );
}

function pointToTarget(point: VanatorPointInfo): Target {
  const processName = nonEmptyString(point.process);
  const windowTitle = nonEmptyString(point.window_title);
  const elementName = nonEmptyString(point.element_name);
  const controlType = nonEmptyString(point.control_type);
  return {
    ...(processName === undefined ? {} : { processName }),
    ...(windowTitle === undefined ? {} : { windowTitle }),
    ...(elementName === undefined ? {} : { elementName }),
    ...(controlType === undefined ? {} : { controlType }),
    isPassword: point.is_password,
  };
}

/**
 * Merges multiple resolved points to the riskiest target:
 * any password flag wins; any missing or differing process yields no process (so unknown-target
 * floor asks); and the first sensitive wording in elementName or windowTitle wins.
 */
function mergePointsToRiskiestTarget(points: ReadonlyArray<VanatorPointInfo>): Target {
  if (points.length === 0) return {};
  if (points.length === 1) return pointToTarget(points[0]!);

  const isPassword = points.some((point) => point.is_password);

  let commonProcess: string | undefined;
  let processValid = true;
  for (const point of points) {
    const proc = nonEmptyString(point.process);
    if (proc === undefined) {
      processValid = false;
      break;
    }
    const normalized = normalizeProcessName(proc);
    if (commonProcess === undefined) {
      commonProcess = normalized;
    } else if (commonProcess !== normalized) {
      processValid = false;
      break;
    }
  }
  const processName = processValid ? nonEmptyString(points[0]!.process) : undefined;

  const sensitiveElement = points.find((point) =>
    hasSensitiveActionWording(point.element_name ?? undefined),
  )?.element_name;
  const elementName =
    nonEmptyString(sensitiveElement) ??
    nonEmptyString(points.find((p) => p.element_name)?.element_name);

  const sensitiveWindow = points.find((point) =>
    hasSensitiveActionWording(point.window_title ?? undefined),
  )?.window_title;
  const windowTitle =
    nonEmptyString(sensitiveWindow) ??
    nonEmptyString(points.find((p) => p.window_title)?.window_title);

  const passwordPoint = points.find((point) => point.is_password);
  const controlType = nonEmptyString(
    passwordPoint?.control_type ?? points.find((p) => p.control_type)?.control_type,
  );

  return {
    ...(processName === undefined ? {} : { processName }),
    ...(windowTitle === undefined ? {} : { windowTitle }),
    ...(elementName === undefined ? {} : { elementName }),
    ...(controlType === undefined ? {} : { controlType }),
    isPassword,
  };
}

function windowToTarget(win: VanatorWindowInfo | null): Target | undefined {
  if (win === null) return undefined;
  const processName = nonEmptyString(win.process);
  const windowTitle = nonEmptyString(win.title);
  if (processName === undefined && windowTitle === undefined) return undefined;
  return {
    ...(processName === undefined ? {} : { processName }),
    ...(windowTitle === undefined ? {} : { windowTitle }),
  };
}

function asPointTuple(value: unknown, label: string): Effect.Effect<PointTuple, DesktopToolError> {
  if (
    !Array.isArray(value) ||
    value.length !== 2 ||
    typeof value[0] !== "number" ||
    !Number.isFinite(value[0]) ||
    typeof value[1] !== "number" ||
    !Number.isFinite(value[1])
  ) {
    return Effect.fail(
      new DesktopToolError({
        code: "invalid_request",
        reason: `${label} must be a [x, y] coordinate pair.`,
      }),
    );
  }
  return Effect.succeed([value[0], value[1]] as const);
}

/** Strips internal Windows-MCP arguments that agents must never supply directly. */
function stripInternalArgs(raw: Record<string, unknown>): Record<string, unknown> {
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === "app_id" || key === "window_handle" || value === undefined) continue;
    cleaned[key] = value;
  }
  return cleaned;
}

export interface DesktopStatusResult {
  readonly runtime: DesktopRuntimeStatus;
  readonly level: DesktopLevel;
}

export interface DesktopStopThreadResult {
  readonly stopped: boolean;
}

export class DesktopActions extends Context.Service<
  DesktopActions,
  {
    readonly run: (
      scope: McpInvocationContext.McpInvocationScope,
      tool: DesktopWindowsMcpTool,
      rawArgs: Record<string, unknown>,
    ) => Effect.Effect<DesktopToolContent, DesktopToolError>;
    readonly status: (
      scope: McpInvocationContext.McpInvocationScope,
    ) => Effect.Effect<DesktopStatusResult, DesktopToolError>;
    readonly stopAll: (reason?: string) => Effect.Effect<DesktopStopAllResult>;
    readonly stopThread: (
      scope: McpInvocationContext.McpInvocationScope,
    ) => Effect.Effect<DesktopStopThreadResult, DesktopToolError>;
  }
>()("t3/vanator/desktop/DesktopActions") {}

export const requireDesktopCapability = (
  scope: McpInvocationContext.McpInvocationScope,
): Effect.Effect<McpInvocationContext.McpThreadInvocationScope, DesktopToolError> => {
  if (
    scope.thread === undefined ||
    scope.thread.subagent === true ||
    !scope.capabilities.has("desktop")
  ) {
    return Effect.fail(
      new DesktopToolError({
        code: "capability_denied",
        reason:
          "Agent desktop control is turned off for this environment or unavailable to this session. Turn on Agent desktop control in Settings > Integrations > Devices (Windows only); it applies when the agent session next starts.",
      }),
    );
  }
  return Effect.succeed(scope as McpInvocationContext.McpThreadInvocationScope);
};

const make = Effect.gen(function* () {
  const runtime = yield* DesktopRuntime.DesktopRuntime;
  const checkpoint = yield* PolicyCheckpoint.PolicyCheckpoint;
  const store = yield* VanatorStore.VanatorStore;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const codexCli = yield* CodexCliSessions.CodexCliSessions;
  const executionLock = yield* Semaphore.make(1);
  let globalStopSignal = Deferred.makeUnsafe<void>();
  let stopEpoch = 0;
  let lastGlobalStopAt = Number.NEGATIVE_INFINITY;
  const threadStopSignals = new Map<ThreadId, Deferred.Deferred<void>>();
  const activeDesktopRuns = new Map<ThreadId, RunId>();
  const stoppedRuns = new Set<string>();
  const failureStreaks = new Map<string, number>();
  let stopCommandSequence = 0;

  const threadStopSignalOf = (threadId: ThreadId) => {
    const existing = threadStopSignals.get(threadId);
    if (existing !== undefined) return existing;
    const fresh = Deferred.makeUnsafe<void>();
    threadStopSignals.set(threadId, fresh);
    return fresh;
  };

  const requireNotStopped = (runKey: string): Effect.Effect<void, DesktopToolError> =>
    stoppedRuns.has(runKey)
      ? Effect.fail(new DesktopToolError({ code: "stopped", reason: STOPPED_TOOL_REASON }))
      : Effect.void;

  // The MCP capability is fixed when a provider session opens; the setting is the live master
  // switch, so turning it off stops desktop actions in sessions that are already running.
  const requireDesktopEnabled = serverSettings.getSettings.pipe(
    Effect.map((settings) => settings.enableAgentDesktopAccess),
    Effect.orElseSucceed(() => false),
    Effect.flatMap((enabled) =>
      enabled
        ? Effect.void
        : Effect.fail(
            new DesktopToolError({
              code: "capability_denied",
              reason: "Agent desktop control is turned off in Settings.",
            }),
          ),
    ),
  );

  const callResolveApp = (name: string) =>
    runtime.callTool({ name: "VanatorResolveApp", arguments: { name } }).pipe(
      Effect.mapError(
        (error) => new DesktopToolError({ code: "runtime_failed", reason: error.detail }),
      ),
      Effect.flatMap(parseVanatorResolveApp),
    );

  const callResolveTarget = (args: Record<string, unknown>) =>
    runtime.callTool({ name: "VanatorResolveTarget", arguments: args }).pipe(
      Effect.mapError(
        (error) => new DesktopToolError({ code: "runtime_failed", reason: error.detail }),
      ),
      Effect.flatMap(parseVanatorResolveTarget),
    );

  const readPostActionForeground = callResolveTarget({}).pipe(
    Effect.map((resolved) => {
      const fg = resolved.foreground;
      if (fg === null) return undefined;
      const title = fg.title?.trim() ?? "";
      const proc = fg.process?.trim() ?? "";
      if (title.length === 0 && proc.length === 0) return undefined;
      return `After: foreground "${title}" (${proc || "unknown"})`;
    }),
    Effect.orElseSucceed(() => undefined),
  );

  const resolveSinglePointTool = Effect.fn("DesktopActions.resolveSinglePoint")(function* (
    tool: DesktopWindowsMcpTool,
    args: Record<string, unknown>,
  ): Effect.fn.Return<ResolvedCall, DesktopToolError> {
    const hasLoc = args.loc !== undefined;
    const hasLabel = args.label !== undefined;
    const hasFromLoc = tool === "Move" && args.from_loc !== undefined;

    // Scroll allows omitting both loc and label to scroll at the current mouse position.
    if (tool === "Scroll" && !hasLoc && !hasLabel) {
      const resolved = yield* callResolveTarget({});
      return {
        rewrittenArgs: args,
        target: windowToTarget(resolved.foreground),
        verify: { kind: "foreground", process: resolved.foreground?.process ?? null },
      };
    }

    if (!hasLoc && !hasLabel) {
      return yield* new DesktopToolError({
        code: "invalid_request",
        reason: `${tool} requires either loc or label.`,
      });
    }

    let resolvedLoc: PointTuple;
    let mainPoint: VanatorPointInfo;

    if (hasLabel) {
      if (typeof args.label !== "number" || !Number.isInteger(args.label)) {
        return yield* new DesktopToolError({
          code: "invalid_request",
          reason: "label must be an integer.",
        });
      }
      const res = yield* callResolveTarget({ label: args.label });
      const pt = res.points[0];
      if (pt === undefined) {
        return yield* new DesktopToolError({
          code: "resolution_failed",
          reason: `Could not resolve element label ${args.label}. Take a fresh desktop_snapshot and retry.`,
        });
      }
      resolvedLoc = pt.loc;
      mainPoint = pt;
    } else {
      const locTuple = yield* asPointTuple(args.loc, "loc");
      const res = yield* callResolveTarget({ loc: [...locTuple] });
      const pt = res.points[0];
      if (pt === undefined) {
        return yield* new DesktopToolError({
          code: "resolution_failed",
          reason: "Could not resolve target coordinates.",
        });
      }
      resolvedLoc = pt.loc;
      mainPoint = pt;
    }

    const rewrittenArgs: Record<string, unknown> = { ...args, loc: [...resolvedLoc] };
    delete rewrittenArgs.label;

    if (hasFromLoc) {
      const fromTuple = yield* asPointTuple(args.from_loc, "from_loc");
      const dragRes = yield* callResolveTarget({ locs: [[...fromTuple], [...resolvedLoc]] });
      if (dragRes.points.length !== 2) {
        return yield* new DesktopToolError({
          code: "resolution_failed",
          reason: "Could not resolve both drag endpoints.",
        });
      }
      rewrittenArgs.from_loc = [...fromTuple];
      return {
        rewrittenArgs,
        target: mergePointsToRiskiestTarget(dragRes.points),
        verify: {
          kind: "points",
          locs: [fromTuple, resolvedLoc],
          authorized: dragRes.points,
        },
      };
    }

    return {
      rewrittenArgs,
      target: pointToTarget(mainPoint),
      verify: {
        kind: "points",
        locs: [resolvedLoc],
        authorized: [mainPoint],
      },
    };
  });

  const resolveMultiSelect = Effect.fn("DesktopActions.resolveMultiSelect")(function* (
    args: Record<string, unknown>,
  ): Effect.fn.Return<ResolvedCall, DesktopToolError> {
    const rawLocs = args.locs;
    const rawLabels = args.labels;
    if (rawLocs === undefined && rawLabels === undefined) {
      return yield* new DesktopToolError({
        code: "invalid_request",
        reason: "MultiSelect requires either locs or labels.",
      });
    }

    const resolvedPoints: Array<VanatorPointInfo> = [];
    if (rawLocs !== undefined) {
      if (!Array.isArray(rawLocs)) {
        return yield* new DesktopToolError({
          code: "invalid_request",
          reason: "locs must be an array of [x, y] coordinate pairs.",
        });
      }
      if (rawLocs.length > 0) {
        const tuples: Array<PointTuple> = [];
        for (const entry of rawLocs) {
          tuples.push(yield* asPointTuple(entry, "locs entry"));
        }
        const res = yield* callResolveTarget({ locs: tuples.map(([x, y]) => [x, y]) });
        if (res.points.length !== tuples.length) {
          return yield* new DesktopToolError({
            code: "resolution_failed",
            reason: "Could not resolve all MultiSelect coordinates.",
          });
        }
        resolvedPoints.push(...res.points);
      }
    }

    if (rawLabels !== undefined) {
      if (
        !Array.isArray(rawLabels) ||
        !rawLabels.every((v) => typeof v === "number" && Number.isInteger(v))
      ) {
        return yield* new DesktopToolError({
          code: "invalid_request",
          reason: "labels must be an array of integer element labels.",
        });
      }
      if (rawLabels.length > 0) {
        const res = yield* callResolveTarget({ labels: rawLabels });
        if (res.points.length !== rawLabels.length) {
          return yield* new DesktopToolError({
            code: "resolution_failed",
            reason:
              "Could not resolve all MultiSelect labels. Take a fresh desktop_snapshot and retry.",
          });
        }
        resolvedPoints.push(...res.points);
      }
    }

    if (resolvedPoints.length === 0) {
      return yield* new DesktopToolError({
        code: "invalid_request",
        reason: "MultiSelect requires at least one coordinate or label.",
      });
    }

    const rewrittenLocs = resolvedPoints.map((pt) => [...pt.loc] as [number, number]);
    const rewrittenArgs: Record<string, unknown> = { ...args, locs: rewrittenLocs };
    delete rewrittenArgs.labels;

    return {
      rewrittenArgs,
      target: mergePointsToRiskiestTarget(resolvedPoints),
      verify: {
        kind: "points",
        locs: resolvedPoints.map((pt) => pt.loc),
        authorized: resolvedPoints,
      },
    };
  });

  const resolveMultiEdit = Effect.fn("DesktopActions.resolveMultiEdit")(function* (
    args: Record<string, unknown>,
  ): Effect.fn.Return<ResolvedCall, DesktopToolError> {
    const rawLocs = args.locs;
    const rawLabels = args.labels;
    if (rawLocs === undefined && rawLabels === undefined) {
      return yield* new DesktopToolError({
        code: "invalid_request",
        reason: "MultiEdit requires either locs or labels.",
      });
    }

    const resolvedPoints: Array<VanatorPointInfo> = [];
    const rewrittenLocs: Array<[number, number, string]> = [];

    if (rawLocs !== undefined) {
      if (!Array.isArray(rawLocs)) {
        return yield* new DesktopToolError({
          code: "invalid_request",
          reason: "locs must be an array of [x, y, text] entries.",
        });
      }
      if (rawLocs.length > 0) {
        const coords: Array<PointTuple> = [];
        const texts: Array<string> = [];
        for (const entry of rawLocs) {
          if (
            !Array.isArray(entry) ||
            entry.length !== 3 ||
            typeof entry[0] !== "number" ||
            !Number.isFinite(entry[0]) ||
            typeof entry[1] !== "number" ||
            !Number.isFinite(entry[1]) ||
            typeof entry[2] !== "string"
          ) {
            return yield* new DesktopToolError({
              code: "invalid_request",
              reason: "Each MultiEdit locs entry must be [x, y, text].",
            });
          }
          coords.push([entry[0], entry[1]]);
          texts.push(entry[2]);
        }
        const res = yield* callResolveTarget({ locs: coords.map(([x, y]) => [x, y]) });
        if (res.points.length !== coords.length) {
          return yield* new DesktopToolError({
            code: "resolution_failed",
            reason: "Could not resolve all MultiEdit coordinates.",
          });
        }
        for (let i = 0; i < res.points.length; i += 1) {
          const pt = res.points[i]!;
          resolvedPoints.push(pt);
          rewrittenLocs.push([pt.loc[0], pt.loc[1], texts[i]!]);
        }
      }
    }

    if (rawLabels !== undefined) {
      if (!Array.isArray(rawLabels)) {
        return yield* new DesktopToolError({
          code: "invalid_request",
          reason: "labels must be an array of [label, text] entries.",
        });
      }
      if (rawLabels.length > 0) {
        const labelIds: Array<number> = [];
        const texts: Array<string> = [];
        for (const entry of rawLabels) {
          if (
            !Array.isArray(entry) ||
            entry.length !== 2 ||
            typeof entry[0] !== "number" ||
            !Number.isInteger(entry[0]) ||
            typeof entry[1] !== "string"
          ) {
            return yield* new DesktopToolError({
              code: "invalid_request",
              reason: "Each MultiEdit labels entry must be [label, text].",
            });
          }
          labelIds.push(entry[0]);
          texts.push(entry[1]);
        }
        const res = yield* callResolveTarget({ labels: labelIds });
        if (res.points.length !== labelIds.length) {
          return yield* new DesktopToolError({
            code: "resolution_failed",
            reason:
              "Could not resolve all MultiEdit labels. Take a fresh desktop_snapshot and retry.",
          });
        }
        for (let i = 0; i < res.points.length; i += 1) {
          const pt = res.points[i]!;
          resolvedPoints.push(pt);
          rewrittenLocs.push([pt.loc[0], pt.loc[1], texts[i]!]);
        }
      }
    }

    if (resolvedPoints.length === 0) {
      return yield* new DesktopToolError({
        code: "invalid_request",
        reason: "MultiEdit requires at least one target entry.",
      });
    }

    const rewrittenArgs: Record<string, unknown> = { ...args, locs: rewrittenLocs };
    delete rewrittenArgs.labels;

    return {
      rewrittenArgs,
      target: mergePointsToRiskiestTarget(resolvedPoints),
      verify: {
        kind: "points",
        locs: resolvedPoints.map((pt) => pt.loc),
        authorized: resolvedPoints,
      },
    };
  });

  const resolveApp = Effect.fn("DesktopActions.resolveApp")(function* (
    args: Record<string, unknown>,
  ): Effect.fn.Return<ResolvedCall, DesktopToolError> {
    const mode = nonEmptyString(args.mode)?.toLowerCase() ?? "launch";
    if (mode === "launch_executable") {
      return {
        rewrittenArgs: { ...args, mode: "launch_executable" },
        target: undefined,
        verify: { kind: "none" },
      };
    }

    if (mode === "launch") {
      const name = nonEmptyString(args.name);
      if (name === undefined) {
        return yield* new DesktopToolError({
          code: "invalid_request",
          reason: 'App(mode="launch") requires a non-empty name.',
        });
      }
      const resolved = yield* callResolveApp(name);
      if (resolved.ambiguous) {
        const closestHint =
          resolved.closest !== null ? ` Closest entry: "${resolved.closest.name}".` : "";
        return yield* new DesktopToolError({
          code: "resolution_failed",
          reason: `App name "${name}" is ambiguous in the Start Menu and matches multiple applications.${closestHint} Ask the user which app to launch.`,
        });
      }
      if (resolved.exact === null) {
        const closestHint =
          resolved.closest !== null
            ? ` Closest match is "${resolved.closest.name}". Ask the user to confirm the exact app name.`
            : " Ask the user to confirm the exact app name.";
        return yield* new DesktopToolError({
          code: "resolution_failed",
          reason: `No exact Start Menu app named "${name}" was found.${closestHint}`,
        });
      }
      const exact = resolved.exact;
      const rewrittenArgs: Record<string, unknown> = {
        ...args,
        mode: "launch",
        name: exact.name,
        app_id: exact.app_id,
      };
      const targetProcess =
        exact.executable !== null && exact.executable.trim().length > 0
          ? executableBaseName(exact.executable)
          : undefined;
      return {
        rewrittenArgs,
        target: targetProcess === undefined ? undefined : { processName: targetProcess },
        verify: { kind: "launch", name: exact.name, appId: exact.app_id },
        launchIdentity: nonEmptyString(exact.executable) ?? exact.app_id,
      };
    }

    if (mode === "switch" || mode === "resize") {
      const windowName = nonEmptyString(args.name);
      if (mode === "switch" && windowName === undefined) {
        return yield* new DesktopToolError({
          code: "invalid_request",
          reason: 'App(mode="switch") requires a window name.',
        });
      }
      const resolved = yield* callResolveTarget(
        windowName === undefined ? {} : { window_name: windowName },
      );
      const matchedWindow = windowName === undefined ? resolved.foreground : resolved.window;
      if (matchedWindow === null || matchedWindow.handle === null) {
        return yield* new DesktopToolError({
          code: "resolution_failed",
          reason:
            windowName === undefined
              ? "No active foreground window could be resolved."
              : `No open window matched "${windowName}".`,
        });
      }
      const rewrittenArgs: Record<string, unknown> = {
        ...args,
        mode,
        window_handle: matchedWindow.handle,
      };
      return {
        rewrittenArgs,
        target: windowToTarget(matchedWindow),
        verify: {
          kind: "window",
          windowName,
          handle: matchedWindow.handle,
          process: matchedWindow.process,
        },
      };
    }

    return yield* new DesktopToolError({
      code: "invalid_request",
      reason: `Unsupported App mode "${mode}".`,
    });
  });

  const resolveCall = Effect.fn("DesktopActions.resolveCall")(function* (
    tool: DesktopWindowsMcpTool,
    rawArgs: Record<string, unknown>,
  ): Effect.fn.Return<ResolvedCall, DesktopToolError> {
    const args = stripInternalArgs(rawArgs);
    if (OBSERVE_TOOLS.has(tool)) {
      return { rewrittenArgs: args, target: undefined, verify: { kind: "none" } };
    }
    if (SINGLE_POINT_TOOLS.has(tool)) {
      return yield* resolveSinglePointTool(tool, args);
    }
    if (tool === "MultiSelect") {
      return yield* resolveMultiSelect(args);
    }
    if (tool === "MultiEdit") {
      return yield* resolveMultiEdit(args);
    }
    if (tool === "Shortcut" || tool === "Clipboard") {
      const resolved = yield* callResolveTarget({});
      return {
        rewrittenArgs: args,
        target: windowToTarget(resolved.foreground),
        verify: { kind: "foreground", process: resolved.foreground?.process ?? null },
      };
    }
    if (tool === "App") {
      return yield* resolveApp(args);
    }
    return { rewrittenArgs: args, target: undefined, verify: { kind: "none" } };
  });

  const verifyTargetUnchanged = Effect.fn("DesktopActions.verifyTargetUnchanged")(function* (
    plan: VerificationPlan,
  ): Effect.fn.Return<boolean, DesktopToolError> {
    switch (plan.kind) {
      case "none":
        return true;
      case "points": {
        const current = yield* callResolveTarget(
          plan.locs.length === 1
            ? { loc: [...plan.locs[0]!] }
            : { locs: plan.locs.map(([x, y]) => [x, y]) },
        ).pipe(Effect.option);
        if (current._tag === "None") return false;
        const points = current.value.points;
        if (points.length !== plan.authorized.length) return false;
        for (let i = 0; i < points.length; i += 1) {
          if (!samePointIdentity(plan.authorized[i]!, points[i]!)) return false;
        }
        return true;
      }
      case "foreground": {
        const current = yield* callResolveTarget({}).pipe(Effect.option);
        if (current._tag === "None") return false;
        return sameProcess(plan.process, current.value.foreground?.process ?? null);
      }
      case "launch": {
        const current = yield* callResolveApp(plan.name).pipe(Effect.option);
        if (current._tag === "None") return false;
        return (
          !current.value.ambiguous &&
          current.value.exact !== null &&
          current.value.exact.app_id === plan.appId
        );
      }
      case "window": {
        const current = yield* callResolveTarget(
          plan.windowName === undefined ? {} : { window_name: plan.windowName },
        ).pipe(Effect.option);
        if (current._tag === "None") return false;
        const matched =
          plan.windowName === undefined ? current.value.foreground : current.value.window;
        return (
          matched !== null &&
          matched.handle === plan.handle &&
          sameProcess(plan.process, matched.process)
        );
      }
    }
  });

  // Refusals before the checkpoint never reach authorize(), so they are audited here.
  const auditPreCheckpointRefusal = (
    rawScope: McpInvocationContext.McpInvocationScope,
    tool: DesktopWindowsMcpTool,
    rawArgs: Record<string, unknown>,
    error: DesktopToolError,
  ) => {
    const thread = rawScope.thread;
    if (thread === undefined) return Effect.void;
    const args = stripInternalArgs(rawArgs);
    return store
      .appendAction({
        threadId: thread.threadId,
        providerInstanceId: thread.providerInstanceId,
        tool,
        mode: nonEmptyString(args.mode) ?? null,
        riskClass: decide({
          tool,
          args,
          level: "read",
          allowlist: [],
          sensitiveApps: [],
          screenshotConsent: false,
        }).class,
        args,
        targetProcess: null,
        decision: "refuse",
        floorRule: error.code,
        approver: "policy",
        outcome: "refused",
      })
      .pipe(
        Effect.asVoid,
        Effect.catch((auditError) =>
          Effect.logWarning("Could not audit desktop refusal before the checkpoint", {
            code: error.code,
            error: auditError.message,
          }),
        ),
      );
  };

  const run: DesktopActions["Service"]["run"] = Effect.fn("DesktopActions.run")(
    function* (rawScope, tool, rawArgs) {
      const progress = { checkpointed: false };
      return yield* runChecked(rawScope, tool, rawArgs, progress).pipe(
        Effect.tapError((error) =>
          progress.checkpointed
            ? Effect.void
            : auditPreCheckpointRefusal(rawScope, tool, rawArgs, error),
        ),
      );
    },
  );

  const runChecked = Effect.fn("DesktopActions.runChecked")(function* (
    rawScope: McpInvocationContext.McpInvocationScope,
    tool: DesktopWindowsMcpTool,
    rawArgs: Record<string, unknown>,
    progress: { checkpointed: boolean },
  ) {
    // A call already under way when a global stop lands must not act after it.
    const entryStopEpoch = yield* Effect.sync(() => stopEpoch);
    // 1. Require desktop capability and an active run owned by the caller's provider instance.
    const scope = yield* requireDesktopCapability(rawScope);
    yield* requireDesktopEnabled;
    const threadId = scope.thread.threadId;
    const parent = yield* threadManagement.getThreadRecords(threadId, ["runs"]).pipe(
      Effect.mapError(
        () =>
          new DesktopToolError({
            code: "parent_not_active",
            reason: "Could not read the active run for this thread.",
          }),
      ),
    );
    const activeRun = ThreadManagementService.latestActiveRun(parent);
    if (
      activeRun === undefined ||
      activeRun.rootNodeId === null ||
      activeRun.providerInstanceId !== scope.thread.providerInstanceId
    ) {
      return yield* new DesktopToolError({
        code: "parent_not_active",
        reason: "Desktop actions require an active run owned by this MCP provider session.",
      });
    }
    const rootNodeId = activeRun.rootNodeId;

    const runKey = runKeyOf(threadId, activeRun.id);
    // One synchronous step, so stopAll either sees this run or this run sees the stop.
    const signals = yield* Effect.sync(() => {
      // A run that began before the last global stop stays stopped, even if it had not yet
      // touched the desktop when the stop landed; a run started after it resumes. A run with no
      // start time falls back to its request time, and fails closed when it has neither.
      const runStartedAt = activeRun.startedAt ?? activeRun.requestedAt;
      const predatesStop =
        runStartedAt == null
          ? lastGlobalStopAt !== Number.NEGATIVE_INFINITY
          : DateTime.toEpochMillis(runStartedAt) <= lastGlobalStopAt;
      if (predatesStop) addBoundedSet(stoppedRuns, runKey);
      if (predatesStop || stopEpoch !== entryStopEpoch) return undefined;
      if (stoppedRuns.has(runKey)) return undefined;
      activeDesktopRuns.set(threadId, activeRun.id);
      return { globalSignal: globalStopSignal, threadSignal: threadStopSignalOf(threadId) };
    });
    if (signals === undefined) {
      return yield* new DesktopToolError({ code: "stopped", reason: STOPPED_TOOL_REASON });
    }
    const { globalSignal, threadSignal } = signals;

    const isObserve = OBSERVE_TOOLS.has(tool);
    const recordFailure = (error: DesktopToolError) => {
      if (
        !isObserve &&
        !stoppedRuns.has(runKey) &&
        (error.code === "runtime_failed" || error.code === "target_changed")
      ) {
        setBoundedMap(failureStreaks, runKey, (failureStreaks.get(runKey) ?? 0) + 1);
      }
    };

    const body = Effect.gen(function* () {
      // 2. Start Windows-MCP runtime (idempotent).
      yield* runtime.start.pipe(
        Effect.mapError(
          (error) => new DesktopToolError({ code: "runtime_failed", reason: error.detail }),
        ),
      );

      // 3. Resolve real target and rewrite args (approved args === executed args).
      const resolved = yield* resolveCall(tool, rawArgs);

      // 4. Policy checkpoint (outside execution lock so approval waits never block other calls).
      const streak = isObserve ? 0 : (failureStreaks.get(runKey) ?? 0);
      const forceAsk =
        !isObserve && streak >= REPEATED_FAILURE_THRESHOLD
          ? {
              floorRule: REPEATED_FAILURE_FLOOR_RULE,
              reason: REPEATED_FAILURE_REASON,
            }
          : undefined;
      const auth = yield* checkpoint
        .authorize({
          threadId,
          runId: activeRun.id,
          nodeId: rootNodeId,
          providerInstanceId: scope.thread.providerInstanceId,
          tool,
          args: resolved.rewrittenArgs,
          ...(resolved.target === undefined ? {} : { target: resolved.target }),
          ...(resolved.launchIdentity === undefined
            ? {}
            : { launchIdentity: resolved.launchIdentity }),
          ...(forceAsk === undefined ? {} : { forceAsk }),
        })
        .pipe(
          Effect.mapError(
            (error) => new DesktopToolError({ code: "checkpoint_failed", reason: error.message }),
          ),
        );
      progress.checkpointed = true;

      // 5. Declined or refused: nothing executes.
      if (!auth.allowed) {
        return yield* new DesktopToolError({
          code: "policy_denied",
          reason: auth.reason,
        });
      }
      if (forceAsk !== undefined) {
        failureStreaks.delete(runKey);
      }

      // 6. Execute under the per-environment execution lock after re-verifying target identity.
      const content = yield* executionLock.withPermits(1)(
        Effect.gen(function* () {
          yield* requireNotStopped(runKey);
          const unchanged = yield* verifyTargetUnchanged(resolved.verify);
          if (!unchanged) {
            const riskClass = decide({
              tool,
              args: resolved.rewrittenArgs,
              ...(resolved.target === undefined ? {} : { target: resolved.target }),
              level: "read",
              allowlist: [],
              sensitiveApps: [],
              screenshotConsent: false,
            }).class;
            const rawTargetProcess = nonEmptyString(resolved.target?.processName);
            yield* store
              .appendAction({
                threadId,
                providerInstanceId: scope.thread.providerInstanceId,
                tool,
                mode: nonEmptyString(resolved.rewrittenArgs.mode) ?? null,
                riskClass,
                args: resolved.rewrittenArgs,
                targetProcess:
                  rawTargetProcess === undefined ? null : normalizeProcessName(rawTargetProcess),
                decision: "refuse",
                floorRule: "target_changed",
                approver: "policy",
                outcome: "refused",
              })
              .pipe(
                Effect.catch((error) =>
                  Effect.logWarning("Could not audit target_changed desktop refusal", {
                    error: error.message,
                  }),
                ),
              );
            return yield* new DesktopToolError({
              code: "target_changed",
              reason:
                "The desktop target changed after authorization and before execution. Take a fresh desktop_snapshot and retry.",
            });
          }

          yield* requireDesktopEnabled;
          yield* requireNotStopped(runKey);
          // The user may have stopped the thread while the action waited for approval or the lock.
          const stillActive = yield* threadManagement.getThreadRecords(threadId, ["runs"]).pipe(
            Effect.map((records) => {
              const current = ThreadManagementService.latestActiveRun(records);
              return current?.id === activeRun.id && current.rootNodeId === rootNodeId;
            }),
            Effect.orElseSucceed(() => false),
          );
          if (!stillActive) {
            return yield* new DesktopToolError({
              code: "parent_not_active",
              reason: "The run ended before this desktop action could execute.",
            });
          }
          const result = yield* runtime
            .callTool({ name: tool, arguments: resolved.rewrittenArgs })
            .pipe(
              Effect.mapError(
                (error) => new DesktopToolError({ code: "runtime_failed", reason: error.detail }),
              ),
            );

          // 7. Return text and image content without logging raw args or typed text.
          const extracted = extractCallToolContent(result);
          if (result.isError === true) {
            return yield* new DesktopToolError({
              code: "runtime_failed",
              reason: extracted.text.trim() || `Desktop tool "${tool}" returned an error.`,
            });
          }
          if (isObserve) {
            return extracted;
          }
          const afterLine = yield* readPostActionForeground;
          if (afterLine === undefined) {
            return extracted;
          }
          return {
            ...extracted,
            text: extracted.text.length > 0 ? `${extracted.text}\n${afterLine}` : afterLine,
          };
        }),
      );

      if (!isObserve) {
        failureStreaks.delete(runKey);
      }
      return content;
    }).pipe(Effect.tapError((error) => Effect.sync(() => recordFailure(error))));

    const stopTrigger = Effect.raceFirst(
      Deferred.await(globalSignal),
      Deferred.await(threadSignal),
    ).pipe(
      Effect.andThen(
        Effect.fail(new DesktopToolError({ code: "stopped", reason: STOPPED_TOOL_REASON })),
      ),
    );

    return yield* Effect.raceFirst(body, stopTrigger);
  });

  const stopAll: DesktopActions["Service"]["stopAll"] = Effect.fn("DesktopActions.stopAll")(
    function* (reason) {
      const stopReason = nonEmptyString(reason) ?? DEFAULT_STOP_REASON;
      const stoppedAt = yield* Clock.currentTimeMillis;
      // Marking runs and swapping signals is one synchronous step, so no run slips between them.
      // A global stop covers every thread, so the per-thread signals are spent with it.
      const { affected, prevGlobal, prevThreadSignals } = yield* Effect.sync(() => {
        const affected = [...activeDesktopRuns.entries()];
        activeDesktopRuns.clear();
        for (const [threadId, runId] of affected) {
          addBoundedSet(stoppedRuns, runKeyOf(threadId, runId));
        }
        stopEpoch += 1;
        lastGlobalStopAt = stoppedAt;
        const prevGlobal = globalStopSignal;
        globalStopSignal = Deferred.makeUnsafe<void>();
        const prevThreadSignals = [...threadStopSignals.values()];
        threadStopSignals.clear();
        return { affected, prevGlobal, prevThreadSignals };
      });
      // Complete the previous signals before forceStop so in-flight actions interrupt right away.
      yield* Deferred.succeed(prevGlobal, undefined);
      yield* Effect.forEach(prevThreadSignals, (signal) => Deferred.succeed(signal, undefined), {
        discard: true,
      });

      const interruptThreadRun = Effect.fn("DesktopActions.interruptThreadRun")(
        function* ([threadId, runId]: readonly [ThreadId, RunId]) {
          const [records, shell] = yield* Effect.all([
            threadManagement.getThreadRecords(threadId, ["runs"]),
            threadManagement.getThreadShell(threadId),
          ]);
          const currentRun = ThreadManagementService.latestActiveRun(records);
          if (shell === null || currentRun?.id !== runId) {
            return false;
          }
          const now = yield* Clock.currentTimeMillis;
          const result = yield* threadManagement.interruptThread({
            projectId: shell.projectId,
            commandId: CommandId.make(
              `desktop-stop:${threadId}:${runId}:${now}:${++stopCommandSequence}`,
            ),
            threadId,
            runId,
            reason: stopReason,
          });
          return result.type === "interrupt_requested";
        },
        (effect, [threadId, runId]) =>
          effect.pipe(
            Effect.catch((error) =>
              Effect.logWarning("Could not interrupt thread during desktop stopAll", {
                threadId,
                runId,
                error: error instanceof Error ? error.message : String(error),
              }).pipe(Effect.as(false)),
            ),
          ),
      );

      const [, codexCliStop, interruptedFlags] = yield* Effect.all(
        [
          runtime.forceStop,
          codexCli.stopAll,
          Effect.forEach(affected, interruptThreadRun, { concurrency: "unbounded" }),
        ],
        { concurrency: "unbounded" },
      );

      const stoppedThreads = interruptedFlags.filter(Boolean).length;
      return {
        stoppedThreads,
        ...(codexCliStop.residualPids.length > 0
          ? { residualPids: codexCliStop.residualPids }
          : {}),
      };
    },
    // A caller that goes away (a closed WebSocket) must not leave a stop half applied.
    Effect.uninterruptible,
  );

  const stopThread: DesktopActions["Service"]["stopThread"] = Effect.fn(
    "DesktopActions.stopThread",
  )(function* (rawScope) {
    const scope = yield* requireDesktopCapability(rawScope);
    const threadId = scope.thread.threadId;
    const parent = yield* threadManagement.getThreadRecords(threadId, ["runs"]).pipe(
      Effect.mapError(
        () =>
          new DesktopToolError({
            code: "parent_not_active",
            reason: "Could not read the active run for this thread.",
          }),
      ),
    );
    const activeRun = ThreadManagementService.latestActiveRun(parent);
    if (
      activeRun === undefined ||
      activeRun.rootNodeId === null ||
      activeRun.providerInstanceId !== scope.thread.providerInstanceId
    ) {
      return yield* new DesktopToolError({
        code: "parent_not_active",
        reason: "Desktop actions require an active run owned by this MCP provider session.",
      });
    }

    addBoundedSet(stoppedRuns, runKeyOf(threadId, activeRun.id));
    if (activeDesktopRuns.get(threadId) === activeRun.id) {
      activeDesktopRuns.delete(threadId);
    }

    const prevThreadSignal = threadStopSignals.get(threadId);
    threadStopSignals.delete(threadId);
    if (prevThreadSignal !== undefined) {
      yield* Deferred.succeed(prevThreadSignal, undefined);
    }

    return { stopped: true };
  });

  const status: DesktopActions["Service"]["status"] = Effect.fn("DesktopActions.status")(
    function* (rawScope) {
      const scope = yield* requireDesktopCapability(rawScope);
      const threadId: ThreadId = scope.thread.threadId;
      const [runtimeStatus, level] = yield* Effect.all([
        runtime.status,
        store.getLevel(threadId).pipe(
          Effect.mapError(
            () =>
              new DesktopToolError({
                code: "checkpoint_failed",
                reason: "Could not read the desktop policy level for this thread.",
              }),
          ),
        ),
      ]);
      return { runtime: runtimeStatus, level };
    },
  );

  return DesktopActions.of({ run, status, stopAll, stopThread });
});

export const layer = Layer.effect(DesktopActions, make);
