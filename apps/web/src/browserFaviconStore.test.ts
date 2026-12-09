import { EnvironmentId, ThreadId } from "@t2code/contracts/baseSchemas";
import { scopedThreadKey, scopeProjectRef } from "@t2code/client-runtime/environment";
import { ProjectId } from "@t2code/contracts";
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

import { DraftId, useComposerDraftStore } from "./composerDraftStore";
import { lookupFaviconForThread, recordFaviconForThread, resetBrowserFaviconsForTests, resolveBrowserFaviconStorage, useBrowserFaviconStore } from "./browserFaviconStore";

const environmentId = EnvironmentId.make("env-1");
const projectRef = scopeProjectRef(environmentId, ProjectId.make("project-1"));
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
    metadata.httpBaseUrl = "http://192.168.64.2:3772";
    expect(recordFaviconForThread(threadRef, favicon("http://localhost:5173/", 3))).toBe(true);
    expect(Object.keys(useBrowserFaviconStore.getState().byKey).toSorted()).toEqual([
      "env-1:project-1 http://localhost:3000",
      "env-1:project-1 http://localhost:5173",
    ]);
    expect(useBrowserFaviconStore.getState().pendingByThreadKey).toEqual({});
  });

  it("files a draft thread's capture under the draft's project with no view registering it", () => {
    useComposerDraftStore
      .getState()
      .setLogicalProjectDraftThreadId("env-1:project-1", projectRef, DraftId.make("draft-1"), {
        threadId: threadRef.threadId,
      });
    expect(recordFaviconForThread(threadRef, favicon("http://localhost:3000/", 1))).toBe(true);
    expect(useBrowserFaviconStore.getState().byKey).toEqual({
      "env-1:project-1 http://localhost:3000": { dataUrl: PNG, capturedAt: 1 },
    });
  });

  it("persists unambiguous loopback captures while the environment is offline", () => {
    metadata.projectId = "project-1";
    expect(recordFaviconForThread(threadRef, favicon("http://localhost:3000/", 1))).toBe(true);
    expect(useBrowserFaviconStore.getState().byKey).toEqual({
      "env-1:project-1 http://localhost:3000": { dataUrl: PNG, capturedAt: 1 },
    });

    expect(recordFaviconForThread(threadRef, favicon("http://192.168.64.2:5173/", 2))).toBe(false);
    expect(Object.values(useBrowserFaviconStore.getState().pendingByThreadKey)[0]).toBeDefined();
  });

  it("shows a newer pending capture over the stored favicon for the same origin", () => {
    const NEWER = "data:image/png;base64,BBBB";
    metadata.projectId = "project-1";
    metadata.httpBaseUrl = "http://192.168.64.2:3772";
    expect(recordFaviconForThread(threadRef, favicon("http://192.168.64.2:5173/", 1))).toBe(true);

    metadata.httpBaseUrl = null;
    expect(recordFaviconForThread(threadRef, favicon("http://192.168.64.2:5173/", 2, NEWER))).toBe(
      false,
    );
    expect(
      lookupFaviconForThread(
        useBrowserFaviconStore.getState(),
        scopedThreadKey(threadRef),
        projectRef,
        "http://192.168.64.2:5173/",
        "192.168.64.2",
      ),
    ).toBe(NEWER);
  });

  it("keeps the memory shadow authoritative after an asymmetric primary write failure", () => {
    vi.stubGlobal("window", {
      localStorage: {
        getItem: vi.fn(() => "stale"),
        setItem: vi.fn(() => {
          throw new Error("quota exceeded");
        }),
        removeItem: vi.fn(() => {
          throw new Error("remove blocked");
        }),
      },
    });
    const storage = resolveBrowserFaviconStorage();

    storage.setItem("key", "fresh");
    expect(storage.getItem("key")).toBe("fresh");
    storage.removeItem("key");
    expect(storage.getItem("key")).toBeNull();
  });
});
