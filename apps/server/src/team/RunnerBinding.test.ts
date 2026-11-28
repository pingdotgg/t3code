import { expect, it } from "@effect/vitest";
import { EnvironmentId, TeamId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as RunnerBinding from "./RunnerBinding.ts";

it.effect("keeps a runner binding scoped to the peer that installed it", () =>
  Effect.gen(function* () {
    const store = yield* ServerSecretStore.ServerSecretStore;
    const environmentId = EnvironmentId.make("runner");
    const teamId = TeamId.make("hub-team");
    const request = {
      environmentId,
      teamId,
      binding: {
        environmentId,
        teamId,
        runnerSecret: "A".repeat(43),
        teamServerUrl: "https://hub.example.com",
      },
    };
    expect(yield* RunnerBinding.writeRunnerBinding(store, request, "peer-a")).toBe(true);
    expect(yield* RunnerBinding.writeRunnerBinding(store, request, "peer-b")).toBe(false);
    yield* RunnerBinding.clearRunnerBindingForSession(store, "peer-b");
    expect(yield* RunnerBinding.writeRunnerBinding(store, request, "peer-b")).toBe(false);
    yield* RunnerBinding.clearRunnerBindingForSession(store, "peer-a");
    expect(yield* RunnerBinding.writeRunnerBinding(store, request, "peer-b")).toBe(true);
  }).pipe(
    Effect.provide(
      Layer.unwrap(
        Effect.sync(() => {
          const values = new Map<string, Uint8Array>();
          return Layer.mock(ServerSecretStore.ServerSecretStore)({
            get: (key) => Effect.sync(() => Option.fromNullishOr(values.get(key))),
            set: (key, value) =>
              Effect.sync(() => {
                values.set(key, value);
              }),
            remove: (key) =>
              Effect.sync(() => {
                values.delete(key);
              }),
          });
        }),
      ),
    ),
  ),
);
