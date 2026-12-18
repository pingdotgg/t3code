#!/usr/bin/env node

import * as NodeAssert from "node:assert/strict";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import {
  FeatureInvocation,
  validateFeatureOperationHandlers,
  validateServerFeaturePluginIdentity,
} from "@t3tools/plugin-api/feature-server";
import {
  validateFeatureReleaseCompatibility,
  type FeaturePluginRelease,
} from "@t3tools/plugin-api/feature-release";
import { FeatureState, type FeatureStateJson } from "@t3tools/plugin-api/feature-state";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import {
  threadContextRelease,
  threadContextStateV1Release,
} from "@t3tools/plugin-thread-context/release";
import { fixtureRelease } from "@t3tools/provider-fixture/release";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";

import { acquireThreadContextArtifacts } from "../../../examples/plugin-thread-context/scripts/artifacts.ts";
import { serveFixtureArtifacts } from "../../../examples/provider-fixture/scripts/artifacts.ts";
import { featureNodeShares } from "../src/plugins/featureShares.ts";
import { loadNodePluginArtifact } from "../src/plugins/nodeArtifact.ts";
import { loadProviderPlugins } from "../src/plugins/providerPlugins.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as FeatureStateStore from "../src/plugins/FeatureStateStore.ts";

class FeatureFederationCheckError extends Schema.TaggedError<FeatureFederationCheckError>()(
  "FeatureFederationCheckError",
  {
    stage: Schema.Literals([
      "artifacts",
      "identity",
      "provider",
      "activation",
      "invocation",
      "cleanup",
      "state",
      "adoption",
    ]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Feature federation proof failed during ${this.stage}.`;
  }
}

const assert = (stage: FeatureFederationCheckError["stage"], check: () => void) =>
  Effect.try({ try: check, catch: (cause) => new FeatureFederationCheckError({ stage, cause }) });

const loadFeature = Effect.fn("FeatureFederationCheck.load")(function* (
  release: FeaturePluginRelease,
) {
  yield* assert("identity", () =>
    validateFeatureReleaseCompatibility(release, featureHostCompatibility),
  );
  const loaded = yield* Effect.tryPromise({
    try: () =>
      loadNodePluginArtifact(
        {
          pluginId: release.pluginId,
          releaseId: release.releaseId,
          artifact: release.artifacts.node,
        },
        featureNodeShares,
      ),
    catch: (cause) => new FeatureFederationCheckError({ stage: "artifacts", cause }),
  });
  const plugin = yield* Effect.try({
    try: () => validateServerFeaturePluginIdentity(loaded, release),
    catch: (cause) => new FeatureFederationCheckError({ stage: "identity", cause }),
  });
  // The producer implementation executes only from its emitted federation artifact.
  const { runtimeIdentity } = loaded as typeof import("@t3tools/plugin-thread-context/server");
  yield* assert("identity", () => {
    NodeAssert.equal(runtimeIdentity.FeatureInvocation, FeatureInvocation);
    NodeAssert.equal(runtimeIdentity.FeatureState, FeatureState);
    NodeAssert.equal(runtimeIdentity.effectGen, Effect.gen);
    NodeAssert.equal(runtimeIdentity.contextService, Context.Service);
  });
  return { plugin, runtimeIdentity };
});

const Labels = Schema.Struct({
  projectLabel: Schema.String,
  threadLabel: Schema.optionalKey(Schema.String),
});
const decodeLabels = Schema.decodeUnknownEffect(Labels);

const verifyRelease = Effect.fn("FeatureFederationCheck.verifyRelease")(function* (
  release: FeaturePluginRelease,
  expected: { readonly schemaVersion: number; readonly value: FeatureStateJson },
) {
  const store = yield* FeatureStateStore.FeatureStateStore;
  const { plugin, runtimeIdentity } = yield* loadFeature(release);
  if (plugin.state === undefined) {
    return yield* new FeatureFederationCheckError({
      stage: "state",
      cause: "Missing fixture state.",
    });
  }
  const snapshot = yield* store.prepare(release, plugin.state);
  yield* assert("state", () => {
    NodeAssert.equal(snapshot.schemaVersion, expected.schemaVersion);
    NodeAssert.deepStrictEqual(snapshot.value, expected.value);
  });
  const labels = yield* decodeLabels(snapshot.value);
  const scope = {
    environmentId: EnvironmentId.make("feature-proof-environment"),
    projectId: ProjectId.make("feature-proof-project"),
    threadId: ThreadId.make("feature-proof-thread"),
  };
  const context = { ...scope, projectTitle: "Federated project", threadTitle: "Federated thread" };
  const before = runtimeIdentity.activationCounts();
  yield* Effect.gen(function* () {
    // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- The external ABI erases plugin errors; this boundary maps them to a typed proof failure.
    const active = yield* plugin.activate.pipe(
      Effect.provideService(FeatureState, { snapshot }),
      Effect.mapError((cause) => new FeatureFederationCheckError({ stage: "activation", cause })),
    );
    const handlers = yield* Effect.try({
      try: () => validateFeatureOperationHandlers(active, release),
      catch: (cause) => new FeatureFederationCheckError({ stage: "activation", cause }),
    });
    yield* assert("activation", () =>
      NodeAssert.deepStrictEqual(runtimeIdentity.activationCounts(), {
        activations: before.activations + 1,
        finalizations: before.finalizations,
      }),
    );
    // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- The external ABI erases plugin errors; this boundary maps them to a typed proof failure.
    const result = yield* handlers[0]!.handle({}).pipe(
      Effect.provideService(FeatureInvocation, {
        scope,
        principal: { sessionId: "feature-proof-session" },
        readThreadContext: Effect.succeed(context),
      }),
      Effect.mapError((cause) => new FeatureFederationCheckError({ stage: "invocation", cause })),
    );
    const expectedLabels =
      release.state?.schemaVersion === 1 ? { projectLabel: labels.projectLabel } : labels;
    yield* assert("invocation", () =>
      NodeAssert.deepStrictEqual(result, { ...context, ...expectedLabels }),
    );
  }).pipe(Effect.scoped);
  yield* assert("cleanup", () =>
    NodeAssert.deepStrictEqual(runtimeIdentity.activationCounts(), {
      activations: before.activations + 1,
      finalizations: before.finalizations + 1,
    }),
  );
  const retained = yield* store.inspect(snapshot.namespace);
  yield* assert("state", () => NodeAssert.deepStrictEqual(retained, snapshot));
  return snapshot;
});

const stateLayer = (filename: string) =>
  FeatureStateStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerFromPath(filename)));

const checkFeatureFederation = Effect.gen(function* () {
  const providerArtifact = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => serveFixtureArtifacts(),
      catch: (cause) => new FeatureFederationCheckError({ stage: "artifacts", cause }),
    }),
    (server) => Effect.promise(server.close),
  );
  const provider = fixtureRelease(providerArtifact.entry, "/federation/fixture/mf-manifest.json");
  const providers = yield* loadProviderPlugins({
    format: 1,
    plugins: [{ enabled: true, release: provider }],
  });
  yield* assert("provider", () => NodeAssert.equal(providers.providerPlugins[0]?.available, true));
  const artifact = yield* acquireThreadContextArtifacts(0);
  const v1 = threadContextStateV1Release(artifact.entry);
  const v2 = threadContextRelease(artifact.entry);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-feature-state-" });
  const filename = path.join(directory, "statev2.sqlite");
  const v1Value = { projectLabel: "Project" };
  const v2Value = { ...v1Value, threadLabel: "Thread" };
  for (const phase of [
    { name: "initialize-v1", release: v1, schemaVersion: 1, value: v1Value },
    { name: "upgrade-v2", release: v2, schemaVersion: 2, value: v2Value },
    { name: "compatible-v1-rollback", release: v1, schemaVersion: 2, value: v2Value },
    { name: "restore-v2", release: v2, schemaVersion: 2, value: v2Value },
  ]) {
    yield* verifyRelease(phase.release, phase).pipe(
      Effect.provide(Layer.fresh(stateLayer(filename))),
      Effect.scoped,
    );
    yield* Console.log(
      "Independent feature state: " + phase.name + "; reopened database retained data.",
    );
  }

  yield* Effect.gen(function* () {
    const store = yield* FeatureStateStore.FeatureStateStore;
    const before = yield* store.inspect("thread-context");
    yield* store.reserve({ format: 1, plugins: [{ enabled: false, release: v2 }] });
    const missing = {
      ...v2,
      artifacts: {
        ...v2.artifacts,
        node: { ...v2.artifacts.node, entry: new URL("missing.json", artifact.entry).href },
      },
    };
    const unavailable = yield* Effect.exit(loadFeature(missing));
    yield* assert("artifacts", () => NodeAssert.equal(Exit.isFailure(unavailable), true));
    const after = yield* store.inspect("thread-context");
    yield* assert("state", () => NodeAssert.deepStrictEqual(after, before));
    yield* store.cleanup({ pluginId: v2.pluginId, namespace: "thread-context" });
    const removed = yield* store.inspect("thread-context");
    yield* assert("cleanup", () => NodeAssert.equal(removed, null));
  }).pipe(Effect.provide(Layer.fresh(stateLayer(filename))), Effect.scoped);
  yield* Console.log(
    "Independent feature state: disabled/missing retention and host cleanup without plugin code.",
  );

  const adoptedValue = {
    projectLabel: "Workspace",
    futureField: "retained",
    threadLabel: "Thread",
  };
  const adoptionFilename = path.join(directory, "adoption.sqlite");
  yield* Effect.gen(function* () {
    const store = yield* FeatureStateStore.FeatureStateStore;
    const { plugin } = yield* loadFeature(v2);
    if (plugin.state === undefined || v1.state === undefined) {
      return yield* new FeatureFederationCheckError({
        stage: "adoption",
        cause: "Missing fixture state.",
      });
    }
    const source = {
      sourceId: "legacy-thread-context-fixture",
      schemaVersion: 1,
      minimumReaderVersion: 1,
      value: { projectLabel: "Workspace", futureField: "retained" },
      migrations: v1.state.migrations,
    };
    const failed = yield* Effect.exit(
      store.adopt(v2, plugin.state, {
        ...source,
        value: { projectLabel: 42 },
      }),
    );
    yield* assert("adoption", () => NodeAssert.equal(Exit.isFailure(failed), true));
    const absent = yield* store.inspect("thread-context");
    yield* assert("adoption", () => NodeAssert.equal(absent, null));
    const adopted = yield* store.adopt(v2, plugin.state, source);
    const repeated = yield* store.adopt(v2, plugin.state, source);
    yield* assert("adoption", () => {
      NodeAssert.deepStrictEqual(adopted.value, adoptedValue);
      NodeAssert.deepStrictEqual(repeated, adopted);
    });
  }).pipe(Effect.provide(Layer.fresh(stateLayer(adoptionFilename))), Effect.scoped);
  yield* verifyRelease(v1, { schemaVersion: 2, value: adoptedValue }).pipe(
    Effect.provide(Layer.fresh(stateLayer(adoptionFilename))),
    Effect.scoped,
  );
  yield* Console.log(
    "Independent feature state: failed adoption rolled back; retry/duplicate adoption and older reader preserved unknown fields.",
  );
});

const command = Command.make("check-feature-federation", {}, () => checkFeatureFederation).pipe(
  Command.withDescription(
    "Verify emitted feature identity, owned state, migrations, and activation lifetime.",
  ),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
