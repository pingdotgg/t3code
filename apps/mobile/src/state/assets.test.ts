import {
  AuthFilesystemReadScope,
  EnvironmentId,
  ThreadId,
  type AuthSessionState,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  session: null as Pick<AuthSessionState, "authenticated" | "scopes"> | null,
  phase: "connected" as "connected" | "offline",
  assetAtom: {},
  mint: vi.fn(),
  assetQuery: vi.fn(),
  preparedConnectionAtom: null as unknown,
}));

vi.mock("react", () => ({ useCallback: <A>(callback: A) => callback }));
vi.mock("@effect/atom-react", () => ({
  useAtomMount: () => undefined,
  useAtomSubscribe: () => undefined,
  useAtomValue: (atom: unknown) =>
    atom === state.assetAtom
      ? AsyncResult.success({ relativeUrl: "/api/assets/image.png", expiresAt: 1 })
      : AsyncResult.initial(false),
}));
vi.mock("./session", () => ({
  environmentSession: {
    sessionStateAtom: () => ({}),
    preparedConnectionValueAtom: () => state.preparedConnectionAtom,
  },
  usePreparedConnection: () => ({ _tag: "Some", value: { httpBaseUrl: "https://host.test" } }),
}));
vi.mock("./presentation", () => ({
  useEnvironmentPresentation: () => ({
    isReady: true,
    presentation: { connection: { phase: state.phase, error: null } },
  }),
}));
vi.mock("./query", () => ({
  useEnvironmentQuery: () => ({ data: state.session, error: null }),
}));
vi.mock("./projectClones", () => ({ environmentProjectCloneListAtom: () => null }));
vi.mock("../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("../connection/catalog", () => ({
  environmentCatalog: { sessionGenerationAtom: () => null },
}));
vi.mock("@t3tools/client-runtime/state/assets", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/client-runtime/state/assets")>()),
  createAssetEnvironmentAtoms: () => ({ createUrl: state.assetQuery }),
}));
vi.mock("./use-atom-query-runner", () => ({ useAtomQueryRunner: () => state.mint }));
vi.mock("gt-react-native", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react-native")>();
  return { ...gt, useMessages: () => gt.mSource };
});

import {
  getPlayableAssetUrl,
  prefetchAssetUrl,
  useAssetUrlState,
  useRefreshAssetUrl,
} from "./assets";
import { appAtomRegistry } from "./atom-registry";

const environmentId = EnvironmentId.make("asset-environment");
const threadId = ThreadId.make("asset-thread");
const resource = { _tag: "media-file", threadId, path: "/repo/image.png" } as const;

beforeEach(() => {
  state.session = null;
  state.phase = "connected";
  state.assetQuery.mockReset().mockReturnValue(state.assetAtom);
  state.mint
    .mockReset()
    .mockResolvedValue(AsyncResult.success({ relativeUrl: "/api/assets/image.png", expiresAt: 1 }));
});

it.each(["workspace-file"] as const)("keeps %s loading until its file grant resolves", (_tag) => {
  expect(useAssetUrlState(environmentId, { ...resource, _tag })).toEqual({ _tag: "Loading" });
  expect(state.assetQuery).not.toHaveBeenCalled();

  state.session = { authenticated: true, scopes: [AuthFilesystemReadScope] };
  expect(useAssetUrlState(environmentId, { ...resource, _tag })).toEqual({
    _tag: "Success",
    expiresAt: 1,
    url: "https://host.test/api/assets/image.png",
  });
});

it("hides host assets with a denied grant while preserving attachments", () => {
  state.session = { authenticated: true, scopes: [] };
  expect(useAssetUrlState(environmentId, resource)).toEqual({
    _tag: "Failure",
    reason: "missing-file-access",
  });
  expect(state.assetQuery).not.toHaveBeenCalled();
  expect(useAssetUrlState(environmentId, { _tag: "attachment", attachmentId: "upload" })).toEqual({
    _tag: "Success",
    expiresAt: 1,
    url: "https://host.test/api/assets/image.png",
  });
});

it("resolves an inline refresh against the route current when signing finishes", async () => {
  const connection = Atom.make({ _tag: "Some", value: { httpBaseUrl: "https://host.test" } });
  state.preparedConnectionAtom = connection;
  const unmount = appAtomRegistry.mount(connection);
  try {
    const refresh = useRefreshAssetUrl(environmentId, resource);
    const pending = refresh();
    appAtomRegistry.set(connection, { _tag: "Some", value: { httpBaseUrl: "https://next.test" } });
    expect(await pending).toBe("https://next.test/api/assets/image.png");
  } finally {
    unmount();
  }
});

it("shares a video mint, reuses it on the current route, and renews once if it expires in flight", async () => {
  using now = vi.spyOn(Date, "now").mockReturnValue(0);
  const connection = Atom.make({ _tag: "Some", value: { httpBaseUrl: "https://first.test" } });
  state.preparedConnectionAtom = connection;
  const first = Promise.withResolvers<void>();
  const renewal = Promise.withResolvers<void>();
  let mints = 0;
  const atom = Atom.make(
    Effect.promise(async () => {
      const id = ++mints;
      if (id === 1) await first.promise;
      if (id === 4) await renewal.promise;
      return { relativeUrl: `/signed/${id}`, expiresAt: id * 600_000 };
    }),
  );
  state.assetQuery.mockReturnValue(atom);
  const unmount = appAtomRegistry.mount(connection);
  try {
    const { signal } = new AbortController();
    const prefetch = prefetchAssetUrl(environmentId, resource, signal);
    expect(mints).toBe(1);
    const opening = getPlayableAssetUrl(environmentId, resource);
    first.resolve();
    await prefetch;
    expect(await opening).toEqual({ url: "https://first.test/signed/1", fromCache: false });
    appAtomRegistry.set(connection, { _tag: "Some", value: { httpBaseUrl: "https://next.test" } });
    now.mockReturnValue(299_999);
    await prefetchAssetUrl(environmentId, resource, signal);
    expect(await getPlayableAssetUrl(environmentId, resource)).toEqual({
      url: "https://next.test/signed/1",
      fromCache: true,
    });
    expect(mints).toBe(1);
    now.mockReturnValue(300_000);
    expect(await getPlayableAssetUrl(environmentId, resource)).toEqual({
      url: "https://next.test/signed/2",
      fromCache: false,
    });
    expect(await getPlayableAssetUrl(environmentId, resource, { force: true })).toEqual({
      url: "https://next.test/signed/3",
      fromCache: false,
    });
    now.mockReturnValue(1_800_000);
    const prefetched = prefetchAssetUrl(environmentId, resource, signal);
    expect(mints).toBe(4);
    const reopened = getPlayableAssetUrl(environmentId, resource);
    now.mockReturnValue(2_400_000);
    renewal.resolve();
    await prefetched;
    expect(await reopened).toEqual({ url: "https://next.test/signed/5", fromCache: false });
    expect(mints).toBe(5);
  } finally {
    unmount();
  }
});

it.each([
  { renewal: "fresh", expiresAt: 1_800_000 },
  { renewal: "short-lived", expiresAt: 1_200_001 },
  { renewal: "expired", expiresAt: 1_200_000 },
])(
  "bounds forced playback refresh after joining an expiring mint ($renewal replacement)",
  async ({ expiresAt }) => {
    using now = vi.spyOn(Date, "now").mockReturnValue(0);
    state.preparedConnectionAtom = Atom.make({
      _tag: "Some",
      value: { httpBaseUrl: "https://host.test" },
    });
    const pending = Promise.withResolvers<void>();
    let mints = 0;
    const atom = Atom.make(
      Effect.promise(async () => {
        const id = ++mints;
        if (id === 2) await pending.promise;
        return { relativeUrl: `/signed/${id}`, expiresAt: id === 3 ? expiresAt : id * 600_000 };
      }),
    );
    state.assetQuery.mockReturnValue(atom);
    const { signal } = new AbortController();
    await prefetchAssetUrl(environmentId, resource, signal);
    now.mockReturnValue(600_000);
    const prefetch = prefetchAssetUrl(environmentId, resource, signal);
    const opening = getPlayableAssetUrl(environmentId, resource, { force: true, signal });
    expect(mints).toBe(2);
    now.mockReturnValue(1_200_000);
    pending.resolve();
    await prefetch;
    expect(await opening).toEqual(
      expiresAt === 1_200_000 ? null : { url: "https://host.test/signed/3", fromCache: false },
    );
    expect(mints).toBe(3);
  },
);

it("prefetches again after a failed signature once the connection recovers", async () => {
  state.preparedConnectionAtom = Atom.make({
    _tag: "Some",
    value: { httpBaseUrl: "https://host.test" },
  });
  let connected = false;
  const atom = Atom.make(
    Effect.suspend(() =>
      connected
        ? Effect.succeed({ relativeUrl: "/signed/recovered", expiresAt: Number.MAX_SAFE_INTEGER })
        : Effect.fail({ _tag: "Disconnected" } as const),
    ),
  );
  state.assetQuery.mockReturnValue(atom);
  const unmount = appAtomRegistry.mount(atom);
  try {
    expect(appAtomRegistry.get(atom)._tag).toBe("Failure");
    connected = true;
    await prefetchAssetUrl(environmentId, resource, new AbortController().signal);
    expect(await getPlayableAssetUrl(environmentId, resource)).toEqual({
      url: "https://host.test/signed/recovered",
      fromCache: true,
    });
  } finally {
    unmount();
  }
});
