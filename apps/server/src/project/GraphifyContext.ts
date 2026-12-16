import type { ProjectGraphifyQueryResult, ProjectId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "../processRunner.ts";
import * as ProjectService from "./ProjectService.ts";

const GRAPHIFY_TIMEOUT = "30 seconds";
const GRAPHIFY_MAX_OUTPUT_BYTES = 16 * 1024;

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
    }) => Effect.Effect<ProjectGraphifyQueryResult, GraphifyContextError>;
  }
>()("t3/project/GraphifyContext") {}

export class GraphifyContextError extends Schema.TaggedError<GraphifyContextError>()(
  "GraphifyContextError",
  { message: Schema.String },
) {}

const failed = (message: string) => Effect.fail(new GraphifyContextError({ message }));

export const make = Effect.gen(function* () {
  const projects = yield* ProjectService.ProjectService;
  const runner = yield* ProcessRunner.ProcessRunner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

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
          timeout: GRAPHIFY_TIMEOUT,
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

  return GraphifyContext.of({ query });
});

export const layer = Layer.effect(GraphifyContext, make).pipe(Layer.provide(ProcessRunner.layer));
