import { describe, expect, it } from "@effect/vitest";
import {
  type AssetCreateUrlResult,
  type AssetResource,
  AssetWorkspaceAssetNotFoundError,
  EnvironmentId,
  ProjectId,
  ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import { RpcClientError } from "effect/rpc";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  type PreparedConnection,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { resolveMediaSource } from "../mediaSource.ts";
import type * as RpcSession from "../rpc/session.ts";
import {
  ASSET_URL_MAX_IN_FLIGHT,
  assetUrlStateFromResult,
  createAssetEnvironmentAtoms,
  makeRevisionedAssetUrlFamily,
  createProjectFaviconUrlAtomFamily,
  isAssetUrlRefused,
  resolveAssetUrl,
  retainShownAssetUrl,
} from "./assets.ts";

describe("project favicon URL cache", () => {
  it("preserves already-resolved Noise asset URLs when noiseAssetOrigin is also present", () => {
    const resolved = assetUrlStateFromResult(
      AsyncResult.success({
        relativeUrl: "http://127.0.0.1:43210/api/assets/signed/icon.png",
        expiresAt: 1_000,
      }),
      "t3noise://environment",
      "http://127.0.0.1:43210",
    );
    expect(resolved).toEqual({
      _tag: "Success",
      url: "http://127.0.0.1:43210/api/assets/signed/icon.png",
      expiresAt: 1_000,
    });
    expect(resolveAssetUrl("t3noise://environment", "blob:https://app.t3.codes/uuid-1")).toBe(
      "blob:https://app.t3.codes/uuid-1",
    );
    expect(resolveAssetUrl("t3noise://environment", "data:image/png;base64,abc")).toBe(
      "data:image/png;base64,abc",
    );
    expect(
      resolveAssetUrl(
        "http://127.0.0.1:43210/uuid-1/api/ssh-bridge/bridge_1234",
        "http://127.0.0.1:43210/uuid-1/api/ssh-bridge/bridge_1234/api/assets/signed/icon.png",
      ),
    ).toBe("http://127.0.0.1:43210/uuid-1/api/ssh-bridge/bridge_1234/api/assets/signed/icon.png");
    expect(
      resolveAssetUrl(
        "https://host-a.test/api/ssh-bridge/bridge_1234/a/ticket-1",
        "/api/assets/signed/icon.png",
      ),
    ).toBe("https://host-a.test/api/ssh-bridge/bridge_1234/a/ticket-1/api/assets/signed/icon.png");
  });

  it("keeps projects sharing a workspace in separate URL queries", () => {
    const resources: Array<AssetResource> = [];
    const favicon = createProjectFaviconUrlAtomFamily({
      createUrl: ({ input }) => {
        resources.push(input.resource);
        return Atom.make(AsyncResult.success({ relativeUrl: "/icon.svg", expiresAt: 0 }));
      },
      preparedConnection: () => Atom.make(Option.some({ httpBaseUrl: "https://remote.test" })),
    });
    const registry = AtomRegistry.make();
    const target = { environmentId: EnvironmentId.make("remote"), cwd: "/workspace" };
    try {
      for (const id of ["first", "second"]) {
        registry.get(favicon({ ...target, projectId: ProjectId.make(id) }));
      }
      expect(resources).toEqual([
        { _tag: "project-favicon", cwd: target.cwd, projectId: "first" },
        { _tag: "project-favicon", cwd: target.cwd, projectId: "second" },
      ]);
    } finally {
      registry.dispose();
    }
  });

  it("does not reuse another environment, workspace, or selected icon's cached URL", () => {
    const registry = AtomRegistry.make();
    const result = Atom.make<AsyncResult.AsyncResult<AssetCreateUrlResult, unknown>>(
      AsyncResult.success({
        expiresAt: 4_000_000_000_000,
        relativeUrl: "/api/assets/token/icon.svg",
      }),
    );
    const favicon = createProjectFaviconUrlAtomFamily({
      createUrl: () => result,
      preparedConnection: () => Atom.make(Option.some({ httpBaseUrl: "https://remote.test" })),
    });
    const target = { environmentId: EnvironmentId.make("remote"), cwd: "/workspace" };
    const unmount = registry.mount(favicon(target));
    try {
      expect(registry.get(favicon(target))).toBe("https://remote.test/api/assets/token/icon.svg");
      registry.set(result, AsyncResult.failure(Cause.die("disconnected")));
      expect(
        registry.get(favicon({ ...target, environmentId: EnvironmentId.make("other") })),
      ).toBeNull();
      expect(registry.get(favicon({ ...target, cwd: "/other" }))).toBeNull();
      expect(registry.get(favicon({ ...target, faviconPath: "brand.svg" }))).toBeNull();
      expect(registry.get(favicon({ ...target, faviconPath: null }))).toBe(
        "https://remote.test/api/assets/token/icon.svg",
      );
    } finally {
      unmount();
      registry.dispose();
    }
  });
});

/**
 * Environments whose `assets.createUrl` never answers until the test releases a call.
 * `started` receives the environment of each call as it begins, and `inFlight` counts
 * calls that have begun and not yet been released or interrupted.
 */
const makeAssetUrlHarness = Effect.fn("TestAssetUrl.makeHarness")(function* (
  environmentIds: ReadonlyArray<EnvironmentId>,
) {
  const started = yield* Queue.unbounded<EnvironmentId>();
  const inFlight = new Map<EnvironmentId, number>();
  const maxInFlight = new Map<EnvironmentId, number>();
  const releases = new Map<EnvironmentId, Queue.Queue<void>>();
  const supervisors = new Map<
    EnvironmentId,
    EnvironmentSupervisor.EnvironmentSupervisor["Service"]
  >();
  const sessions = new Map<
    EnvironmentId,
    SubscriptionRef.SubscriptionRef<Option.Option<RpcSession.RpcSession>>
  >();
  const makeSession = (environmentId: EnvironmentId) =>
    ({
      client: {
        [WS_METHODS.assetsCreateUrl]: () =>
          Effect.gen(function* () {
            const now = (inFlight.get(environmentId) ?? 0) + 1;
            inFlight.set(environmentId, now);
            maxInFlight.set(environmentId, Math.max(maxInFlight.get(environmentId) ?? 0, now));
            yield* Queue.offer(started, environmentId);
            yield* Queue.take(releases.get(environmentId)!);
            return { relativeUrl: "/api/assets/token/image.png", expiresAt: 4_000_000_000_000 };
          }).pipe(
            Effect.ensuring(
              Effect.sync(() =>
                inFlight.set(environmentId, (inFlight.get(environmentId) ?? 1) - 1),
              ),
            ),
          ),
      },
    }) as unknown as RpcSession.RpcSession;
  for (const environmentId of environmentIds) {
    releases.set(environmentId, yield* Queue.unbounded<void>());
    const session = yield* SubscriptionRef.make(Option.some(makeSession(environmentId)));
    sessions.set(environmentId, session);
    supervisors.set(
      environmentId,
      EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: new PrimaryConnectionTarget({
          environmentId,
          label: environmentId,
          httpBaseUrl: "https://assets.example.test",
          wsBaseUrl: "wss://assets.example.test",
        }),
        state: yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          desired: true,
          network: "online",
          phase: "connected",
          attempt: 1,
          generation: 1,
        }),
        session,
        prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]),
    );
  }
  const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (environmentId, effect) =>
    Effect.provideService(
      effect,
      EnvironmentSupervisor.EnvironmentSupervisor,
      supervisors.get(environmentId)!,
    );
  const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
    environmentId,
    stream,
  ) =>
    Stream.provideService(
      stream,
      EnvironmentSupervisor.EnvironmentSupervisor,
      supervisors.get(environmentId)!,
    );
  const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
    run,
    followStream,
  } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  const atoms = createAssetEnvironmentAtoms(
    Atom.runtime(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry)),
  );
  return {
    started,
    inFlight: (environmentId: EnvironmentId) => inFlight.get(environmentId) ?? 0,
    maxInFlight: (environmentId: EnvironmentId) => maxInFlight.get(environmentId) ?? 0,
    release: (environmentId: EnvironmentId) => Queue.offer(releases.get(environmentId)!, undefined),
    replaceSession: (environmentId: EnvironmentId) =>
      SubscriptionRef.set(sessions.get(environmentId)!, Option.some(makeSession(environmentId))),
    mountImages: (environmentId: EnvironmentId, count: number) => {
      for (let index = 0; index < count; index += 1) {
        registry.mount(
          atoms.createUrl({
            environmentId,
            input: { resource: { _tag: "attachment", attachmentId: `image-${index}` } },
          }),
        );
      }
    },
  };
});

describe("asset URL requests", () => {
  const remote = EnvironmentId.make("asset-remote");

  it.effect("keeps a thread of images from flooding one environment with requests", () =>
    Effect.gen(function* () {
      const harness = yield* makeAssetUrlHarness([remote]);
      const total = ASSET_URL_MAX_IN_FLIGHT * 3;
      harness.mountImages(remote, total);

      for (let call = 0; call < ASSET_URL_MAX_IN_FLIGHT; call += 1) {
        yield* Queue.take(harness.started);
      }
      expect(harness.inFlight(remote)).toBe(ASSET_URL_MAX_IN_FLIGHT);

      // Each answer admits the next waiting request.
      for (let call = 0; call < total; call += 1) {
        yield* harness.release(remote);
        if (call < total - ASSET_URL_MAX_IN_FLIGHT) yield* Queue.take(harness.started);
      }
      expect(harness.maxInFlight(remote)).toBe(ASSET_URL_MAX_IN_FLIGHT);
    }),
  );

  it.effect("frees the limit when the session behind the requests is replaced", () =>
    Effect.gen(function* () {
      const harness = yield* makeAssetUrlHarness([remote]);
      harness.mountImages(remote, ASSET_URL_MAX_IN_FLIGHT * 2);
      for (let call = 0; call < ASSET_URL_MAX_IN_FLIGHT; call += 1) {
        yield* Queue.take(harness.started);
      }

      yield* harness.replaceSession(remote);
      for (let call = 0; call < ASSET_URL_MAX_IN_FLIGHT; call += 1) {
        yield* Queue.take(harness.started);
      }
      expect(harness.maxInFlight(remote)).toBe(ASSET_URL_MAX_IN_FLIGHT);
    }),
  );
});

describe("desktop-local media fallback", () => {
  const remote = EnvironmentId.make("media-remote");
  const local = EnvironmentId.make("media-local");
  const threadId = ThreadId.make("remote-thread");

  // The remote is missing every file; the desktop has one at every absolute path.
  const makeFallback = Effect.fn("TestAssetUrl.makeFallback")(function* (
    initialLocal: {
      readonly environmentId: EnvironmentId;
      readonly httpBaseUrl: string;
    } | null = {
      environmentId: local,
      httpBaseUrl: "https://media-local.test",
    },
  ) {
    const calls: Array<EnvironmentId> = [];
    const requestedResources: Array<{
      readonly environmentId: EnvironmentId;
      readonly resource: AssetResource;
    }> = [];
    const supervisor = (environmentId: EnvironmentId) =>
      Effect.gen(function* () {
        const session = {
          client: {
            [WS_METHODS.assetsCreateUrl]: ({ resource }: { resource: AssetResource }) =>
              Effect.suspend(() => {
                calls.push(environmentId);
                requestedResources.push({ environmentId, resource });
                return environmentId === remote
                  ? Effect.fail(new AssetWorkspaceAssetNotFoundError({ resource }))
                  : Effect.succeed({ relativeUrl: "/api/assets/t/local.png", expiresAt: 4e12 });
              }),
          },
        } as unknown as RpcSession.RpcSession;
        return EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: new PrimaryConnectionTarget({
            environmentId,
            label: environmentId,
            httpBaseUrl: `https://${environmentId}.test`,
            wsBaseUrl: `wss://${environmentId}.test`,
          }),
          state: yield* SubscriptionRef.make<SupervisorConnectionState>({
            ...AVAILABLE_CONNECTION_STATE,
            desired: true,
            network: "online",
            phase: "connected",
            attempt: 1,
            generation: 1,
          }),
          session: yield* SubscriptionRef.make(Option.some(session)),
          prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      });
    const supervisors = new Map([
      [remote, yield* supervisor(remote)],
      [local, yield* supervisor(local)],
    ]);
    type Registry = EnvironmentRegistry.EnvironmentRegistry["Service"];
    const run: Registry["run"] = (environmentId, effect) =>
      Effect.provideService(
        effect,
        EnvironmentSupervisor.EnvironmentSupervisor,
        supervisors.get(environmentId)!,
      );
    const followStream: Registry["followStream"] = (environmentId, stream) =>
      Stream.provideService(
        stream,
        EnvironmentSupervisor.EnvironmentSupervisor,
        supervisors.get(environmentId)!,
      );
    const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
      run,
      followStream,
    } as unknown as Registry);
    const registry = AtomRegistry.make();
    yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
    const localMediaEnvironment = Atom.make(initialLocal);
    const atoms = createAssetEnvironmentAtoms(
      Atom.runtime(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry)),
      localMediaEnvironment,
    );
    const load = (source: string) => {
      const media = resolveMediaSource(source, { threadId, workspaceRoot: "/tmp/repo" });
      if (media?.access !== "environment") throw new Error(`${source} is not host media`);
      calls.length = 0;
      return AtomRegistry.getResult(
        registry,
        atoms.createUrl({ environmentId: remote, input: { resource: media.resource } }),
      ).pipe(
        Effect.result,
        Effect.map((result) => ({ loaded: result._tag === "Success", calls: [...calls] })),
      );
    };
    return { load, registry, atoms, localMediaEnvironment, requestedResources };
  });

  it.effect("keeps a relative Markdown image on the thread's environment", () =>
    Effect.gen(function* () {
      const { load } = yield* makeFallback();
      expect(yield* load("docs/report.png")).toEqual({ loaded: false, calls: [remote] });
      // The same resolved path written absolute still falls back, and shares no cached result.
      expect(yield* load("/tmp/repo/docs/report.png")).toEqual({
        loaded: true,
        calls: [remote, local],
      });
    }),
  );

  it.effect("ignores structurally identical local media environment updates", () =>
    Effect.gen(function* () {
      const { registry, atoms, localMediaEnvironment, requestedResources } = yield* makeFallback();
      const resource: AssetResource = {
        _tag: "media-file",
        threadId,
        path: "/tmp/repo/docs/report.png",
      };
      const query = atoms.createUrl({ environmentId: remote, input: { resource } });
      const unmount = registry.mount(query);
      yield* Effect.addFinalizer(() => Effect.sync(unmount));

      const initial = yield* AtomRegistry.getResult(registry, query, {
        suspendOnWaiting: true,
      }).pipe(Effect.result);
      expect(initial._tag).toBe("Success");
      expect(requestedResources).toEqual([
        { environmentId: remote, resource },
        { environmentId: local, resource },
      ]);

      requestedResources.length = 0;
      registry.set(localMediaEnvironment, {
        environmentId: local,
        httpBaseUrl: "https://media-local.test",
      });
      const after = yield* AtomRegistry.getResult(registry, query, {
        suspendOnWaiting: true,
      }).pipe(Effect.result);
      expect(after._tag).toBe("Success");
      expect(requestedResources).toEqual([]);
    }),
  );

  it.effect(
    "refreshes only remote non-hostOnly media queries when local media environment becomes available or changes URL",
    () =>
      Effect.gen(function* () {
        const { registry, atoms, localMediaEnvironment, requestedResources } =
          yield* makeFallback(null);
        const remoteResource: AssetResource = {
          _tag: "media-file",
          threadId,
          path: "/tmp/repo/docs/report.png",
        };
        const hostOnlyResource: AssetResource = {
          _tag: "media-file",
          threadId,
          path: "/tmp/repo/docs/host-only.png",
          hostOnly: true,
        };
        const localResource: AssetResource = {
          _tag: "media-file",
          threadId,
          path: "/tmp/repo/docs/local-only.png",
        };
        const remoteQuery = atoms.createUrl({
          environmentId: remote,
          input: { resource: remoteResource },
        });
        const hostOnlyQuery = atoms.createUrl({
          environmentId: remote,
          input: { resource: hostOnlyResource },
        });
        const localQuery = atoms.createUrl({
          environmentId: local,
          input: { resource: localResource },
        });
        const unmountRemote = registry.mount(remoteQuery);
        const unmountHostOnly = registry.mount(hostOnlyQuery);
        const unmountLocal = registry.mount(localQuery);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            unmountRemote();
            unmountHostOnly();
            unmountLocal();
          }),
        );

        expect(
          (yield* AtomRegistry.getResult(registry, remoteQuery, { suspendOnWaiting: true }).pipe(
            Effect.result,
          ))._tag,
        ).toBe("Failure");
        expect(
          (yield* AtomRegistry.getResult(registry, hostOnlyQuery, { suspendOnWaiting: true }).pipe(
            Effect.result,
          ))._tag,
        ).toBe("Failure");
        expect(
          (yield* AtomRegistry.getResult(registry, localQuery, { suspendOnWaiting: true }).pipe(
            Effect.result,
          ))._tag,
        ).toBe("Success");

        requestedResources.length = 0;
        registry.set(localMediaEnvironment, {
          environmentId: local,
          httpBaseUrl: "https://media-local.test",
        });
        const recovered = yield* AtomRegistry.getResult(registry, remoteQuery, {
          suspendOnWaiting: true,
        }).pipe(Effect.result);
        expect(recovered._tag).toBe("Success");
        if (recovered._tag === "Success") {
          expect(recovered.success.relativeUrl).toBe(
            "https://media-local.test/api/assets/t/local.png",
          );
        }
        yield* AtomRegistry.getResult(registry, hostOnlyQuery, { suspendOnWaiting: true }).pipe(
          Effect.result,
        );
        yield* AtomRegistry.getResult(registry, localQuery, { suspendOnWaiting: true }).pipe(
          Effect.result,
        );
        expect(requestedResources).toEqual([
          { environmentId: remote, resource: remoteResource },
          { environmentId: local, resource: remoteResource },
        ]);

        requestedResources.length = 0;
        registry.set(localMediaEnvironment, {
          environmentId: local,
          httpBaseUrl: "https://media-local-2.test",
        });
        const updated = yield* AtomRegistry.getResult(registry, remoteQuery, {
          suspendOnWaiting: true,
        }).pipe(Effect.result);
        expect(updated._tag).toBe("Success");
        if (updated._tag === "Success") {
          expect(updated.success.relativeUrl).toBe(
            "https://media-local-2.test/api/assets/t/local.png",
          );
        }
        yield* AtomRegistry.getResult(registry, hostOnlyQuery, { suspendOnWaiting: true }).pipe(
          Effect.result,
        );
        yield* AtomRegistry.getResult(registry, localQuery, { suspendOnWaiting: true }).pipe(
          Effect.result,
        );
        expect(requestedResources).toEqual([
          { environmentId: remote, resource: remoteResource },
          { environmentId: local, resource: remoteResource },
        ]);
      }),
  );
});

const revisionedEnvironmentId = EnvironmentId.make("environment-1");
const revisionedResource: AssetResource = {
  _tag: "workspace-file",
  threadId: ThreadId.make("thread-1"),
  path: "docs/diagram.png",
};

type MintResult = AsyncResult.AsyncResult<{
  relativeUrl: string;
  expiresAt: number;
  fileRevision?: string;
}>;

const minted = (n: number, fileRevision?: string): MintResult =>
  AsyncResult.success({
    relativeUrl: `/a/${n}`,
    expiresAt: 60 * 60_000,
    ...(fileRevision === undefined ? {} : { fileRevision }),
  });

// A stand-in for the asset URL query: a refresh starts a mint (counted, shown as
// waiting) and `settle` completes the latest one.
function setup(initial: MintResult) {
  let mints = 0;
  // Node removal runs on the registry's scheduler; `unmount` flushes it so the
  // next mount of the same revision builds a fresh node.
  const scheduled: Array<() => void> = [];
  const registry = AtomRegistry.make({
    scheduleTask: (task) => {
      scheduled.push(task);
      return () => {};
    },
  });
  const server = Atom.make(initial).pipe(Atom.keepAlive);
  const query = Atom.readable(
    (get) => get(server),
    () => {
      mints += 1;
      registry.set(server, AsyncResult.waiting(registry.get(server)));
    },
  ).pipe(Atom.keepAlive);
  const revisioned = makeRevisionedAssetUrlFamily(
    () => query,
    () => 0,
  );
  const atom = (revision: string | null) =>
    revisioned({
      environmentId: revisionedEnvironmentId,
      input: { resource: revisionedResource },
      revision,
    });
  const mount = (revision: string | null) => {
    const release = registry.mount(atom(revision));
    return () => {
      release();
      for (const task of scheduled.splice(0)) task();
    };
  };
  const settle = (fileRevision?: string) => registry.set(server, minted(mints + 1, fileRevision));
  const url = (revision: string | null) => {
    const result = registry.get(atom(revision));
    return result._tag === "Success" ? result.value.relativeUrl : null;
  };
  return { mount, settle, url, mints: () => mints };
}

describe("makeRevisionedAssetUrlFamily", () => {
  it("re-mints a settled URL on first read and on each new revision, not on remount", () => {
    const { mount, settle, mints } = setup(minted(0));

    mount("mutation-1")();
    expect(mints()).toBe(1);
    settle();

    mount("mutation-1")();
    expect(mints()).toBe(1);

    mount("mutation-2")();
    expect(mints()).toBe(2);
  });

  it("keeps the URL while the file is unchanged and swaps it once the file changes", () => {
    const { mount, settle, url } = setup(minted(0, "file-a"));

    const first = mount("mutation-1");
    settle("file-a");
    first();

    const unchanged = mount("mutation-2");
    settle("file-a");
    expect(url("mutation-2")).toBe("/a/0");
    unchanged();

    // The query now holds /a/3; a later revision must still keep the URL on screen.
    const stillUnchanged = mount("mutation-3");
    expect(url("mutation-3")).toBe("/a/0");
    settle("file-a");
    expect(url("mutation-3")).toBe("/a/0");
    stillUnchanged();

    const edited = mount("mutation-4");
    settle("file-b");
    expect(url("mutation-4")).toBe("/a/5");
    edited();
  });

  it("hands a path the contract would reject to the server instead of throwing", () => {
    const resource: AssetResource = { ...revisionedResource, path: `/${"d/".repeat(2100)}x.png` };
    const requested: Array<AssetResource> = [];
    const revisioned = makeRevisionedAssetUrlFamily(({ input }) => {
      requested.push(input.resource);
      return Atom.make(AsyncResult.failure<AssetCreateUrlResult, string>(Cause.fail("too long")));
    });
    const result = AtomRegistry.make().get(
      revisioned({ environmentId: revisionedEnvironmentId, input: { resource }, revision: null }),
    );

    expect(requested).toEqual([resource]);
    expect(result._tag).toBe("Failure");
  });
});

describe("retainShownAssetUrl", () => {
  const state = { _tag: "Success", url: "https://host.example/image.png", expiresAt: 1 } as const;
  const shown = { key: "image", state };

  // regression: #54948 a dropped connection clears the route and fails the query
  it("keeps the shown URL while the connection is down or the URL is minted again", () => {
    expect(retainShownAssetUrl(null, "image", state, false)).toEqual(shown);
    expect(retainShownAssetUrl(shown, "image", { ...state }, false)).toBe(shown);
    for (const phase of ["offline", "reconnecting", "connecting", "available", "error"] as const) {
      // The route is cleared before the query settles, then the query fails.
      for (const lost of [{ _tag: "Loading" }, { _tag: "Failure" }] as const) {
        expect(
          retainShownAssetUrl(shown, "image", lost, isAssetUrlRefused(lost, phase, false)),
        ).toBe(shown);
      }
    }
    // Connected again, with the failed query running once more.
    expect(
      retainShownAssetUrl(
        shown,
        "image",
        { _tag: "Failure" },
        isAssetUrlRefused({ _tag: "Failure" }, "connected", true),
      ),
    ).toBe(shown);
  });

  it("drops the shown URL when the host refuses it or the image changes", () => {
    const failure = { _tag: "Failure" } as const;
    expect(
      retainShownAssetUrl(shown, "image", failure, isAssetUrlRefused(failure, "connected", false)),
    ).toBeNull();
    const denied = { _tag: "Failure", reason: "missing-file-access" } as const;
    expect(
      retainShownAssetUrl(shown, "image", denied, isAssetUrlRefused(denied, "offline", false)),
    ).toBeNull();
    expect(retainShownAssetUrl(shown, "other", { _tag: "Loading" }, false)).toBeNull();
  });
});

describe("assets.createUrls micro-batching", () => {
  const makeBatchHarness = Effect.fn("TestAssetBatch.makeHarness")(function* (handlers: {
    readonly initialConfig?: Effect.Effect<{
      readonly environment: {
        readonly capabilities: { readonly assetsBatchCreateUrls?: boolean };
      };
    }>;
    readonly createUrl: (input: {
      readonly resource: AssetResource;
    }) => Effect.Effect<AssetCreateUrlResult, unknown>;
    readonly createUrls: (input: {
      readonly resources: ReadonlyArray<AssetResource>;
    }) => Effect.Effect<
      {
        readonly results: ReadonlyArray<
          | { readonly _tag: "ok"; readonly value: AssetCreateUrlResult }
          | { readonly _tag: "err"; readonly error: unknown }
        >;
      },
      unknown
    >;
  }) {
    const envId = EnvironmentId.make("env-batch");
    const makeSession = () =>
      ({
        initialConfig:
          handlers.initialConfig ??
          Effect.succeed({ environment: { capabilities: { assetsBatchCreateUrls: true } } }),
        client: {
          [WS_METHODS.assetsCreateUrl]: handlers.createUrl,
          [WS_METHODS.assetsCreateUrls]: handlers.createUrls,
        },
      }) as unknown as RpcSession.RpcSession;
    const sessionRef = yield* SubscriptionRef.make(Option.some(makeSession()));
    const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
      target: new PrimaryConnectionTarget({
        environmentId: envId,
        label: "Batch Env",
        httpBaseUrl: "https://assets.example.test",
        wsBaseUrl: "wss://assets.example.test",
      }),
      state: yield* SubscriptionRef.make<SupervisorConnectionState>({
        ...AVAILABLE_CONNECTION_STATE,
        desired: true,
        network: "online",
        phase: "connected",
        attempt: 1,
        generation: 1,
      }),
      session: sessionRef,
      prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
      connect: Effect.void,
      disconnect: Effect.void,
      retryNow: Effect.void,
    } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
    const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (
      _environmentId,
      effect,
    ) => Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
    const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
      _environmentId,
      stream,
    ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
    const registryLayer = Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
      run,
      followStream,
    } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
    const runtime = Atom.runtime(registryLayer);
    const atoms = createAssetEnvironmentAtoms(runtime);
    const atomRegistry = AtomRegistry.make();
    const awaitSettled = (
      atom: Atom.Atom<AsyncResult.AsyncResult<AssetCreateUrlResult, unknown>>,
    ) =>
      Effect.callback<AsyncResult.AsyncResult<AssetCreateUrlResult, unknown>>((resume) => {
        const current = atomRegistry.get(atom);
        if (AsyncResult.isSuccess(current) || AsyncResult.isFailure(current)) {
          resume(Effect.succeed(current));
          return;
        }
        const unsubscribe = atomRegistry.subscribe(atom, (next) => {
          if (AsyncResult.isSuccess(next) || AsyncResult.isFailure(next)) {
            unsubscribe();
            resume(Effect.succeed(next));
          }
        });
        return Effect.sync(unsubscribe);
      });
    const replaceSession = () => SubscriptionRef.set(sessionRef, Option.some(makeSession()));
    return { envId, atoms, atomRegistry, awaitSettled, replaceSession };
  });

  it.effect(
    "coalesces concurrent asset URL mints by scope class and preserves per-item errors",
    () =>
      Effect.gen(function* () {
        const batchCalls: Array<ReadonlyArray<AssetResource>> = [];
        const singleCalls: Array<AssetResource> = [];
        const threadId = ThreadId.make("thread-batch");
        const { envId, atoms, atomRegistry, awaitSettled } = yield* makeBatchHarness({
          createUrl: ({ resource }) =>
            Effect.sync(() => {
              singleCalls.push(resource);
              return { relativeUrl: "/api/assets/single/ok.png", expiresAt: 1 };
            }),
          createUrls: ({ resources }) =>
            Effect.sync(() => {
              batchCalls.push(resources);
              return {
                results: resources.map((resource, index) =>
                  resource._tag === "media-file" && resource.path === "/missing.png"
                    ? {
                        _tag: "err" as const,
                        error: new AssetWorkspaceAssetNotFoundError({ resource }),
                      }
                    : {
                        _tag: "ok" as const,
                        value: {
                          relativeUrl: `/api/assets/batch/${index}.png`,
                          expiresAt: 2,
                        },
                      },
                ),
              };
            }),
        });

        const mediaOk: AssetResource = { _tag: "media-file", threadId, path: "/ok.png" };
        const mediaMissing: AssetResource = { _tag: "media-file", threadId, path: "/missing.png" };
        const attachment1: AssetResource = { _tag: "attachment", attachmentId: "att-1" };
        const attachment2: AssetResource = { _tag: "attachment", attachmentId: "att-2" };

        const a1 = atoms.createUrl({ environmentId: envId, input: { resource: mediaOk } });
        const a2 = atoms.createUrl({ environmentId: envId, input: { resource: mediaMissing } });
        const a3 = atoms.createUrl({ environmentId: envId, input: { resource: attachment1 } });
        const a4 = atoms.createUrl({ environmentId: envId, input: { resource: attachment2 } });
        const unmounts = [a1, a2, a3, a4].map((atom) => atomRegistry.mount(atom));

        const [r1, r2, r3, r4] = yield* Effect.all(
          [awaitSettled(a1), awaitSettled(a2), awaitSettled(a3), awaitSettled(a4)],
          { concurrency: "unbounded" },
        );

        expect(singleCalls).toEqual([]);
        expect(batchCalls).toHaveLength(2);
        expect(batchCalls[0]).toEqual([mediaOk, mediaMissing]);
        expect(batchCalls[1]).toEqual([attachment1, attachment2]);
        expect(AsyncResult.isSuccess(r1)).toBe(true);
        expect(AsyncResult.isFailure(r2)).toBe(true);
        expect(AsyncResult.isSuccess(r3)).toBe(true);
        expect(AsyncResult.isSuccess(r4)).toBe(true);

        for (const unmount of unmounts) unmount();
        atomRegistry.dispose();
      }),
  );

  it.effect(
    "skips assets.createUrls without blocking single-item mints when the server lacks assetsBatchCreateUrls",
    () =>
      Effect.gen(function* () {
        let batchAttempts = 0;
        const singleCalls: Array<string> = [];
        const configReady = yield* Deferred.make<{
          readonly environment: {
            readonly capabilities: { readonly assetsBatchCreateUrls?: boolean };
          };
        }>();
        const { envId, atoms, atomRegistry, awaitSettled } = yield* makeBatchHarness({
          initialConfig: Deferred.await(configReady),
          createUrl: ({ resource }) =>
            Effect.sync(() => {
              singleCalls.push(resource._tag === "attachment" ? resource.attachmentId : "other");
              return { relativeUrl: "/api/assets/legacy/ok.png", expiresAt: 1 };
            }),
          createUrls: () => {
            batchAttempts += 1;
            return Effect.die("assets.createUrls should not be called without capability");
          },
        });

        // A single-item mint resolves immediately even while initialConfig is still pending.
        const single = atoms.createUrl({
          environmentId: envId,
          input: { resource: { _tag: "attachment", attachmentId: "single-early" } },
        });
        const uSingle = atomRegistry.mount(single);
        const rSingle = yield* awaitSettled(single);
        expect(AsyncResult.isSuccess(rSingle)).toBe(true);
        expect(singleCalls).toEqual(["single-early"]);

        yield* Deferred.succeed(configReady, { environment: { capabilities: {} } });
        const a1 = atoms.createUrl({
          environmentId: envId,
          input: { resource: { _tag: "attachment", attachmentId: "legacy-1" } },
        });
        const a2 = atoms.createUrl({
          environmentId: envId,
          input: { resource: { _tag: "attachment", attachmentId: "legacy-2" } },
        });
        const u1 = atomRegistry.mount(a1);
        const u2 = atomRegistry.mount(a2);

        const [r1, r2] = yield* Effect.all([awaitSettled(a1), awaitSettled(a2)], {
          concurrency: "unbounded",
        });

        expect(batchAttempts).toBe(0);
        expect(singleCalls.toSorted()).toEqual(["legacy-1", "legacy-2", "single-early"]);
        expect(AsyncResult.isSuccess(r1)).toBe(true);
        expect(AsyncResult.isSuccess(r2)).toBe(true);

        uSingle();
        u1();
        u2();
        atomRegistry.dispose();
      }),
  );

  it.effect(
    "falls back to assets.createUrl once when an older server rejects assets.createUrls with RpcClientDefect",
    () =>
      Effect.gen(function* () {
        let batchAttempts = 0;
        const singleCalls: Array<string> = [];
        const { envId, atoms, atomRegistry, awaitSettled } = yield* makeBatchHarness({
          createUrl: ({ resource }) =>
            Effect.sync(() => {
              singleCalls.push(resource._tag === "attachment" ? resource.attachmentId : "other");
              return { relativeUrl: "/api/assets/fallback/ok.png", expiresAt: 1 };
            }),
          createUrls: () => {
            batchAttempts += 1;
            return Effect.fail(
              new RpcClientError.RpcClientError({
                reason: new RpcClientError.RpcClientDefect({
                  message: "Unknown RPC method assets.createUrls",
                  cause: new Error("Unknown RPC method assets.createUrls"),
                }),
              }),
            );
          },
        });

        const a1 = atoms.createUrl({
          environmentId: envId,
          input: { resource: { _tag: "attachment", attachmentId: "att-1" } },
        });
        const a2 = atoms.createUrl({
          environmentId: envId,
          input: { resource: { _tag: "attachment", attachmentId: "att-2" } },
        });
        const u1 = atomRegistry.mount(a1);
        const u2 = atomRegistry.mount(a2);

        const [r1, r2] = yield* Effect.all([awaitSettled(a1), awaitSettled(a2)], {
          concurrency: "unbounded",
        });

        expect(batchAttempts).toBe(1);
        expect(singleCalls.toSorted()).toEqual(["att-1", "att-2"]);
        expect(AsyncResult.isSuccess(r1)).toBe(true);
        expect(AsyncResult.isSuccess(r2)).toBe(true);

        // Subsequent batches on the same session skip assets.createUrls completely.
        const a3 = atoms.createUrl({
          environmentId: envId,
          input: { resource: { _tag: "attachment", attachmentId: "att-3" } },
        });
        const a4 = atoms.createUrl({
          environmentId: envId,
          input: { resource: { _tag: "attachment", attachmentId: "att-4" } },
        });
        const u3 = atomRegistry.mount(a3);
        const u4 = atomRegistry.mount(a4);
        yield* Effect.all([awaitSettled(a3), awaitSettled(a4)], { concurrency: "unbounded" });
        expect(batchAttempts).toBe(1);
        expect(singleCalls.toSorted()).toEqual(["att-1", "att-2", "att-3", "att-4"]);

        u1();
        u2();
        u3();
        u4();
        atomRegistry.dispose();
      }),
  );

  it.effect(
    "interrupts an in-flight batch and releases its semaphore permit when the session is replaced",
    () =>
      Effect.gen(function* () {
        const batchStarted = yield* Deferred.make<void>();
        const batchInterrupted = yield* Deferred.make<void>();
        let callIndex = 0;
        const { envId, atoms, atomRegistry, awaitSettled, replaceSession } =
          yield* makeBatchHarness({
            createUrl: () =>
              Effect.succeed({ relativeUrl: "/api/assets/single/ok.png", expiresAt: 1 }),
            createUrls: ({ resources }) => {
              callIndex += 1;
              if (callIndex === 1) {
                return Deferred.succeed(batchStarted, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.onInterrupt(() =>
                    Deferred.succeed(batchInterrupted, undefined).pipe(Effect.asVoid),
                  ),
                );
              }
              return Effect.succeed({
                results: resources.map((_, index) => ({
                  _tag: "ok" as const,
                  value: { relativeUrl: `/api/assets/second/${index}.png`, expiresAt: 2 },
                })),
              });
            },
          });

        const a1 = atoms.createUrl({
          environmentId: envId,
          input: { resource: { _tag: "attachment", attachmentId: "stall-1" } },
        });
        const a2 = atoms.createUrl({
          environmentId: envId,
          input: { resource: { _tag: "attachment", attachmentId: "stall-2" } },
        });
        const u1 = atomRegistry.mount(a1);
        const u2 = atomRegistry.mount(a2);
        yield* Deferred.await(batchStarted);

        // Replacing the session interrupts every waiting caller and must interrupt the detached flusher immediately.
        yield* replaceSession();
        yield* Deferred.await(batchInterrupted);

        // The interrupted queries re-run on the new session and succeed cleanly with the freed permit.
        const [r1, r2] = yield* Effect.all([awaitSettled(a1), awaitSettled(a2)], {
          concurrency: "unbounded",
        });
        expect(AsyncResult.isSuccess(r1)).toBe(true);
        expect(AsyncResult.isSuccess(r2)).toBe(true);

        u1();
        u2();
        atomRegistry.dispose();
      }),
  );
});
