import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  PROJECT_RUNTIME_PRESETS,
  ProjectId,
  type ProjectRuntimeConfig,
  type ProjectRuntimeId,
  type ServerSettings,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import { HomeDirectory } from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type { DeepPartial } from "@t3tools/shared/Struct";
import * as T3ProjectFileLoaderModule from "../project/T3ProjectFileLoader.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { layer, ProjectRuntimeResolver } from "./ProjectRuntimeResolver.ts";

const projectId = ProjectId.make("project-a");
const dev = PROJECT_RUNTIME_PRESETS.find((preset) => preset.id === "dev")!.runtime;
const runtimeId = (id: string) => id as ProjectRuntimeId;

const detectingOn = (...paths: string[]): ProjectRuntimeConfig => ({
  ...dev,
  detect: { paths },
});

const layerFor = (overrides: DeepPartial<ServerSettings>) =>
  layer.pipe(
    Layer.provideMerge(ServerSettingsService.layerTest(overrides)),
    Layer.provideMerge(T3ProjectFileLoaderModule.layer),
    Layer.provideMerge(NodeServices.layer),
  );

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-runtime-resolver-" });
  const workspaceRoot = path.join(parent, "app");
  const home = path.join(parent, "home");
  yield* fs.makeDirectory(workspaceRoot, { recursive: true });
  yield* fs.makeDirectory(home, { recursive: true });
  return { fs, path, workspaceRoot, home };
});

const resolveIn = (workspaceRoot: string, home: string) =>
  Effect.gen(function* () {
    const resolver = yield* ProjectRuntimeResolver;
    return yield* resolver
      .resolve({ projectId, workspaceRoot })
      .pipe(Effect.provideService(HomeDirectory, home));
  });

it.effect("resolves to the host when no runtimes are configured", () =>
  Effect.gen(function* () {
    const { workspaceRoot, home } = yield* setup;
    const resolution = yield* resolveIn(workspaceRoot, home);
    assert.deepEqual(resolution, { kind: "host", source: "auto" });
  }).pipe(Effect.scoped, Effect.provide(layerFor({}))),
);

it.effect("auto picks a runtime once its project detect path exists", () =>
  Effect.gen(function* () {
    const { fs, path, workspaceRoot, home } = yield* setup;
    assert.deepEqual(yield* resolveIn(workspaceRoot, home), { kind: "host", source: "auto" });

    yield* fs.makeDirectory(path.join(workspaceRoot, ".devcontainer"));
    yield* fs.writeFileString(path.join(workspaceRoot, ".devcontainer/devcontainer.json"), "{}");
    const resolution = yield* resolveIn(workspaceRoot, home);
    assert.equal(resolution.kind, "runtime");
    if (resolution.kind === "runtime") {
      assert.equal(resolution.source, "auto");
      assert.equal(resolution.runtimeId, "dev");
    }
  }).pipe(Effect.scoped, Effect.provide(layerFor({ runtimes: { [runtimeId("dev")]: dev } }))),
);

it.effect("auto expands ~ and {name} in detect paths", () =>
  Effect.gen(function* () {
    const { fs, path, workspaceRoot, home } = yield* setup;
    yield* fs.makeDirectory(path.join(home, ".dev/devcontainers/app"), { recursive: true });
    const resolution = yield* resolveIn(workspaceRoot, home);
    assert.equal(resolution.kind, "runtime");
  }).pipe(Effect.scoped, Effect.provide(layerFor({ runtimes: { [runtimeId("dev")]: dev } }))),
);

it.effect("auto prefers the first matching runtime in map order", () =>
  Effect.gen(function* () {
    const { fs, path, workspaceRoot, home } = yield* setup;
    yield* fs.writeFileString(path.join(workspaceRoot, "marker"), "");
    const resolution = yield* resolveIn(workspaceRoot, home);
    assert.equal(resolution.kind === "runtime" ? resolution.runtimeId : null, "second");
  }).pipe(
    Effect.scoped,
    Effect.provide(
      layerFor({
        runtimes: {
          [runtimeId("first")]: detectingOn("missing"),
          [runtimeId("second")]: detectingOn("marker"),
          [runtimeId("third")]: detectingOn("marker"),
        },
      }),
    ),
  ),
);

it.effect("a project override picks the runtime, missing, or host regardless of detection", () =>
  Effect.gen(function* () {
    const { fs, path, workspaceRoot, home } = yield* setup;
    yield* fs.writeFileString(path.join(workspaceRoot, "marker"), "");
    const resolver = yield* ProjectRuntimeResolver;
    const resolveWith = (runIn: string) =>
      Effect.gen(function* () {
        const settings = yield* ServerSettingsService;
        yield* settings.updateSettings({
          projectSettingsOverrides: { [projectId]: { runIn } },
        });
        return yield* resolver
          .resolve({ projectId, workspaceRoot })
          .pipe(Effect.provideService(HomeDirectory, home));
      });

    const chosen = yield* resolveWith("dev");
    assert.equal(chosen.kind, "runtime");
    if (chosen.kind === "runtime") assert.equal(chosen.source, "chosen");

    assert.deepEqual(yield* resolveWith("gone"), { kind: "missing", runtimeId: "gone" });
    assert.deepEqual(yield* resolveWith("host"), { kind: "host", source: "chosen" });
  }).pipe(
    Effect.scoped,
    Effect.provide(layerFor({ runtimes: { [runtimeId("dev")]: detectingOn("marker") } })),
  ),
);

it.effect("t3.json beats detection and a project override beats t3.json", () =>
  Effect.gen(function* () {
    const { fs, path, workspaceRoot, home } = yield* setup;
    yield* fs.writeFileString(path.join(workspaceRoot, "marker"), "");
    yield* fs.writeFileString(path.join(workspaceRoot, "t3.json"), '{"runIn":"host"}');
    const resolver = yield* ProjectRuntimeResolver;
    const resolve = resolver
      .resolve({ projectId, workspaceRoot })
      .pipe(Effect.provideService(HomeDirectory, home));

    assert.deepEqual(yield* resolve, { kind: "host", source: "chosen" });

    const settings = yield* ServerSettingsService;
    yield* settings.updateSettings({
      projectSettingsOverrides: { [projectId]: { runIn: "dev" } },
    });
    const overridden = yield* resolve;
    assert.equal(overridden.kind, "runtime");
  }).pipe(
    Effect.scoped,
    Effect.provide(layerFor({ runtimes: { [runtimeId("dev")]: detectingOn("marker") } })),
  ),
);

it.effect("a t3.json runIn naming an Object.prototype member is a missing runtime", () =>
  Effect.gen(function* () {
    const { fs, path, workspaceRoot, home } = yield* setup;
    yield* fs.writeFileString(path.join(workspaceRoot, "t3.json"), '{"runIn":"constructor"}');
    const resolver = yield* ProjectRuntimeResolver;
    const resolved = yield* resolver
      .resolve({ projectId, workspaceRoot })
      .pipe(Effect.provideService(HomeDirectory, home));

    assert.deepEqual(resolved, { kind: "missing", runtimeId: "constructor" });
  }).pipe(
    Effect.scoped,
    Effect.provide(layerFor({ runtimes: { [runtimeId("dev")]: detectingOn("marker") } })),
  ),
);

it.effect("detect and resolve agree, and both carry the matched expanded path", () =>
  Effect.gen(function* () {
    const { fs, path, workspaceRoot, home } = yield* setup;
    yield* fs.makeDirectory(path.join(workspaceRoot, ".devcontainer"));
    const marker = path.join(workspaceRoot, ".devcontainer/devcontainer.json");
    yield* fs.writeFileString(marker, "{}");
    const resolver = yield* ProjectRuntimeResolver;

    const detected = yield* resolver
      .detect({ workspaceRoot })
      .pipe(Effect.provideService(HomeDirectory, home));
    const resolution = yield* resolveIn(workspaceRoot, home);

    assert.equal(detected?.runtimeId, "dev");
    assert.equal(detected?.detectPath, marker);
    assert.equal(resolution.kind, "runtime");
    if (resolution.kind === "runtime") {
      assert.equal(resolution.runtimeId, detected?.runtimeId);
      assert.equal(resolution.detectPath, detected?.detectPath);
    }
  }).pipe(Effect.scoped, Effect.provide(layerFor({ runtimes: { [runtimeId("dev")]: dev } }))),
);

it.effect("detect returns null when no detect path exists", () =>
  Effect.gen(function* () {
    const { workspaceRoot, home } = yield* setup;
    const resolver = yield* ProjectRuntimeResolver;
    const detected = yield* resolver
      .detect({ workspaceRoot })
      .pipe(Effect.provideService(HomeDirectory, home));
    assert.isNull(detected);
  }).pipe(Effect.scoped, Effect.provide(layerFor({ runtimes: { [runtimeId("dev")]: dev } }))),
);
