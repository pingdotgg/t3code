import { AuthFilesystemReadScope, type AuthSessionState } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  session: null as Pick<AuthSessionState, "authenticated" | "scopes"> | null,
  phase: "connected" as "connected" | "offline",
  expiresAt: 1,
  relativeUrl: "/api/assets/image.png",
  assetStatus: "success" as "success" | "initial" | "failure",
  prepared: true,
  hookState: undefined as unknown,
  assetAtom: {},
  mint: vi.fn(),
  assetQuery: vi.fn(),
  executeQuery: vi.fn(),
  preparedConnectionAtom: null as unknown,
}));

vi.mock("react", () => ({
  useCallback: <A>(callback: A) => callback,
  useState: <A>(initial: A) => [
    state.hookState === undefined ? initial : (state.hookState as A),
    (next: A) => {
      state.hookState = next;
    },
  ],
}));
vi.mock("@effect/atom-react", () => ({
  useAtomMount: () => undefined,
  useAtomSubscribe: () => undefined,
  useAtomValue: (atom: unknown) =>
    atom === state.assetAtom
      ? state.assetStatus === "success"
        ? AsyncResult.success({ relativeUrl: state.relativeUrl, expiresAt: state.expiresAt })
        : state.assetStatus === "failure"
          ? AsyncResult.fail(new Error("Asset unavailable"))
          : AsyncResult.initial(false)
      : AsyncResult.initial(false),
}));
vi.mock("./session", () => ({
  environmentSession: {
    sessionStateAtom: () => ({}),
    preparedConnectionValueAtom: () => state.preparedConnectionAtom,
  },
  usePreparedConnection: () =>
    state.prepared
      ? { _tag: "Some", value: { httpBaseUrl: "https://host.test" } }
      : { _tag: "None" },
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
  state.expiresAt = 1;
  state.relativeUrl = "/api/assets/image.png";
  state.assetStatus = "success";
  state.prepared = true;
  state.hookState = undefined;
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

it("keeps a sent image URL during a connection drop", () => {
  using now = vi.spyOn(Date, "now").mockReturnValue(4_102_444_799_000);
  state.expiresAt = 4_102_444_800_000;
  const image = { _tag: "attachment", attachmentId: "upload" } as const;
  const before = useAssetUrl(environmentId, image);
  expect(before).toBe("https://host.test/api/assets/image.png");
  state.phase = "offline";
  const offline = useAssetUrl(environmentId, image);
  state.phase = "connected";
  expect(useAssetUrl(environmentId, image)).toBe(before);
  expect(offline).toBe(before);

  state.phase = "offline";
  state.prepared = false;
  state.assetStatus = "failure";
  expect(useAssetUrl(environmentId, image)).toBe(before);
  expect(useAssetUrlState(environmentId, image)).toEqual({
    _tag: "Failure",
    reason: "disconnected",
  });
  // A displayed image can still come from the cache after its signed URL expires.
  now.mockReturnValue(4_102_444_801_000);
  expect(useAssetUrl(environmentId, image)).toBe(before);

  state.phase = "connected";
  state.prepared = true;
  state.assetStatus = "success";
  state.relativeUrl = "/api/assets/renewed.png";
  state.expiresAt = 4_102_444_900_000;
  expect(useAssetUrl(environmentId, image)).toBe("https://host.test/api/assets/renewed.png");
  state.assetStatus = "failure";
  expect(useAssetUrl(environmentId, image)).toBeNull();

  state.assetStatus = "success";
  expect(useAssetUrl(environmentId, image)).toBe("https://host.test/api/assets/renewed.png");
  state.phase = "offline";
  state.prepared = false;
  state.assetStatus = "initial";
  expect(useAssetUrl(EnvironmentId.make("other-environment"), image)).toBeNull();

  state.phase = "connected";
  state.prepared = true;
  state.assetStatus = "success";
  expect(useAssetUrl(environmentId, image)).toBe("https://host.test/api/assets/renewed.png");
  state.phase = "offline";
  state.prepared = false;
  state.assetStatus = "initial";
  expect(useAssetUrl(environmentId, { ...image, attachmentId: "uncached" })).toBeNull();
  expect(useAssetUrl(environmentId, null)).toBeNull();
});
