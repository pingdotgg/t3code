import { AuthFilesystemReadScope, type AuthSessionState } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  session: null as Pick<AuthSessionState, "authenticated" | "scopes"> | null,
  phase: "connected" as "connected" | "offline",
  httpBaseUrl: "https://host.test" as string | null,
  hasState: false,
  stateValue: null as unknown,
  assetAtom: {},
  assetResult: null as AsyncResult.AsyncResult<unknown, unknown> | null,
  mint: vi.fn(),
  assetQuery: vi.fn(),
  executeQuery: vi.fn(),
  preparedConnectionAtom: null as unknown,
}));

vi.mock("react", () => ({
  useCallback: <A>(callback: A) => callback,
  useState: <A>(initial: A | (() => A)) => {
    if (!state.hasState) {
      state.hasState = true;
      state.stateValue = typeof initial === "function" ? (initial as () => A)() : initial;
    }
    const setState = (next: A | ((prev: A) => A)) => {
      state.stateValue =
        typeof next === "function" ? (next as (prev: A) => A)(state.stateValue as A) : next;
    };
    return [state.stateValue as A, setState] as const;
  },
}));
vi.mock("@effect/atom-react", () => ({
  useAtomMount: () => undefined,
  useAtomSubscribe: () => undefined,
  useAtomValue: (atom: unknown) =>
    atom === state.assetAtom
      ? (state.assetResult ??
        AsyncResult.success({ relativeUrl: "/api/assets/image.png", expiresAt: 1 }))
      : AsyncResult.initial(false),
}));
vi.mock("./session", () => ({
  environmentSession: {
    sessionStateAtom: () => ({}),
    preparedConnectionValueAtom: () => state.preparedConnectionAtom,
  },
  usePreparedConnection: () =>
    state.httpBaseUrl === null
      ? { _tag: "None" }
      : { _tag: "Some", value: { httpBaseUrl: state.httpBaseUrl } },
}));
vi.mock("./presentation", () => ({
  useEnvironmentConnection: () => ({
    isReady: true,
    connection: { phase: state.phase, error: null },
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
vi.mock("@t3tools/client-runtime/state/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/client-runtime/state/runtime")>()),
  executeAtomQuery: state.executeQuery,
}));
vi.mock("./use-atom-query-runner", () => ({ useAtomQueryRunner: () => state.mint }));
vi.mock("gt-react-native", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react-native")>();
  return { ...gt, useMessages: () => gt.mSource };
});

import { useAssetUrl, useAssetUrlState } from "./assets";

const environmentId = EnvironmentId.make("asset-environment");
const threadId = ThreadId.make("asset-thread");
const resource = { _tag: "media-file", threadId, path: "/repo/image.png" } as const;

beforeEach(() => {
  state.session = null;
  state.phase = "connected";
  state.httpBaseUrl = "https://host.test";
  state.hasState = false;
  state.stateValue = null;
  state.assetResult = null;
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

it("keeps a loaded attachment URL when the environment disconnects until the host refuses it", () => {
  const image = { _tag: "attachment", attachmentId: "upload" } as const;
  const loaded = useAssetUrl(environmentId, image);
  expect(loaded).toBe("https://host.test/api/assets/image.png");

  state.phase = "offline";
  state.httpBaseUrl = null;
  expect(useAssetUrl(environmentId, image)).toBe(loaded);

  state.phase = "connected";
  state.httpBaseUrl = "https://host.test";
  state.assetResult = AsyncResult.fail(new Error("gone"));
  expect(useAssetUrl(environmentId, image)).toBeNull();
});
