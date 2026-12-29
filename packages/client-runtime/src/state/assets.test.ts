import { describe, expect, it } from "@effect/vitest";
import {
  AssetAttachmentNotFoundError,
  type AssetCreateUrlResult,
  type AssetResource,
  AssetSigningKeyLoadError,
  AssetWorkspaceAssetNotFoundError,
} from "@t3tools/contracts/assets";
import { AuthOrchestrationReadScope, EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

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
import * as Story from "../../testkit/story/Story.ts";
import { type HostRef, makeAtomRuntime } from "../../testkit/story/Runner.ts";
import { assetImageCacheKey } from "./assetImageCacheKey.ts";
import {
  AssetUrlMinter,
  assetUrlStateFromResult,
  createAssetEnvironmentAtoms,
  createStoredImageRefusals,
  makeRevisionedAssetUrlFamily,
  createProjectFaviconUrlAtomFamily,
  isAssetUrlRefusalError,
  isAssetUrlRefused,
  retainShownAssetUrl,
  storedImageUse,
} from "./assets.ts";

describe("project favicon URLs", () => {
  it.effect("mints one URL per environment, folder and icon path, shared by its readers", () => {
    const remote = Story.Host.define("remote", {
      label: "Remote",
      httpBaseUrl: "https://remote.example.test",
    });
    const other = Story.Host.define("other", {
      label: "Other",
      httpBaseUrl: "https://other.example.test",
    });
    const mints: Array<string> = [];
    const serveAssets = (box: HostRef) =>
      Story.do(`serve assetsCreateUrl on ${box.environmentId}`, (state) =>
        Effect.sync(() => {
          state.host(box).setRpcHandler(WS_METHODS.assetsCreateUrl, ({ socket, request }) =>
            Effect.sync(() => {
              const payload = request.payload as { readonly resource: AssetResource };
              const name =
                payload.resource._tag === "project-favicon"
                  ? `${box.environmentId}-${payload.resource.cwd.replaceAll("/", "")}/${payload.resource.path ?? "icon"}`
                  : "other/icon";
              mints.push(name);
              socket.sendExitSuccess(request.id, {
                relativeUrl: `/api/assets/${name}`,
                expiresAt: 4e12,
              });
            }),
          );
        }),
      );

    return Story.make({ name: "project-favicon-urls", hosts: [remote, other] })(
      serveAssets(remote),
      serveAssets(other),
      Story.Client.registerBearer(remote),
      Story.Client.registerBearer(other),
      Story.Client.awaitConnected(remote),
      Story.Client.awaitConnected(other),
      Story.do("deduplicate favicon mints per environment, folder, and path", (state) =>
        Effect.gen(function* () {
          const atomRuntime = yield* makeAtomRuntime(state);
          const favicon = createProjectFaviconUrlAtomFamily({ runtime: atomRuntime });
          const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (value) =>
            Effect.sync(() => value.dispose()),
          );
          const target = { environmentId: remote.environmentId, cwd: "/workspace" };
          const read = (value: Parameters<typeof favicon>[0]) =>
            Stream.runHead(
              AtomRegistry.toStream(registry, favicon(value)).pipe(
                Stream.filter((url) => url !== null),
              ),
            );

          expect(
            yield* Effect.all([
              read(target),
              read({ ...target, faviconPath: null }),
              read({ ...target, environmentId: other.environmentId }),
              read({ ...target, cwd: "/other" }),
              read({ ...target, faviconPath: "brand.svg" }),
            ]),
          ).toEqual([
            Option.some("https://remote.example.test/api/assets/remote-workspace/icon"),
            Option.some("https://remote.example.test/api/assets/remote-workspace/icon"),
            Option.some("https://other.example.test/api/assets/other-workspace/icon"),
            Option.some("https://remote.example.test/api/assets/remote-other/icon"),
            Option.some("https://remote.example.test/api/assets/remote-workspace/brand.svg"),
          ]);
          expect(mints.toSorted()).toEqual([
            "other-workspace/icon",
            "remote-other/icon",
            "remote-workspace/brand.svg",
            "remote-workspace/icon",
          ]);
        }),
      ),
    );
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
    Atom.runtime(
      AssetUrlMinter.layer.pipe(
        Layer.provideMerge(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
        ),
      ),
    ),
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
      const total = AssetUrlMinter.ASSET_URL_MAX_IN_FLIGHT * 3;
      harness.mountImages(remote, total);

      for (let call = 0; call < AssetUrlMinter.ASSET_URL_MAX_IN_FLIGHT; call += 1) {
        yield* Queue.take(harness.started);
      }
      expect(harness.inFlight(remote)).toBe(AssetUrlMinter.ASSET_URL_MAX_IN_FLIGHT);

      // Each answer admits the next waiting request.
      for (let call = 0; call < total; call += 1) {
        yield* harness.release(remote);
        if (call < total - AssetUrlMinter.ASSET_URL_MAX_IN_FLIGHT)
          yield* Queue.take(harness.started);
      }
      expect(harness.maxInFlight(remote)).toBe(AssetUrlMinter.ASSET_URL_MAX_IN_FLIGHT);
    }),
  );

  it.effect("frees the limit when the session behind the requests is replaced", () =>
    Effect.gen(function* () {
      const harness = yield* makeAssetUrlHarness([remote]);
      harness.mountImages(remote, AssetUrlMinter.ASSET_URL_MAX_IN_FLIGHT * 2);
      for (let call = 0; call < AssetUrlMinter.ASSET_URL_MAX_IN_FLIGHT; call += 1) {
        yield* Queue.take(harness.started);
      }

      yield* harness.replaceSession(remote);
      for (let call = 0; call < AssetUrlMinter.ASSET_URL_MAX_IN_FLIGHT; call += 1) {
        yield* Queue.take(harness.started);
      }
      expect(harness.maxInFlight(remote)).toBe(AssetUrlMinter.ASSET_URL_MAX_IN_FLIGHT);
    }),
  );
});

describe("desktop-local media fallback", () => {
  const remote = EnvironmentId.make("media-remote");
  const local = EnvironmentId.make("media-local");
  const threadId = ThreadId.make("remote-thread");

  // The remote is missing every file; the desktop has one at every absolute path.
  const makeFallback = Effect.fn("TestAssetUrl.makeFallback")(function* () {
    const calls: Array<EnvironmentId> = [];
    const supervisor = (environmentId: EnvironmentId) =>
      Effect.gen(function* () {
        const session = {
          client: {
            [WS_METHODS.assetsCreateUrl]: ({ resource }: { resource: AssetResource }) =>
              Effect.suspend(() => {
                calls.push(environmentId);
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
    const atoms = createAssetEnvironmentAtoms(
      Atom.runtime(
        AssetUrlMinter.layer.pipe(
          Layer.provideMerge(
            Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
          ),
        ),
      ),
      Atom.make({ environmentId: local, httpBaseUrl: "https://media-local.test" }),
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
    return { load };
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
  it("keeps the shown URL on disconnected, operational, or waiting failures", () => {
    expect(retainShownAssetUrl(null, "image", state, false)).toEqual(shown);
    expect(retainShownAssetUrl(shown, "image", { ...state }, false)).toBe(shown);
    for (const lost of [{ _tag: "Loading" }, { _tag: "Failure" }] as const) {
      expect(retainShownAssetUrl(shown, "image", lost, isAssetUrlRefused(lost, false))).toBe(shown);
    }
    // Connected again, with a previously refused query re-running.
    const refusedWaiting = { _tag: "Failure", reason: "refused" } as const;
    expect(
      retainShownAssetUrl(shown, "image", refusedWaiting, isAssetUrlRefused(refusedWaiting, true)),
    ).toBe(shown);
  });

  it("drops the shown URL when the host explicitly refuses it or the image changes", () => {
    const refused = { _tag: "Failure", reason: "refused" } as const;
    expect(
      retainShownAssetUrl(shown, "image", refused, isAssetUrlRefused(refused, false)),
    ).toBeNull();
    const denied = { _tag: "Failure", reason: "missing-file-access" } as const;
    expect(
      retainShownAssetUrl(shown, "image", denied, isAssetUrlRefused(denied, false)),
    ).toBeNull();
    expect(retainShownAssetUrl(shown, "other", { _tag: "Loading" }, false)).toBeNull();
  });
});

describe("storedImageUse", () => {
  const attachment: AssetResource = { _tag: "attachment", attachmentId: "att-1" };

  it("distinguishes explicit access refusals from operational or transport failures", () => {
    const notFound = new AssetAttachmentNotFoundError({ resource: attachment });
    const unauthorized = new EnvironmentAuthorizationError({
      message: "Denied",
      requiredScope: AuthOrchestrationReadScope,
    });
    const signingKey = new AssetSigningKeyLoadError({
      resource: attachment,
      cause: new Error("EIO"),
    });

    expect(isAssetUrlRefusalError(notFound)).toBe(true);
    expect(isAssetUrlRefusalError(unauthorized)).toBe(true);
    expect(isAssetUrlRefusalError(signingKey)).toBe(false);
    expect(isAssetUrlRefusalError(new Error("transport closed"))).toBe(false);

    expect(
      assetUrlStateFromResult(AsyncResult.failure(Cause.fail(notFound)), "https://host.test"),
    ).toEqual({ _tag: "Failure", reason: "refused" });
    expect(
      assetUrlStateFromResult(AsyncResult.failure(Cause.fail(unauthorized)), "https://host.test"),
    ).toEqual({ _tag: "Failure", reason: "refused" });
    expect(
      assetUrlStateFromResult(AsyncResult.failure(Cause.fail(signingKey)), "https://host.test"),
    ).toEqual({ _tag: "Failure" });
    expect(
      assetUrlStateFromResult(AsyncResult.failure(Cause.die("boom")), "https://host.test"),
    ).toEqual({ _tag: "Failure" });
  });

  it("reads the disk only while the host is away, and blocks explicitly refused copies", () => {
    const loading = { _tag: "Loading" } as const;
    const failure = { _tag: "Failure" } as const;
    const refused = { _tag: "Failure", reason: "refused" } as const;
    const denied = { _tag: "Failure", reason: "missing-file-access" } as const;
    for (const phase of ["offline", "reconnecting", "error"] as const) {
      expect(storedImageUse(failure, phase)).toBe("look-up");
      expect(storedImageUse(refused, phase)).toBe("none");
      expect(storedImageUse(denied, phase)).toBe("none");
      expect(storedImageUse(failure, phase, true)).toBe("none");
    }
    expect(storedImageUse(loading, "connecting")).toBe("keep");
    expect(storedImageUse(loading, "connected")).toBe("keep");
    expect(storedImageUse(failure, "connected")).toBe("none");
    expect(storedImageUse(loading, "offline", true)).toBe("none");
  });

  it("orders refusals and authorizations by request generation and ignores stale display states", () => {
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");
    const evictedKeys: Array<string> = [];
    const refusals = createStoredImageRefusals({
      onRefuse: (_environmentId, key) => {
        evictedKeys.push(key);
      },
    });
    const failure = { _tag: "Failure" } as const;

    // Legitimate offline cache hit before any refusal.
    expect(refusals.isRefused("att-1")).toBe(false);
    expect(storedImageUse(failure, "offline", refusals.isRefused("att-1"))).toBe("look-up");

    // Operational failure settles as "ignore" and neither records a refusal nor evicts.
    const operational = refusals.begin(envA, "att-1");
    operational("ignore");
    expect(evictedKeys).toEqual([]);
    expect(refusals.isRefused("att-1")).toBe(false);
    expect(storedImageUse(failure, "offline", refusals.isRefused("att-1"))).toBe("look-up");

    // Earlier in-flight request begins before a newer explicit refusal.
    const earlierRequest = refusals.begin(envA, "att-1");
    const newerRefusal = refusals.begin(envA, "att-1");
    newerRefusal("refused");
    refusals.begin(envA, "att-1")("refused");
    expect(evictedKeys).toEqual(["att-1"]);
    expect(refusals.isRefused("att-1")).toBe(true);

    // Late success from the older request must NOT clear the newer refusal.
    earlierRequest("authorized");
    expect(refusals.isRefused("att-1")).toBe(true);

    // Switching to offline or reconnecting must NOT resurrect the refused cached image.
    for (const phase of ["offline", "reconnecting", "error", "available", "connecting"] as const) {
      expect(storedImageUse(failure, phase, refusals.isRefused("att-1"))).toBe("none");
    }

    // Other environments remain independent; clearing envA ignores stale in-flight outcomes too,
    // while new requests started after clearEnvironment work normally.
    const inFlightBeforeClear = refusals.begin(envA, "att-1");
    refusals.begin(envB, "att-2")("refused");
    refusals.clearEnvironment(envA);
    expect(refusals.isRefused("att-1")).toBe(false);
    expect(refusals.isRefused("att-2")).toBe(true);
    inFlightBeforeClear("refused");
    expect(refusals.isRefused("att-1")).toBe(false);
    expect(evictedKeys).toEqual(["att-1", "att-2"]);

    refusals.begin(envA, "att-1")("refused");
    expect(refusals.isRefused("att-1")).toBe(true);
    expect(evictedKeys).toEqual(["att-1", "att-2", "att-1"]);
    refusals.clearEnvironment(envA);
    expect(refusals.isRefused("att-1")).toBe(false);

    // Fresh authorized response started after the refusal clears it so offline lookup works again.
    const freshSuccess = refusals.begin(envB, "att-2");
    freshSuccess("authorized");
    expect(refusals.isRefused("att-2")).toBe(false);
    expect(storedImageUse(failure, "offline", refusals.isRefused("att-2"))).toBe("look-up");

    // An older in-flight refusal settling after a newer fresh success must not reinstate a refusal.
    const staleRefusal = refusals.begin(envB, "att-2");
    const newerSuccess = refusals.begin(envB, "att-2");
    newerSuccess("authorized");
    staleRefusal("refused");
    expect(refusals.isRefused("att-2")).toBe(false);
    expect(evictedKeys).toEqual(["att-1", "att-2", "att-1"]);
  });

  it("notifies key subscribers on refusal, re-authorization, and environment clear transitions", () => {
    const envA = EnvironmentId.make("env-sub-a");
    const envB = EnvironmentId.make("env-sub-b");
    const refusals = createStoredImageRefusals();
    const eventsA: Array<boolean> = [];
    const eventsB: Array<boolean> = [];
    const unsubA = refusals.subscribe("att-1", () => eventsA.push(refusals.isRefused("att-1")));
    const unsubB = refusals.subscribe("att-2", () => eventsB.push(refusals.isRefused("att-2")));

    // Operational ignore and initial authorization do not change refused state -> no notification.
    refusals.begin(envA, "att-1")("ignore");
    refusals.begin(envA, "att-1")("authorized");
    expect(eventsA).toEqual([]);

    // Refusal notifies once; duplicate refusal does not re-notify.
    refusals.begin(envA, "att-1")("refused");
    refusals.begin(envA, "att-1")("refused");
    expect(eventsA).toEqual([true]);
    expect(eventsB).toEqual([]);

    // Re-authorization notifies once; duplicate authorization does not re-notify.
    refusals.begin(envA, "att-1")("authorized");
    refusals.begin(envA, "att-1")("authorized");
    expect(eventsA).toEqual([true, false]);

    // Clearing an environment notifies only keys whose refused state flipped to false.
    refusals.begin(envA, "att-1")("refused");
    refusals.begin(envB, "att-2")("refused");
    refusals.clearEnvironment(envA);
    expect(eventsA).toEqual([true, false, true, false]);
    expect(eventsB).toEqual([true]);

    // Unsubscribed listeners stop receiving notifications.
    unsubA();
    refusals.begin(envA, "att-1")("refused");
    expect(eventsA).toEqual([true, false, true, false]);
    unsubB();
  });

  it.effect(
    "preserves offline cache on operational mint errors and keeps refusals across resource representations",
    () =>
      Effect.gen(function* () {
        const env = EnvironmentId.make("env-auth");
        const repPlain: AssetResource = { _tag: "attachment", attachmentId: "att-1" };
        const repDetailed: AssetResource = {
          _tag: "attachment",
          attachmentId: "att-1",
          fileName: "photo.jpg",
          mimeType: "image/jpeg",
        };
        const cacheKey = assetImageCacheKey(env, repPlain)!;
        expect(assetImageCacheKey(env, repDetailed)).toBe(cacheKey);

        let mode: "ok" | "signing-error" | "not-found" = "ok";
        const session = {
          client: {
            [WS_METHODS.assetsCreateUrl]: ({ resource }: { resource: AssetResource }) =>
              Effect.suspend(
                (): Effect.Effect<
                  AssetCreateUrlResult,
                  AssetSigningKeyLoadError | AssetAttachmentNotFoundError
                > => {
                  if (mode === "signing-error") {
                    return Effect.fail(
                      new AssetSigningKeyLoadError({ resource, cause: new Error("EIO") }),
                    );
                  }
                  if (mode === "not-found") {
                    return Effect.fail(new AssetAttachmentNotFoundError({ resource }));
                  }
                  return Effect.succeed({
                    relativeUrl: "/api/assets/t/photo.jpg",
                    expiresAt: 4_000_000_000_000,
                  });
                },
              ),
          },
        } as unknown as RpcSession.RpcSession;
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: new PrimaryConnectionTarget({
            environmentId: env,
            label: env,
            httpBaseUrl: "https://env-auth.test",
            wsBaseUrl: "wss://env-auth.test",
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
        type Registry = EnvironmentRegistry.EnvironmentRegistry["Service"];
        const run: Registry["run"] = (_id, effect) =>
          Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
        const followStream: Registry["followStream"] = (_id, stream) =>
          Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
        const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
          run,
          followStream,
        } as unknown as Registry);

        const registry = AtomRegistry.make();
        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
        let evicted = 0;
        const refusals = createStoredImageRefusals({
          onRefuse: () => {
            evicted += 1;
          },
        });
        const atoms = createAssetEnvironmentAtoms(
          Atom.runtime(
            AssetUrlMinter.layer.pipe(
              Layer.provideMerge(
                Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
              ),
            ),
          ),
          undefined,
          { observeAuthorization: refusals.observe },
        );

        const plainAtom = atoms.createUrl({ environmentId: env, input: { resource: repPlain } });
        const detailedAtom = atoms.createUrl({
          environmentId: env,
          input: { resource: repDetailed },
        });
        const releasePlain = registry.mount(plainAtom);
        yield* Effect.addFinalizer(() => Effect.sync(releasePlain));

        // 1. Plain representation succeeds and stays cached in its query atom.
        const first = yield* AtomRegistry.getResult(registry, plainAtom);
        expect(first.relativeUrl).toBe("/api/assets/t/photo.jpg");
        expect(refusals.isRefused(cacheKey)).toBe(false);

        // 2. Operational signing-key error on detailed representation must NOT record refusal or evict.
        mode = "signing-error";
        const signingFailure = yield* AtomRegistry.getResult(registry, detailedAtom).pipe(
          Effect.result,
        );
        expect(signingFailure._tag).toBe("Failure");
        expect(evicted).toBe(0);
        expect(refusals.isRefused(cacheKey)).toBe(false);
        expect(
          storedImageUse(
            assetUrlStateFromResult(registry.get(detailedAtom), "https://env-auth.test"),
            "offline",
            refusals.isRefused(cacheKey),
          ),
        ).toBe("look-up");

        // 3. Explicit refusal on detailed representation records refusal and evicts once.
        mode = "not-found";
        registry.refresh(detailedAtom);
        const refusedFailure = yield* AtomRegistry.getResult(registry, detailedAtom).pipe(
          Effect.result,
        );
        expect(refusedFailure._tag).toBe("Failure");
        expect(evicted).toBe(1);
        expect(refusals.isRefused(cacheKey)).toBe(true);

        // 4. Re-reading the cached Success on the plain representation must NOT clear the refusal.
        const cachedPlain = assetUrlStateFromResult(
          registry.get(plainAtom),
          "https://env-auth.test",
        );
        expect(cachedPlain._tag).toBe("Success");
        expect(refusals.isRefused(cacheKey)).toBe(true);
        expect(storedImageUse({ _tag: "Failure" }, "offline", refusals.isRefused(cacheKey))).toBe(
          "none",
        );

        // 5. A fresh successful server mint clears the refusal.
        mode = "ok";
        registry.refresh(detailedAtom);
        yield* AtomRegistry.getResult(registry, detailedAtom);
        expect(refusals.isRefused(cacheKey)).toBe(false);
      }),
  );
});
