import type {
  ProjectId,
  ProjectRuntimeId,
  ProjectRuntimeTarget,
  ServerSettings,
} from "@t3tools/contracts";
import { projectRuntimeRoutes } from "@t3tools/shared/projectRuntimes";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { makeFindOwningProject, type OwningProject } from "../../project/owningProject.ts";
import { ProcessRunner } from "../../processRunner.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { ProjectRuntimeResolver } from "../ProjectRuntimeResolver.ts";
import { RuntimeService } from "../RuntimeService.ts";
import { runtimeKey, stopInsideRuntime, type RuntimeProcessMarker } from "../runtimeExec.ts";
import {
  classifyGitInvocation,
  gitInvocationRunsHooks,
  parseGitInvocation,
  type GitCommandKind,
} from "./gitCommandKind.ts";
import { gitTempDirectory } from "./gitTempDirectory.ts";

const NULL_LOCATION_TTL_MS = 60_000;
// A project can be removed or moved and its folder reused without any event reaching the router.
// Ten minutes bounds how long git routes by a stale answer; a lookup is a few reads and one query.
const LOCATION_TTL_MS = 10 * 60_000;
const RESOLUTION_TTL_MS = 60_000;
const LOCATION_CACHE_LIMIT = 2_000;

export class RuntimeGitUnavailableError extends Schema.TaggedError<RuntimeGitUnavailableError>()(
  "RuntimeGitUnavailableError",
  {
    runtimeId: Schema.String,
    runtimeName: Schema.String,
    projectRoot: Schema.String,
    reason: Schema.Literals(["stopped", "failed", "start-failed", "start-not-approved"]),
    detail: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    const settingsPath = `Settings → Runtimes → ${this.runtimeName}`;
    const detail = this.detail === undefined ? "" : ` ${this.detail.trim()}`;
    switch (this.reason) {
      case "stopped":
        return `Git can't run in ${this.runtimeName} because it is stopped. Start it, or change how git runs while it is stopped in ${settingsPath}.${detail}`;
      case "failed":
        return `Git can't run in ${this.runtimeName} because the runtime itself failed. Check it in ${settingsPath}, then try again.${detail}`;
      case "start-failed":
        return `Git can't run in ${this.runtimeName} because it could not be started. Check it in ${settingsPath}, then try again.${detail}`;
      case "start-not-approved":
        return `Git can't run in ${this.runtimeName} because it is stopped. Start it from thread details or the Runtime tab, then try again.`;
    }
  }
}

export interface RoutedGitPlan {
  readonly _tag: "routed";
  readonly target: ProjectRuntimeTarget;
  readonly kind: GitCommandKind;
  readonly subcommand: string | undefined;
  readonly effectiveDirectory: string;
  readonly gitWhenStopped: "start" | "host" | "fail";
  readonly fallback: "none" | "start";
}

export type GitRoutePlan =
  | { readonly _tag: "host"; readonly fallback: "none" | "host" }
  | RoutedGitPlan;

export interface RuntimeGitFailure {
  /** What a read-only call does next; a mutating call always fails. */
  readonly fallback: "host" | "start" | "fail";
  readonly error: RuntimeGitUnavailableError;
}

export interface RoutedGitProject {
  readonly projectRoot: string;
  readonly runtimeId: ProjectRuntimeId;
  readonly runtimeName: string;
  readonly gitCommonDir: string;
}

export interface GitRuntimeRouter {
  /** False while no runtime is configured, so git spawns can skip the router without tracing. */
  readonly active: () => boolean;
  readonly plan: (input: {
    readonly args: ReadonlyArray<string>;
    readonly cwd: string | undefined;
  }) => Effect.Effect<GitRoutePlan, RuntimeGitUnavailableError>;
  readonly runtimeFailed: (
    plan: RoutedGitPlan,
    exit: { readonly code: number | null; readonly stderr: string },
  ) => Effect.Effect<RuntimeGitFailure>;
  readonly restart: (plan: RoutedGitPlan) => Effect.Effect<void, RuntimeGitUnavailableError>;
  readonly stop: (
    target: ProjectRuntimeTarget,
    marker: RuntimeProcessMarker,
  ) => Effect.Effect<void>;
  readonly routedProject: (cwd: string) => Effect.Effect<RoutedGitProject | undefined>;
  /** Whether a read-only git call in `cwd` would run in the runtime now, starting nothing. */
  readonly routesReadsToRuntime: (cwd: string) => Effect.Effect<boolean>;
  /**
   * A folder both the host and the runtime see, next to the repository's own data, for git temp
   * files that would otherwise sit in a host-only folder.
   */
  readonly tempDirectory: (cwd: string) => Effect.Effect<string | undefined>;
}

/**
 * The layers that spawn git are built before the services that know about runtimes, so the
 * router is installed here once it exists. Until then all git runs on the host.
 */
export const GitRuntimeRouterSlot = Context.Reference<{ current: GitRuntimeRouter | undefined }>(
  "t3/projectRuntimes/git/GitRuntimeRouterSlot",
  { defaultValue: () => ({ current: undefined }) },
);

/** The worktree check needs git on the host even for a project that runs git in a runtime. */
export const GitOnHost = Context.Reference<boolean>("t3/projectRuntimes/git/GitOnHost", {
  defaultValue: () => false,
});

export const unavailableError = (
  target: Pick<ProjectRuntimeTarget, "runtimeId" | "runtime" | "projectRoot">,
  reason: RuntimeGitUnavailableError["reason"],
  detail?: string,
) =>
  new RuntimeGitUnavailableError({
    runtimeId: target.runtimeId,
    runtimeName: target.runtime.displayName,
    projectRoot: target.projectRoot,
    reason,
    ...(detail === undefined ? {} : { detail }),
  });

const isRuntimeGitUnavailable = Schema.is(RuntimeGitUnavailableError);

/** Walks the `.cause` chain of a failed spawn for the runtime's own message. */
export const runtimeGitFailureDetail = (cause: unknown): string | undefined => {
  let current: unknown = cause;
  for (let depth = 0; depth < 8 && current !== undefined && current !== null; depth++) {
    if (isRuntimeGitUnavailable(current)) return current.message;
    current = (current as { readonly cause?: unknown }).cause;
  }
  return undefined;
};

interface LocationEntry {
  readonly location: OwningProject | undefined;
  readonly expiresAt: number;
}

export const make = Effect.gen(function* () {
  const settingsService = yield* ServerSettingsService;
  const findOwningProject = yield* makeFindOwningProject;
  const runtimes = yield* RuntimeService;
  const resolver = yield* ProjectRuntimeResolver;
  const runner = yield* ProcessRunner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  let settings: ServerSettings;
  const resolutions = new Map<
    ProjectId,
    {
      readonly settings: ServerSettings;
      readonly at: number;
      readonly resolution: Effect.Success<ReturnType<ProjectRuntimeResolver["Service"]["resolve"]>>;
    }
  >();
  const changes = yield* settingsService.subscribeChanges;
  settings = yield* settingsService.getSettings.pipe(Effect.orDie);
  yield* changes.pipe(
    Stream.runForEach((next) =>
      Effect.sync(() => {
        settings = next;
        resolutions.clear();
      }),
    ),
    Effect.forkScoped,
  );

  const hasRuntimes = () => Object.keys(settings.runtimes ?? {}).length > 0;

  const locations = new Map<string, LocationEntry>();
  const remember = (directory: string, entry: LocationEntry) => {
    locations.delete(directory);
    locations.set(directory, entry);
    if (locations.size > LOCATION_CACHE_LIMIT) {
      locations.delete(locations.keys().next().value!);
    }
  };

  const locate = Effect.fnUntraced(function* (directory: string) {
    const now = yield* Clock.currentTimeMillis;
    const cached = locations.get(directory);
    if (cached !== undefined && cached.expiresAt > now) return cached.location;
    const location = yield* findOwningProject(directory);
    remember(directory, {
      location,
      expiresAt: now + (location === undefined ? NULL_LOCATION_TTL_MS : LOCATION_TTL_MS),
    });
    return location;
  });

  const resolveRunIn = Effect.fnUntraced(function* (location: OwningProject) {
    const now = yield* Clock.currentTimeMillis;
    const cached = resolutions.get(location.projectId);
    if (
      cached !== undefined &&
      cached.settings === settings &&
      now - cached.at < RESOLUTION_TTL_MS
    ) {
      return cached.resolution;
    }
    const resolution = yield* resolver.resolve({
      projectId: location.projectId,
      workspaceRoot: location.workspaceRoot,
    });
    resolutions.set(location.projectId, { settings, at: now, resolution });
    return resolution;
  });

  const resolveRoutedProject = Effect.fnUntraced(function* (directory: string) {
    if (!hasRuntimes()) return undefined;
    const location = yield* locate(directory);
    if (location === undefined) return undefined;
    const resolution = yield* resolveRunIn(location);
    if (resolution.kind !== "runtime") return undefined;
    const routes = projectRuntimeRoutes(resolution.runtime);
    if (routes.git === "none") return undefined;
    return {
      location,
      routes,
      target: {
        projectId: location.projectId,
        projectRoot: location.workspaceRoot,
        runtimeId: resolution.runtimeId,
        runtime: resolution.runtime,
      } satisfies ProjectRuntimeTarget,
    };
  });

  const runtimeState = (target: ProjectRuntimeTarget) =>
    runtimes.runState(target.runtimeId, target.projectRoot);

  const startsInFlight = new Set<string>();

  const ensureStarted = Effect.fn("RuntimeGitRouter.ensureStarted")(function* (
    target: ProjectRuntimeTarget,
    subcommand: string | undefined,
  ) {
    const key = runtimeKey(target.runtimeId, target.projectRoot);
    // Git passes no thread notice: a start it causes reaches clients only through the state push.
    const ensure = runtimes.ensureReady({ projectId: target.projectId }).pipe(
      Effect.asVoid,
      Effect.mapError((error) =>
        error._tag === "RuntimeStartNotApprovedError"
          ? unavailableError(target, "start-not-approved")
          : unavailableError(target, "start-failed", error.message),
      ),
    );
    if (startsInFlight.has(key)) return yield* ensure;
    startsInFlight.add(key);
    return yield* Effect.gen(function* () {
      if ((yield* runtimeState(target)) !== "running") {
        yield* Effect.logInfo("Starting a runtime for git").pipe(
          Effect.annotateLogs({
            runtimeId: target.runtimeId,
            runtimeName: target.runtime.displayName,
            projectRoot: target.projectRoot,
            gitSubcommand: subcommand ?? "",
          }),
        );
      }
      return yield* ensure;
    }).pipe(Effect.ensuring(Effect.sync(() => startsInFlight.delete(key))));
  });

  const HOST_UNCHANGED: GitRoutePlan = { _tag: "host", fallback: "none" };

  const plan: GitRuntimeRouter["plan"] = Effect.fn("RuntimeGitRouter.plan")(function* ({
    args,
    cwd,
  }) {
    if (!hasRuntimes()) return HOST_UNCHANGED;
    const invocation = parseGitInvocation(args, cwd);
    const resolved = yield* resolveRoutedProject(invocation.effectiveDirectory);
    if (resolved === undefined) return HOST_UNCHANGED;
    const { target, routes } = resolved;
    if (routes.git === "hooks" && !gitInvocationRunsHooks(invocation, args)) return HOST_UNCHANGED;
    const kind = classifyGitInvocation(invocation);
    const routed = (fallback: "none" | "start"): RoutedGitPlan => ({
      _tag: "routed",
      target,
      kind,
      subcommand: invocation.subcommand,
      effectiveDirectory: invocation.effectiveDirectory,
      gitWhenStopped: routes.gitWhenStopped,
      fallback,
    });
    if (kind === "mutating") {
      if (invocation.subcommand === "worktree") {
        yield* runtimes.reportWorktreeChange(target.projectId);
      }
      yield* ensureStarted(target, invocation.subcommand);
      return routed("none");
    }
    if ((yield* runtimeState(target)) === "running") return routed("none");
    switch (routes.gitWhenStopped) {
      case "host":
        return { _tag: "host", fallback: "host" } as const;
      case "start":
        yield* ensureStarted(target, invocation.subcommand);
        return routed("start");
      case "fail":
        return yield* unavailableError(target, "stopped");
    }
  });

  const runtimeFailed: GitRuntimeRouter["runtimeFailed"] = Effect.fn(
    "RuntimeGitRouter.runtimeFailed",
  )(function* (routedPlan, { code, stderr }) {
    const { target } = routedPlan;
    const detail = yield* runtimes
      .reportExecExit({ projectId: target.projectId, code, stderr })
      .pipe(
        Effect.as(undefined),
        Effect.catch((error) => Effect.succeed(error.message)),
      );
    return {
      fallback: routedPlan.kind === "mutating" ? "fail" : routedPlan.gitWhenStopped,
      error: unavailableError(target, "failed", detail),
    };
  });

  const restart: GitRuntimeRouter["restart"] = (routedPlan) =>
    ensureStarted(routedPlan.target, routedPlan.subcommand);

  const stop: GitRuntimeRouter["stop"] = (target, marker) =>
    stopInsideRuntime({ runtime: target.runtime, projectRoot: target.projectRoot, marker }).pipe(
      Effect.provideService(ProcessRunner, runner),
      Effect.ignore,
    );

  const routedProject: GitRuntimeRouter["routedProject"] = Effect.fn(
    "RuntimeGitRouter.routedProject",
  )(function* (cwd) {
    const resolved = yield* resolveRoutedProject(cwd);
    if (resolved === undefined) return undefined;
    return {
      projectRoot: resolved.target.projectRoot,
      runtimeId: resolved.target.runtimeId,
      runtimeName: resolved.target.runtime.displayName,
      gitCommonDir: resolved.location.gitCommonDir,
    };
  });

  const routesReadsToRuntime: GitRuntimeRouter["routesReadsToRuntime"] = Effect.fn(
    "RuntimeGitRouter.routesReadsToRuntime",
  )(function* (cwd) {
    const resolved = yield* resolveRoutedProject(cwd);
    if (resolved === undefined || resolved.routes.git !== "all") return false;
    return (
      resolved.routes.gitWhenStopped !== "host" ||
      (yield* runtimeState(resolved.target)) === "running"
    );
  });

  const tempDirectory: GitRuntimeRouter["tempDirectory"] = Effect.fn(
    "RuntimeGitRouter.tempDirectory",
  )(function* (cwd) {
    const project = yield* routedProject(cwd);
    if (project === undefined) return undefined;
    const directory = gitTempDirectory(path, project.gitCommonDir);
    return yield* fs.makeDirectory(directory, { recursive: true }).pipe(
      Effect.as(directory),
      Effect.orElseSucceed(() => undefined),
    );
  });

  return {
    active: hasRuntimes,
    plan,
    runtimeFailed,
    restart,
    stop,
    routedProject,
    routesReadsToRuntime,
    tempDirectory,
  } satisfies GitRuntimeRouter;
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const router = yield* make;
    const slot = yield* GitRuntimeRouterSlot;
    slot.current = router;
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (slot.current === router) slot.current = undefined;
      }),
    );
  }),
);

/** Adds no service requirement: it reads the installed router, or answers `undefined` for the host. */
export const runtimeGitTempDirectory = Effect.fn("RuntimeGitRouter.tempDirectory")(function* (
  cwd: string,
) {
  const router = (yield* GitRuntimeRouterSlot).current;
  return router === undefined ? undefined : yield* router.tempDirectory(cwd);
});

/** Adds no service requirement: false when no router is installed. */
export const runsGitInRuntime = Effect.fn("RuntimeGitRouter.runsGitInRuntime")(function* (
  cwd: string,
) {
  const router = (yield* GitRuntimeRouterSlot).current;
  return router !== undefined && (yield* router.routesReadsToRuntime(cwd));
});
