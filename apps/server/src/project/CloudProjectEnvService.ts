import {
  CloudEnvError,
  type CloudEnvApply,
  type CloudEnvSnapshot,
  type ProjectId,
} from "@t3tools/contracts";
import {
  cloudDocker,
  makeDockerRunner,
  readCloudEnv,
  writeCloudEnv,
} from "@t3tools/shared/cloudProjectEnv";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as ProjectService from "./ProjectService.ts";

export class CloudProjectEnvService extends Context.Service<
  CloudProjectEnvService,
  {
    readonly status: (projectId: ProjectId) => Effect.Effect<CloudEnvSnapshot, CloudEnvError>;
    readonly apply: (input: CloudEnvApply) => Effect.Effect<CloudEnvSnapshot, CloudEnvError>;
  }
>()("t3/project/CloudProjectEnvService") {}

const make = Effect.gen(function* () {
  const projects = yield* ProjectService.ProjectService;
  const platform = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const path = yield* Path.Path;
  const docker = cloudDocker(yield* makeDockerRunner);
  const lock = yield* KeyedLock.make<string>();
  const fileFor = Effect.fn("CloudProjectEnvService.fileFor")(function* (projectId: ProjectId) {
    const project = yield* projects.getById(projectId).pipe(
      Effect.tapError(() => Effect.logDebug("Cloud project lookup failed")),
      Effect.mapError(() => new CloudEnvError({ stage: "project" })),
    );
    if (Option.isNone(project)) return yield* new CloudEnvError({ stage: "project" });
    return path.join(project.value.workspaceRoot, "cloud-env.json");
  });
  const status = Effect.fn("CloudProjectEnvService.status")(function* (
    projectId: ProjectId,
  ): Effect.fn.Return<CloudEnvSnapshot, CloudEnvError> {
    const spec = yield* readCloudEnv(yield* fileFor(projectId)).pipe(Effect.provide(platform));
    if (!spec) return { state: "unconfigured", spec: null, repositories: [] };
    return yield* docker
      .status(spec)
      .pipe(
        Effect.orElseSucceed(() => ({ spec, state: "unavailable" as const, repositories: [] })),
      );
  });
  const apply = Effect.fn("CloudProjectEnvService.apply")(
    function* (input: CloudEnvApply) {
      const { expected, spec, action, projectId } = input;
      const file = yield* fileFor(projectId);
      const current = yield* readCloudEnv(file).pipe(Effect.provide(platform));
      if (!Equal.equals(current, expected)) return yield* new CloudEnvError({ stage: "changed" });
      if (current && current.projectSlug !== spec.projectSlug)
        return yield* new CloudEnvError({ stage: "conflict" });
      if (action === "stop") {
        if (!current) return yield* new CloudEnvError({ stage: "changed" });
        yield* docker.control(current);
      } else {
        if (!Equal.equals(current, spec))
          yield* writeCloudEnv(file, spec, expected).pipe(Effect.provide(platform));
        if (action !== "save") yield* docker.reconcile(spec, action === "rebuild");
      }
      return yield* status(projectId);
    },
    (effect, input) =>
      lock.withLock(
        "project:" + input.projectId,
        lock.withLock("docker:" + input.spec.projectSlug, effect),
      ),
  );
  return CloudProjectEnvService.of({ status, apply });
});
export const layer = Layer.effect(CloudProjectEnvService, make);
