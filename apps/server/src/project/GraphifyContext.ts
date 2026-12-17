import type {
  ProjectGraphifyQueryResult,
  ProjectGraphifyStatusResult,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { formatGraphContext } from "@t3tools/shared/graphifyContext";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "../processRunner.ts";
import * as ProjectService from "./ProjectService.ts";

const GRAPHIFY_TIMEOUT = "30 seconds";
const GRAPHIFY_TURN_TIMEOUT = "5 seconds";
const GRAPHIFY_TURN_RUNNER_TIMEOUT = "10 seconds";
const GRAPHIFY_SLOW_BACKOFF_MS = 10 * 60 * 1000;
const GRAPHIFY_TURN_MAX_QUERY_CHARS = 1500;
const GRAPHIFY_MAX_OUTPUT_BYTES = 16 * 1024;
const GRAPHIFY_TURN_MAX_CHARS = 4 * 1024;
const GRAPHIFY_REBUILD_TIMEOUT = "60 seconds";
const BUILD_LOG_TAIL_BYTES = 4096;
const STALE_LOCK_MS = 3 * 60 * 60 * 1000;
const BUILD_LOG_EXIT = /^=== .* exit (-?\d+)\s*$/;

export interface GraphifyInjection {
  readonly at: string;
  readonly tokens: number;
}

export const graphifyQueryArgs = (query: string, graphPath: string) => [
  "query",
  query,
  "--graph",
  graphPath,
];

export class GraphifyContext extends Context.Service<
  GraphifyContext,
  {
    readonly query: (input: {
      readonly projectId: ProjectId;
      readonly query: string;
      readonly timeout?: Duration.Input;
    }) => Effect.Effect<ProjectGraphifyQueryResult, GraphifyContextError>;
    readonly turnContext: (input: {
      readonly projectId: ProjectId;
      readonly threadId: ThreadId;
      readonly query: string;
    }) => Effect.Effect<string | null>;
    readonly lastInjection: (threadId: ThreadId) => Effect.Effect<GraphifyInjection | null>;
    readonly isSlow: (projectId: ProjectId) => Effect.Effect<boolean>;
    readonly status: (input: {
      readonly projectId: ProjectId;
      readonly threadId?: ThreadId | undefined;
    }) => Effect.Effect<ProjectGraphifyStatusResult, GraphifyContextError>;
    readonly rebuild: (input: {
      readonly projectId: ProjectId;
    }) => Effect.Effect<void, GraphifyContextError>;
  }
>()("t3/project/GraphifyContext") {}

export class GraphifyContextError extends Schema.TaggedError<GraphifyContextError>()(
  "GraphifyContextError",
  { message: Schema.String },
) {}

const failed = (message: string) => Effect.fail(new GraphifyContextError({ message }));

const make = Effect.gen(function* () {
  const projects = yield* ProjectService.ProjectService;
  const runner = yield* ProcessRunner.ProcessRunner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scope = yield* Effect.scope;
  const injections = yield* Ref.make(new Map<ThreadId, GraphifyInjection | null>());
  const slowUntil = yield* Ref.make(new Map<ProjectId, number>());
  const nowMillis = Effect.map(DateTime.now, DateTime.toEpochMillis);

  const isSlow: GraphifyContext["Service"]["isSlow"] = Effect.fn("GraphifyContext.isSlow")(
    function* (projectId) {
      const until = (yield* Ref.get(slowUntil)).get(projectId);
      return until !== undefined && (yield* nowMillis) < until;
    },
  );
  // The CLI is only known to be missing once something tried to spawn it.
  const cliMissing = yield* Ref.make(false);
  type RebuildState =
    | { readonly state: "rebuilding" }
    | { readonly state: "failed"; readonly at: number };
  const rebuilds = yield* Ref.make(new Map<ProjectId, RebuildState>());
  const setRebuild = (projectId: ProjectId, state: RebuildState | null) =>
    Ref.update(rebuilds, (map) => {
      const next = new Map(map);
      if (state === null) next.delete(projectId);
      else next.set(projectId, state);
      return next;
    });
  const acquireRebuild = (projectId: ProjectId) =>
    Ref.modify(rebuilds, (map): readonly [boolean, Map<ProjectId, RebuildState>] =>
      map.get(projectId)?.state === "rebuilding"
        ? [false, map]
        : [true, new Map(map).set(projectId, { state: "rebuilding" })],
    );
  const readLogTail = (file: string) =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* fs.open(file);
        const info = yield* handle.stat;
        const size = Number(info.size);
        const bytes = yield* handle.readAlloc(Math.min(size, BUILD_LOG_TAIL_BYTES), {
          position: BigInt(Math.max(0, size - BUILD_LOG_TAIL_BYTES)),
        });
        return Option.match(bytes, {
          onNone: () => "",
          onSome: (chunk) => new TextDecoder().decode(chunk),
        });
      }),
    ).pipe(Effect.orElseSucceed(() => ""));

  const query: GraphifyContext["Service"]["query"] = Effect.fn("GraphifyContext.query")(
    function* (input) {
      const project = yield* projects
        .getById(input.projectId)
        .pipe(Effect.mapError((cause) => new GraphifyContextError({ message: cause.message })));
      if (Option.isNone(project)) return yield* failed("Project not found.");
      const cwd = project.value.workspaceRoot;
      const graphPath = path.join(cwd, "graphify-out", "graph.json");
      const hasGraph = yield* fs.exists(graphPath).pipe(Effect.orElseSucceed(() => false));
      if (!hasGraph) return { status: "missingGraph", output: "", truncated: false } as const;
      const result = yield* runner
        .run({
          command: "graphify",
          args: graphifyQueryArgs(input.query, graphPath),
          cwd,
          timeout: input.timeout ?? GRAPHIFY_TIMEOUT,
          maxOutputBytes: GRAPHIFY_MAX_OUTPUT_BYTES,
          outputMode: "truncate",
        })
        .pipe(
          Effect.catchTags({ ProcessSpawnError: () => Effect.succeed(null) }),
          Effect.mapError((cause) => new GraphifyContextError({ message: cause.message })),
        );
      yield* Ref.set(cliMissing, result === null);
      if (result === null)
        return { status: "missingGraphify", output: "", truncated: false } as const;
      if (result.code !== 0) {
        return yield* failed(result.stderr.trim() || `graphify exited with code ${result.code}.`);
      }
      return {
        status: "ok",
        output: result.stdout.trim(),
        truncated: result.stdoutTruncated,
      } as const;
    },
  );

  const lookup = (input: Parameters<GraphifyContext["Service"]["turnContext"]>[0]) =>
    query({
      projectId: input.projectId,
      query: input.query.replace(/[\r\n]+/g, " ").slice(0, GRAPHIFY_TURN_MAX_QUERY_CHARS),
      timeout: GRAPHIFY_TURN_RUNNER_TIMEOUT,
    }).pipe(
      Effect.timeoutOption(GRAPHIFY_TURN_TIMEOUT),
      Effect.tap((result) =>
        Option.isNone(result)
          ? nowMillis.pipe(
              Effect.flatMap((now) =>
                Ref.update(slowUntil, (map) =>
                  new Map(map).set(input.projectId, now + GRAPHIFY_SLOW_BACKOFF_MS),
                ),
              ),
            )
          : Effect.void,
      ),
      Effect.map((result) =>
        Option.isSome(result) && result.value.status === "ok" && result.value.output !== ""
          ? formatGraphContext(
              result.value.output.slice(0, GRAPHIFY_TURN_MAX_CHARS),
              result.value.truncated || result.value.output.length > GRAPHIFY_TURN_MAX_CHARS,
            )
          : null,
      ),
      Effect.catchCause(() => Effect.succeed(null)),
    );

  const turnContext: GraphifyContext["Service"]["turnContext"] = Effect.fn(
    "GraphifyContext.turnContext",
  )(function* (input) {
    const context = (yield* isSlow(input.projectId)) ? null : yield* lookup(input);
    const at = DateTime.formatIso(yield* DateTime.now);
    yield* Ref.update(injections, (map) =>
      new Map(map).set(
        input.threadId,
        context === null ? null : { at, tokens: Math.ceil(context.length / 4) },
      ),
    );
    return context;
  });

  const lastInjection: GraphifyContext["Service"]["lastInjection"] = (threadId) =>
    Ref.get(injections).pipe(Effect.map((map) => map.get(threadId) ?? null));

  const workspaceRoot = Effect.fn("GraphifyContext.workspaceRoot")(function* (
    projectId: ProjectId,
  ) {
    const project = yield* projects
      .getById(projectId)
      .pipe(Effect.mapError((cause) => new GraphifyContextError({ message: cause.message })));
    if (Option.isNone(project)) return yield* failed("Project not found.");
    return project.value.workspaceRoot;
  });

  const status: GraphifyContext["Service"]["status"] = Effect.fn("GraphifyContext.status")(
    function* (input) {
      const root = yield* workspaceRoot(input.projectId);
      const out = path.join(root, "graphify-out");
      const graphPath = path.join(out, "graph.json");
      const injection = input.threadId ? yield* lastInjection(input.threadId) : null;
      const rebuild = (yield* Ref.get(rebuilds)).get(input.projectId);
      const noCli = yield* Ref.get(cliMissing);
      const stat = yield* fs.stat(graphPath).pipe(Effect.option);
      const graphMtime = Option.flatMap(stat, (info) => info.mtime);
      const lastBuiltAt = graphMtime.pipe(
        Option.map((date) => date.toISOString()),
        Option.getOrNull,
      );
      const logPath = path.join(out, ".autoupdate.log");
      const log = yield* readLogTail(logPath);
      const lastExit = log
        .split(/\r?\n/)
        .reduceRight<string | null>(
          (last, line) => last ?? BUILD_LOG_EXIT.exec(line)?.[1] ?? null,
          null,
        );
      const now = yield* nowMillis;
      const lockStat = yield* fs.stat(path.join(out, ".autoupdate.lock")).pipe(Effect.option);
      const locked =
        Option.isSome(lockStat) &&
        Option.match(lockStat.value.mtime, {
          onNone: () => true,
          onSome: (date) => now - date.getTime() < STALE_LOCK_MS,
        });
      const failedAt = rebuild?.state === "failed" ? rebuild.at : null;
      const logMtime =
        lastExit === "0" ? yield* fs.stat(logPath).pipe(Effect.option) : Option.none();
      const newerThanFailure = (date: Option.Option<Date>) =>
        failedAt !== null && Option.exists(date, (value) => value.getTime() > failedAt);
      const rebuildFailed =
        failedAt !== null &&
        !newerThanFailure(graphMtime) &&
        !newerThanFailure(Option.flatMap(logMtime, (info) => info.mtime));
      const state: ProjectGraphifyStatusResult["state"] =
        rebuild?.state === "rebuilding"
          ? "rebuilding"
          : noCli
            ? "noCli"
            : Option.isNone(stat)
              ? "missing"
              : locked
                ? "rebuilding"
                : (lastExit !== null && lastExit !== "0") || rebuildFailed
                  ? "failed"
                  : (yield* isSlow(input.projectId))
                    ? "slow"
                    : "fresh";
      return { state, lastBuiltAt, lastInjection: injection };
    },
  );

  const rebuild: GraphifyContext["Service"]["rebuild"] = Effect.fn("GraphifyContext.rebuild")(
    function* (input) {
      const cwd = yield* workspaceRoot(input.projectId);
      if (!(yield* acquireRebuild(input.projectId))) return;
      yield* runner
        .run({
          command: "graphify",
          args: ["update", cwd],
          cwd,
          timeout: GRAPHIFY_REBUILD_TIMEOUT,
          maxOutputBytes: GRAPHIFY_MAX_OUTPUT_BYTES,
          outputMode: "truncate",
        })
        .pipe(
          Effect.map((result) => ({ missing: false, ok: result.code === 0, code: result.code })),
          Effect.catchTags({
            ProcessSpawnError: () => Effect.succeed({ missing: true, ok: false, code: null }),
          }),
          Effect.catchCause(() => Effect.succeed({ missing: false, ok: false, code: null })),
          Effect.flatMap((outcome) =>
            Effect.gen(function* () {
              yield* Ref.set(cliMissing, outcome.missing);
              if (outcome.ok) return yield* setRebuild(input.projectId, null);
              yield* Effect.logWarning("graphify rebuild failed", {
                projectId: input.projectId,
                exitCode: outcome.code,
              });
              yield* setRebuild(input.projectId, { state: "failed", at: yield* nowMillis });
            }),
          ),
          Effect.forkIn(scope),
        );
    },
  );

  return GraphifyContext.of({ query, turnContext, lastInjection, isSlow, status, rebuild });
});

export const layerWithoutRunner = Layer.effect(GraphifyContext, make);

export const layer = layerWithoutRunner.pipe(Layer.provide(ProcessRunner.layer));
