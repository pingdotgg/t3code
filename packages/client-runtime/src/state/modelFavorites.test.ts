import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as RpcClientError from "effect/rpc/RpcClientError";
import { expect, it } from "vite-plus/test";

import { AVAILABLE_CONNECTION_STATE, type SupervisorConnectionState } from "../connection/model.ts";
import { EnvironmentRpcUnavailableError, scopeRequiredError } from "../rpc/client.ts";
import { createModelFavorites } from "./modelFavorites.ts";

const environmentId = EnvironmentId.make("remote");
const provider = ProviderInstanceId.make("codex");
const connected = (generation: number) =>
  AsyncResult.success({
    ...AVAILABLE_CONNECTION_STATE,
    phase: "connected" as const,
    generation,
  });

it("shows a choice made while disconnected and saves only the last one after reconnecting", async () => {
  const registry = AtomRegistry.make();
  const settingsAtom = Atom.keepAlive(
    Atom.make<ServerSettings | null>({ ...DEFAULT_SERVER_SETTINGS, favorites: [] }),
  );
  // The state still says connected when the first request finds the socket gone.
  const connectionAtom = Atom.keepAlive(Atom.make(connected(1)));
  let online = false;
  const saved: ServerSettingsPatch[] = [];
  const favorites = createModelFavorites({
    updateSettings: {
      label: "update-settings",
      run: (_registry, { input }) =>
        Effect.suspend(() => {
          if (!online) {
            return Effect.fail(
              new EnvironmentRpcUnavailableError({ environmentId, message: "not connected" }),
            );
          }
          saved.push(input.patch);
          return Effect.succeed(applyServerSettingsPatch(registry.get(settingsAtom)!, input.patch));
        }),
    },
    settingsValueAtom: () => settingsAtom,
    connectionStateAtom: () => connectionAtom,
  });
  const starred = () =>
    registry.get(favorites.settingsAtom(environmentId))?.favorites?.map(({ model }) => model);
  const toggle = (model: string) =>
    favorites.toggle(registry, { environmentId, providers: [], row: { provider, model } });

  const choices = [toggle("sol"), toggle("luna"), toggle("luna"), toggle("luna")];
  expect(starred()).toEqual(["sol", "luna"]);

  online = true;
  registry.set(connectionAtom, connected(2));
  const results = await Promise.all(choices);

  expect(results.map((result) => result?._tag ?? null)).toEqual(["Success", null, null, "Success"]);
  expect(saved.flatMap((patch) => patch.setModelFavorites ?? [])).toEqual([
    { provider, model: "sol", favorite: true },
    { provider, model: "luna", favorite: true },
  ]);
  expect(starred()).toEqual(["sol", "luna"]);
  registry.dispose();
});

it("waits for a new connection when the state still says connected as the session goes", async () => {
  const registry = AtomRegistry.make();
  const settingsAtom = Atom.keepAlive(
    Atom.make<ServerSettings | null>({ ...DEFAULT_SERVER_SETTINGS, favorites: [] }),
  );
  const connectionAtom = Atom.keepAlive(
    Atom.make<AsyncResult.AsyncResult<SupervisorConnectionState>>(connected(1)),
  );
  const waitingAgain = Promise.withResolvers<void>();
  let waits = 0;
  let attempts = 0;
  let online = false;
  const favorites = createModelFavorites({
    updateSettings: {
      label: "update-settings",
      run: (_registry, { input }) =>
        Effect.suspend(() => {
          attempts += 1;
          if (attempts === 2) {
            registry.set(
              connectionAtom,
              AsyncResult.success({ ...AVAILABLE_CONNECTION_STATE, phase: "backoff" as const }),
            );
          }
          // The cap ends a runaway loop, so it fails the count below instead of hanging.
          return online || attempts === 10
            ? Effect.succeed(applyServerSettingsPatch(registry.get(settingsAtom)!, input.patch))
            : Effect.fail(
                new EnvironmentRpcUnavailableError({ environmentId, message: "not connected" }),
              );
        }),
    },
    settingsValueAtom: () => settingsAtom,
    connectionStateAtom: () => {
      waits += 1;
      if (waits === 2) waitingAgain.resolve();
      return connectionAtom;
    },
  });

  const choice = favorites.toggle(registry, {
    environmentId,
    providers: [],
    row: { provider, model: "sol" },
  });
  await Promise.race([waitingAgain.promise, choice]);
  expect(attempts).toBe(2);

  online = true;
  registry.set(connectionAtom, connected(2));
  expect((await choice)?._tag).toBe("Success");
  expect(attempts).toBe(3);
  registry.dispose();
});

it("keeps a choice whose permission could not be read while disconnected", async () => {
  const registry = AtomRegistry.make();
  const settingsAtom = Atom.keepAlive(
    Atom.make<ServerSettings | null>({ ...DEFAULT_SERVER_SETTINGS, favorites: [] }),
  );
  const connectionAtom = Atom.keepAlive(
    Atom.make<AsyncResult.AsyncResult<SupervisorConnectionState>>(
      AsyncResult.success(AVAILABLE_CONNECTION_STATE),
    ),
  );
  let granted = false;
  let requests = 0;
  const favorites = createModelFavorites({
    updateSettings: {
      label: "update-settings",
      run: (_registry, { input }) =>
        Effect.suspend(() => {
          requests += 1;
          return granted
            ? Effect.succeed(applyServerSettingsPatch(registry.get(settingsAtom)!, input.patch))
            : Effect.fail(scopeRequiredError(AuthSettingsWriteScope));
        }),
    },
    settingsValueAtom: () => settingsAtom,
    connectionStateAtom: () => connectionAtom,
  });
  const toggle = (model: string) =>
    favorites.toggle(registry, { environmentId, providers: [], row: { provider, model } });

  const choice = toggle("sol");
  granted = true;
  registry.set(connectionAtom, connected(1));
  expect((await choice)?._tag).toBe("Success");
  expect(requests).toBe(2);

  // While connected the refusal is the answer, once the grants were read again.
  granted = false;
  expect((await toggle("luna"))?._tag).toBe("Failure");
  expect(requests).toBe(4);
  registry.dispose();
});

it("does not save a failed first star along with the next one", async () => {
  const registry = AtomRegistry.make();
  const legacyFavorites = [{ provider, model: "legacy" }];
  const settingsAtom = Atom.keepAlive(
    Atom.make<ServerSettings | null>({ ...DEFAULT_SERVER_SETTINGS, favorites: null }),
  );
  let durable = registry.get(settingsAtom)!;
  let requests = 0;
  const favorites = createModelFavorites({
    updateSettings: {
      label: "update-settings",
      run: (_registry, { input }) =>
        Effect.suspend(() => {
          requests += 1;
          if (requests === 1) return Effect.die("refused");
          durable = applyServerSettingsPatch(durable, input.patch);
          return Effect.succeed(durable);
        }),
    },
    settingsValueAtom: () => settingsAtom,
    connectionStateAtom: () => Atom.make(connected(1)),
  });
  await Promise.all(
    ["sol", "luna"].map((model) =>
      favorites.toggle(registry, {
        environmentId,
        providers: [],
        row: { provider, model },
        legacyFavorites,
      }),
    ),
  );
  expect(durable.favorites?.map(({ model }) => model)).toEqual(["legacy", "luna"]);
  registry.dispose();
});

it("does not send a choice again when the reply was lost, so another device's later change stands", async () => {
  const registry = AtomRegistry.make();
  const settingsAtom = Atom.keepAlive(
    Atom.make<ServerSettings | null>({ ...DEFAULT_SERVER_SETTINGS, favorites: [] }),
  );
  const connectionAtom = Atom.keepAlive(Atom.make(connected(1)));
  let durable = registry.get(settingsAtom)!;
  let requests = 0;
  const favorites = createModelFavorites({
    updateSettings: {
      label: "update-settings",
      run: (_registry, { input }) =>
        Effect.suspend(() => {
          requests += 1;
          durable = applyServerSettingsPatch(durable, input.patch);
          return Effect.fail(
            new RpcClientError.RpcClientError({
              reason: new RpcClientError.RpcClientDefect({
                message: "socket closed",
                cause: new Error("socket closed"),
              }),
            }),
          );
        }),
    },
    settingsValueAtom: () => settingsAtom,
    connectionStateAtom: () => connectionAtom,
  });

  const row = { provider, model: "sol" };
  const choice = favorites.toggle(registry, { environmentId, providers: [], row });
  registry.set(connectionAtom, connected(2));
  expect((await choice)?._tag).toBe("Failure");
  expect(durable.favorites).toEqual([row]);
  durable = applyServerSettingsPatch(durable, {
    setModelFavorites: [{ ...row, favorite: false }],
  });
  registry.set(settingsAtom, durable);
  registry.set(connectionAtom, connected(3));

  expect(requests).toBe(1);
  expect(durable.favorites).toEqual([]);
  expect(registry.get(favorites.settingsAtom(environmentId))?.favorites).toEqual([]);
  registry.dispose();
});
