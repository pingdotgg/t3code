import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const metadata = vi.hoisted(() => ({
  projectId: null as string | null,
  httpBaseUrl: null as string | null,
}));

vi.mock("~/state/entities", () => ({
  useThreadWorkspace: () => null,
  readThreadShell: () => (metadata.projectId ? { projectId: metadata.projectId } : null),
}));
vi.mock("~/state/session", () => ({
  usePreparedConnection: () => ({ _tag: "None" }),
  readPreparedConnection: () =>
    metadata.httpBaseUrl ? { httpBaseUrl: metadata.httpBaseUrl } : null,
}));

import { useComposerDraftStore } from "./composerDraftStore";
import {
  recordFaviconForThread,
  resetBrowserFaviconsForTests,
  useBrowserFaviconStore,
} from "./browserFaviconStore";

const environmentId = EnvironmentId.make("env-1");
const threadRef = { environmentId, threadId: ThreadId.make("thread-1") };
const PNG = "data:image/png;base64,AAAA";
const favicon = (pageUrl: string, capturedAt: number, dataUrl = PNG) => ({
  pageUrl,
  capturedAt,
  dataUrl,
});

describe("browser favicon store", () => {
  beforeEach(() => {
    resetBrowserFaviconsForTests();
    metadata.projectId = null;
    metadata.httpBaseUrl = null;
    useComposerDraftStore.setState({ draftThreadsByThreadKey: {} });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("retains origins until the thread's project is known, then lands them with the next capture", () => {
    expect(recordFaviconForThread(threadRef, favicon("http://localhost:3000/", 1))).toBe(false);
    expect(recordFaviconForThread(threadRef, favicon("http://localhost:5173/", 2))).toBe(false);
    expect(
      Object.keys(Object.values(useBrowserFaviconStore.getState().pendingByThreadKey)[0] ?? {}),
    ).toHaveLength(2);

    metadata.projectId = "project-1";
    metadata.httpBaseUrl = "http://192.168.64.2:3773";
    expect(recordFaviconForThread(threadRef, favicon("http://localhost:5173/", 3))).toBe(true);
    expect(Object.keys(useBrowserFaviconStore.getState().byKey).toSorted()).toEqual([
      "env-1:project-1 http://localhost:3000",
      "env-1:project-1 http://localhost:5173",
    ]);
    expect(useBrowserFaviconStore.getState().pendingByThreadKey).toEqual({});
  });
});
