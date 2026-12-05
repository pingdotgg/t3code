import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ServerConfigStreamEvent,
  type UsageHostChoice,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { afterEach, vi } from "vite-plus/test";
import * as ServerConfig from "../../config.ts";
import { ServerSecretStore } from "../../auth/ServerSecretStore.ts";
import { DirectEndpoints } from "../../environment/DirectEndpoints.ts";
import { ServerEnvironment } from "../../environment/ServerEnvironment.ts";
import { CloudflareTunnelService } from "../remote/CloudflareTunnelService.ts";
import * as FleetProfile from "../remote/FleetProfileService.ts";
import { upsertProfileAndEnvironmentInRepo } from "@t3tools/shared/mtalk/githubApp";
import { usageHostRecord } from "./hostFile.ts";
import { usageHostConfigUpdates } from "./hostConfigStream.ts";

vi.mock("node:os", async (original) => ({
  ...(await original<typeof import("node:os")>()),
  hostname: () => "Cedar Mac",
}));
afterEach(() => vi.unstubAllGlobals());
const cedar = EnvironmentId.make("cedar");
const birch = EnvironmentId.make("birch");
const old = usageHostRecord(cedar, "Cedar Mac", "2026-12-04T00:00:00.000Z");
const decodeEvent = Schema.decodeUnknownSync(ServerConfigStreamEvent);
const encodeEvent = Schema.encodeSync(ServerConfigStreamEvent);

function repoNetwork() {
  const files = new Map<string, { content: string; sha: string }>();
  let sequence = 0;
  let fail = false;
  let gate: {
    suffix: string;
    entered: ReturnType<typeof Promise.withResolvers<void>>;
    release: ReturnType<typeof Promise.withResolvers<void>>;
  } | null = null;
  const json = (value: unknown) => new Response(JSON.stringify(value));
  const network = vi.fn<typeof fetch>(async (request, init) => {
    const url = String(request);
    if (fail) return new Response("unreachable", { status: 503 });
    let response: Response;
    if (url.endsWith("/login/oauth/access_token")) response = json({ access_token: "fake-token" });
    else if (url.endsWith("/user")) response = json({ id: 1, login: "example" });
    else if (url.endsWith("/user/installations?per_page=100"))
      response = json({ installations: [{ id: 1 }] });
    else if (url.includes("/user/installations/1/repositories"))
      response = json({
        repositories: ["mtalk-config", "alternate-config"].map((name) => ({
          name,
          full_name: `example/${name}`,
          html_url: `https://example.com/${name}`,
          private: true,
          owner: { login: "example" },
        })),
      });
    else {
      const path = url.split("/repos/example/")[1];
      if (!path) throw new Error(`Unexpected fixture request ${url}`);
      if (init?.method === "PUT") {
        const body = JSON.parse(String(init.body));
        const current = files.get(path);
        if ((current?.sha ?? undefined) !== body.sha)
          return new Response("conflict", { status: 409 });
        const sha = String(++sequence);
        files.set(path, { content: Buffer.from(body.content, "base64").toString("utf8"), sha });
        response = json({ content: { sha } });
      } else if (path.endsWith("/contents/environments")) {
        const prefix = `${path}/`;
        response = json(
          [...files.keys()]
            .filter((key) => key.startsWith(prefix))
            .map((key) => ({
              type: "file",
              name: key.slice(prefix.length),
              path: `environments/${key.slice(prefix.length)}`,
            })),
        );
      } else {
        const file = files.get(path);
        response = file
          ? json({
              type: "file",
              sha: file.sha,
              encoding: "base64",
              content: Buffer.from(file.content).toString("base64"),
            })
          : new Response("", { status: 404 });
      }
    }
    if (gate && url.endsWith(gate.suffix) && init?.method !== "PUT") {
      const held = gate;
      gate = null;
      held.entered.resolve();
      await held.release.promise;
    }
    return response;
  });
  return {
    network,
    fail: (value: boolean) => {
      fail = value;
    },
    host: (choice: UsageHostChoice) =>
      files.set("mtalk-config/contents/usage-host.json", {
        content: JSON.stringify(choice),
        sha: String(++sequence),
      }),
    hold: (suffix: string) => {
      const held = {
        suffix,
        entered: Promise.withResolvers<void>(),
        release: Promise.withResolvers<void>(),
      };
      gate = held;
      return {
        entered: Effect.promise(() => held.entered.promise),
        release: () => held.release.resolve(),
      };
    },
  };
}

const fixture = Effect.fn("test.fleetProfileHost.fixture")(function* () {
  const network = repoNetwork();
  vi.stubGlobal("fetch", network.network);
  const config = yield* ServerConfig.ServerConfig;
  const secrets = new Map<string, Uint8Array>();
  const secretStore = ServerSecretStore.of({
    get: (name) => Effect.sync(() => Option.fromUndefinedOr(secrets.get(name))),
    set: (name, bytes) =>
      Effect.sync(() => {
        secrets.set(name, bytes);
      }),
    create: () => Effect.die("unused"),
    getOrCreateRandom: () => Effect.die("unused"),
    remove: (name) =>
      Effect.sync(() => {
        secrets.delete(name);
      }),
  });
  const dependencies = Layer.mergeAll(
    Layer.succeed(ServerConfig.ServerConfig, config),
    Layer.succeed(ServerSecretStore, secretStore),
    Layer.succeed(ServerEnvironment, {
      getEnvironmentId: Effect.succeed(cedar),
      getDescriptor: Effect.die("unused"),
    }),
    Layer.succeed(DirectEndpoints, {
      resolveAvailable: () => Effect.succeed([]),
      resolve: () => Effect.succeed([]),
    }),
    Layer.succeed(CloudflareTunnelService, {
      getPublicUrl: () => Effect.succeed(null),
      status: () => Effect.die("unused"),
      configure: () => Effect.die("unused"),
      disconnect: () => Effect.die("unused"),
    }),
  );
  const start = Effect.fn("test.fleetProfileHost.start")(function* () {
    const scope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
      Scope.close(scope, Exit.void),
    );
    const context = yield* Layer.buildWithScope(
      FleetProfile.layer.pipe(Layer.provide(dependencies)),
      scope,
    );
    return {
      service: Context.get(context, FleetProfile.FleetProfileService),
      stop: Scope.close(scope, Exit.void),
    };
  });
  const first = yield* start();
  const signIn = first.service.pollDeviceAuth({
    githubClientId: "fake-client",
    deviceCode: "fake-code",
  });
  return { ...network, ...first, start, signIn, secrets };
});
const provided = <A, E, R>(effect: Effect.Effect<A, E, R | ServerConfig.ServerConfig>) =>
  effect.pipe(
    Effect.provide(
      ServerConfig.layerTest("/example/project", { prefix: "mtalk-host-service-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
    Effect.scoped,
  );

it.effect(
  "hides host and write eligibility while signed out or sync failed, and clears on sign-out and repo change",
  () =>
    provided(
      Effect.gen(function* () {
        const f = yield* fixture();
        expect(yield* f.service.usageHostState).toEqual({
          mtalkUsageHost: null,
          mtalkUsageHostWritable: false,
        });
        f.host(old);
        yield* f.signIn;
        expect(yield* f.service.usageHostState).toEqual({
          mtalkUsageHost: old,
          mtalkUsageHostWritable: true,
        });
        f.fail(true);
        yield* f.service.setUsageHost(null).pipe(Effect.flip);
        expect((yield* f.service.usageHostState).mtalkUsageHost).toEqual(old);
        yield* f.service.syncNow().pipe(Effect.flip);
        expect(yield* f.service.usageHostState).toEqual({
          mtalkUsageHost: null,
          mtalkUsageHostWritable: false,
        });
        f.fail(false);
        yield* f.service.syncNow();
        expect((yield* f.service.usageHostState).mtalkUsageHost).toEqual(old);
        yield* f.service.configure({ configRepoFullName: "example/alternate-config" });
        expect((yield* f.service.usageHostState).mtalkUsageHost).toBeNull();
        yield* f.service.configure({ configRepoFullName: "example/mtalk-config" });
        yield* f.service.syncNow();
        yield* f.service.signOut();
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;
        expect(
          JSON.parse(yield* fs.readFileString(path.join(config.stateDir, "mtalk-profile.json")))
            .usageHost,
        ).toBeNull();
        expect(yield* f.service.usageHostState).toEqual({
          mtalkUsageHost: null,
          mtalkUsageHostWritable: false,
        });
        yield* f.stop;
        const restarted = yield* f.start();
        expect((yield* restarted.service.usageHostState).mtalkUsageHost).toBeNull();
      }),
    ),
);

it.effect(
  "a save landing mid-sync survives the stale read, and a later stale sync cannot revert it",
  () =>
    provided(
      Effect.gen(function* () {
        const f = yield* fixture();
        f.host(old);
        yield* f.signIn;
        const held = f.hold("/contents/usage-host.json");
        const sync = yield* f.service.syncNow().pipe(Effect.forkChild);
        yield* held.entered;
        const saved = yield* f.service.setUsageHost(null);
        held.release();
        yield* Fiber.join(sync);
        expect((yield* f.service.usageHostState).mtalkUsageHost).toEqual(saved);
        f.host(old);
        yield* f.service.syncNow();
        expect((yield* f.service.usageHostState).mtalkUsageHost).toEqual(saved);
      }),
    ),
);

it.effect(
  "persisted host survives restart before the next sync returns, but is hidden without credentials",
  () =>
    provided(
      Effect.gen(function* () {
        const f = yield* fixture();
        yield* f.signIn;
        const saved = yield* f.service.setUsageHost(cedar);
        yield* f.stop;
        const held = f.hold("/user/installations?per_page=100");
        const restarted = yield* f.start();
        yield* held.entered;
        expect((yield* restarted.service.usageHostState).mtalkUsageHost).toEqual(saved);
        held.release();
        yield* restarted.stop;
        f.secrets.clear();
        const signedOut = yield* f.start();
        expect(yield* signedOut.service.usageHostState).toEqual({
          mtalkUsageHost: null,
          mtalkUsageHostWritable: false,
        });
      }),
    ),
);

it.effect(
  "set emits settingsUpdated with the host and eligibility, without a reconnect duplicate",
  () =>
    provided(
      Effect.gen(function* () {
        const f = yield* fixture();
        yield* f.signIn;
        const initial = yield* f.service.usageHostState;
        const subscribed = yield* Deferred.make<void>();
        const updates = usageHostConfigUpdates(
          f.service.usageHostChanges.pipe(
            Stream.tap(() => Deferred.succeed(subscribed, undefined)),
          ),
          initial,
          Effect.succeed(DEFAULT_SERVER_SETTINGS),
        );
        const pushed = yield* updates.pipe(
          Stream.map((event) => decodeEvent(encodeEvent(event))),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Deferred.await(subscribed);
        const saved = yield* f.service.setUsageHost(cedar);
        expect(yield* Fiber.join(pushed)).toMatchObject([
          {
            type: "settingsUpdated",
            payload: { mtalkUsageHost: saved, mtalkUsageHostWritable: true },
          },
        ]);
      }),
    ),
);

it.effect(
  "config updates suppress the replayed initial report but keep changes during snapshot delivery",
  () =>
    Effect.gen(function* () {
      const initial = { mtalkUsageHost: old, mtalkUsageHostWritable: true };
      expect(
        yield* usageHostConfigUpdates(
          Stream.make(initial, { ...initial, mtalkUsageHost: { ...old } }),
          initial,
          Effect.succeed(DEFAULT_SERVER_SETTINGS),
        ).pipe(Stream.runCollect),
      ).toEqual([]);
      const changed = {
        ...initial,
        mtalkUsageHost: usageHostRecord(null, null, "2026-12-04T00:01:00.000Z"),
      };
      expect(
        yield* usageHostConfigUpdates(
          Stream.succeed(changed),
          initial,
          Effect.succeed(DEFAULT_SERVER_SETTINGS),
        ).pipe(Stream.runCollect),
      ).toMatchObject([{ type: "settingsUpdated", payload: changed }]);
    }),
);

it.effect("syncs the fleet once when a chosen Mac is missing before saving or failing", () =>
  provided(
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.signIn;
      yield* Effect.promise(() =>
        upsertProfileAndEnvironmentInRepo(
          {
            accessToken: "fake-token",
            owner: "example",
            repo: "mtalk-config",
            profileDoc: {
              version: 1,
              ownerGithubId: 1,
              ownerLogin: "example",
              updatedAt: old.savedAt,
            },
            environmentDoc: {
              version: 1,
              environmentId: birch,
              label: "Birch Mac",
              platform: "darwin",
              endpoints: [],
              updatedAt: old.savedAt,
            },
          },
          f.network,
        ),
      );
      const syncs = () =>
        f.network.mock.calls.filter(([url]) =>
          String(url).endsWith("/user/installations?per_page=100"),
        ).length;
      const before = syncs();
      expect(yield* f.service.setUsageHost(birch)).toMatchObject({
        environmentId: birch,
        label: "Birch Mac",
      });
      expect(syncs()).toBe(before + 1);
      const beforeMissing = syncs();
      yield* f.service.setUsageHost(EnvironmentId.make("missing")).pipe(Effect.flip);
      expect(syncs()).toBe(beforeMissing + 1);
    }),
  ),
);

it.effect("fleet sync propagates a newer saved host from the repo", () =>
  provided(
    Effect.gen(function* () {
      const f = yield* fixture();
      f.host(old);
      yield* f.signIn;
      expect((yield* f.service.usageHostState).mtalkUsageHost).toEqual(old);
      const newer = usageHostRecord(birch, "Birch Mac", "2026-12-04T00:01:00.000Z");
      f.host(newer);
      yield* f.service.syncNow();
      expect((yield* f.service.usageHostState).mtalkUsageHost).toEqual(newer);
    }),
  ),
);
