import { describe, expect, it } from "@effect/vitest";
import {
  type AssetCreateUrlResult,
  type AssetResource,
  AssetWorkspaceAssetNotFoundError,
} from "@t3tools/contracts/assets";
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
import {
  AssetUrlMinter,
  createAssetEnvironmentAtoms,
  createHtmlRenderDocumentAtomFamily,
  type HtmlRenderDocumentState,
  makeRevisionedAssetUrlFamily,
  createProjectFaviconUrlAtomFamily,
  isAssetUrlRefused,
  retainShownAssetUrl,
} from "./assets.ts";
import { createHtmlRenderCache, type HtmlRenderCacheStorage } from "../htmlRenderCache.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";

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

describe("createHtmlRenderDocumentAtomFamily", () => {
  const htmlEnv = EnvironmentId.make("html-env");
  const validHtml =
    '<!doctype html><html><head><style id="t3-theme"></style></head><body>ok</body></html>';

  it.effect("serves cached HTML offline without calling createUrl", () =>
    Effect.gen(function* () {
      let createUrlReads = 0;
      const stored = new Map<string, string>([[`${htmlEnv}:att-cached`, validHtml]]);
      const storage: HtmlRenderCacheStorage = {
        get: async ({ environmentId, attachmentId }) =>
          stored.get(`${environmentId}:${attachmentId}`) ?? null,
        put: async ({ environmentId, attachmentId }, html) => {
          stored.set(`${environmentId}:${attachmentId}`, html);
        },
        clearEnvironment: async () => {},
      };
      const cache = createHtmlRenderCache({
        storage,
        load: async () => ({ html: validHtml, bytes: validHtml.length }),
      });
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      const createUrl = () =>
        Atom.make(() => {
          createUrlReads += 1;
          return AsyncResult.failure<AssetCreateUrlResult, string>(Cause.fail("offline"));
        });
      const docs = createHtmlRenderDocumentAtomFamily({
        cache,
        createUrl,
        preparedConnection: () => Atom.make(Option.none()),
        connectionPhase: () => Atom.make<EnvironmentConnectionPhase>("offline"),
      });
      const atom = docs({ environmentId: htmlEnv, attachmentId: "att-cached", title: "Dashboard" });
      const updates = yield* Queue.unbounded<HtmlRenderDocumentState>();
      const release = registry.mount(atom);
      const stop = registry.subscribe(atom, (value) => Queue.offerUnsafe(updates, value), {
        immediate: true,
      });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          stop();
          release();
        }),
      );
      const resolved = yield* Queue.take(updates).pipe(
        Effect.repeat({ until: (value) => value._tag === "Cached" }),
      );
      expect(resolved).toEqual({ _tag: "Cached", html: validHtml });
      expect(createUrlReads).toBe(0);
    }),
  );

  it.effect(
    "fetches and pins Cached state on miss, and falls back to Remote when uncacheable",
    () =>
      Effect.gen(function* () {
        const storageMap = new Map<string, string>();
        const storage: HtmlRenderCacheStorage = {
          get: async ({ environmentId, attachmentId }) =>
            storageMap.get(`${environmentId}:${attachmentId}`) ?? null,
          put: async ({ environmentId, attachmentId }, html) => {
            storageMap.set(`${environmentId}:${attachmentId}`, html);
          },
          clearEnvironment: async () => {},
        };
        let loadResult: { readonly html: string; readonly bytes: number } | null = {
          html: validHtml,
          bytes: validHtml.length,
        };
        const cache = createHtmlRenderCache({
          storage,
          load: async () => loadResult,
        });
        const phaseAtom = Atom.make<EnvironmentConnectionPhase>("connected").pipe(Atom.keepAlive);
        const preparedAtom = Atom.make(Option.some({ httpBaseUrl: "https://sandbox.test" })).pipe(
          Atom.keepAlive,
        );
        const urlAtom = Atom.make<AsyncResult.AsyncResult<AssetCreateUrlResult, string>>(
          AsyncResult.success({
            relativeUrl: "/api/assets/tok/Chart.html",
            expiresAt: 123_456,
          }),
        ).pipe(Atom.keepAlive);
        const docs = createHtmlRenderDocumentAtomFamily({
          cache,
          createUrl: () => urlAtom,
          preparedConnection: () => preparedAtom,
          connectionPhase: () => phaseAtom,
        });
        const registry = AtomRegistry.make();
        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));

        const cachedAtom = docs({
          environmentId: htmlEnv,
          attachmentId: "att-miss",
          title: "Chart",
        });
        const cachedUpdates = yield* Queue.unbounded<HtmlRenderDocumentState>();
        const release = registry.mount(cachedAtom);
        const stopSub = registry.subscribe(
          cachedAtom,
          (value) => Queue.offerUnsafe(cachedUpdates, value),
          {
            immediate: true,
          },
        );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            stopSub();
            release();
          }),
        );
        const state = yield* Queue.take(cachedUpdates).pipe(
          Effect.repeat({ until: (value) => value._tag === "Cached" }),
        );
        expect(state).toEqual({ _tag: "Cached", html: validHtml });

        // Disconnecting or failing createUrl afterwards keeps the mounted Cached state.
        registry.set(phaseAtom, "offline");
        registry.set(preparedAtom, Option.none());
        registry.set(urlAtom, AsyncResult.failure(Cause.fail("offline")));
        expect(registry.get(cachedAtom)).toEqual({ _tag: "Cached", html: validHtml });

        // Uncacheable miss falls back to Remote, and offline uncached miss returns Failure.
        registry.set(phaseAtom, "connected");
        registry.set(preparedAtom, Option.some({ httpBaseUrl: "https://sandbox.test" }));
        registry.set(
          urlAtom,
          AsyncResult.success<AssetCreateUrlResult, string>({
            relativeUrl: "/api/assets/tok/Big.html",
            expiresAt: 999_000,
          }),
        );
        loadResult = null;
        const bigAtom = docs({ environmentId: htmlEnv, attachmentId: "att-big", title: "Big" });
        const bigUpdates = yield* Queue.unbounded<HtmlRenderDocumentState>();
        const releaseBig = registry.mount(bigAtom);
        const stopBig = registry.subscribe(
          bigAtom,
          (value) => Queue.offerUnsafe(bigUpdates, value),
          {
            immediate: true,
          },
        );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            stopBig();
            releaseBig();
          }),
        );
        const bigState = yield* Queue.take(bigUpdates).pipe(
          Effect.repeat({ until: (value) => value._tag === "Remote" }),
        );
        expect(bigState).toEqual({
          _tag: "Remote",
          url: "https://sandbox.test/api/assets/tok/Big.html",
          expiresAt: 999_000,
        });

        registry.set(phaseAtom, "offline");
        const offlineAtom = docs({
          environmentId: htmlEnv,
          attachmentId: "att-offline",
          title: "Offline",
        });
        const offlineUpdates = yield* Queue.unbounded<HtmlRenderDocumentState>();
        const releaseOffline = registry.mount(offlineAtom);
        const stopOffline = registry.subscribe(
          offlineAtom,
          (value) => Queue.offerUnsafe(offlineUpdates, value),
          { immediate: true },
        );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            stopOffline();
            releaseOffline();
          }),
        );
        const offlineState = yield* Queue.take(offlineUpdates).pipe(
          Effect.repeat({ until: (value) => value._tag === "Failure" }),
        );
        expect(offlineState).toEqual({ _tag: "Failure" });
      }),
  );
});
