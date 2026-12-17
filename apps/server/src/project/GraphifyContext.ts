import type { ProjectGraphifyQueryResult, ProjectId, ThreadId } from "@t3tools/contracts";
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
  const injections = yield* Ref.make(new Map<ThreadId, GraphifyInjection | null>());
  const slowUntil = yield* Ref.make(new Map<ProjectId, number>());
  const nowMillis = Effect.map(DateTime.now, DateTime.toEpochMillis);

  const isSlow: GraphifyContext["Service"]["isSlow"] = Effect.fn("GraphifyContext.isSlow")(
    function* (projectId) {
      const until = (yield* Ref.get(slowUntil)).get(projectId);
      return until !== undefined && (yield* nowMillis) < until;
    },
  );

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

  return GraphifyContext.of({ query, turnContext, lastInjection, isSlow });
});

export const layerWithoutRunner = Layer.effect(GraphifyContext, make);

export const layer = layerWithoutRunner.pipe(Layer.provide(ProcessRunner.layer));
