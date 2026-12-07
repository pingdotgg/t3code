import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type EnvironmentId,
  type PreviewOpenInput,
  type PreviewSessionSnapshot,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  applyPreviewServerSnapshot,
  readThreadPreviewState,
  resetPreviewStateForTests,
} from "~/previewStateStore";
import { hostRightPanel, useRightPanelStore } from "~/rightPanelStore";
import { openIter8Review, type OpenPreviewCommand } from "./openIter8Review";

const mocks = vi.hoisted(() => ({
  canOpenLinksInApp: vi.fn<() => boolean>(),
  navigate: vi.fn<(tabId: string, url: string) => Promise<void>>(),
}));

vi.mock("~/browser/browserLinkTarget", () => ({ canOpenLinksInApp: mocks.canOpenLinksInApp }));
vi.mock("~/browser/browserDefaults", () => ({
  resolveBrowserDefaults: async () => ({
    viewport: { _tag: "fill" },
    profileId: "default",
    zoomFactor: 1,
    appearance: "system",
  }),
}));
vi.mock("~/browser/previewRuntime", () => ({
  isPreviewAvailableFor: () => true,
  previewRuntimeFor: () => undefined,
}));
vi.mock("~/components/preview/previewBridge", () => ({
  previewBridge: { navigate: mocks.navigate },
}));
vi.mock("~/browserHistoryStore", () => ({ recordVisitForThread: vi.fn() }));
vi.mock("~/state/preview", () => ({ previewEnvironment: { open: {} } }));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: vi.fn() }));

const ref = scopeThreadRef("env-1" as EnvironmentId, ThreadId.make("thread-1"));
const pageUrl = "http://abc123.localhost:3990/";
const panel = () => useRightPanelStore.getState().byThreadKey[scopedThreadKey(ref)];

const snapshot = (
  tabId: string,
  url: string,
  extra: Partial<PreviewSessionSnapshot> = {},
): PreviewSessionSnapshot => ({
  threadId: ref.threadId,
  tabId,
  navStatus: { _tag: "Success", url, title: "" },
  canGoBack: false,
  canGoForward: false,
  updatedAt: "2026-12-05T10:00:00.000Z",
  ...extra,
});

function setup() {
  resetPreviewStateForTests();
  useRightPanelStore.setState({ byThreadKey: {} });
  mocks.canOpenLinksInApp.mockReset().mockReturnValue(true);
  mocks.navigate.mockReset().mockResolvedValue(undefined);
  const opened: PreviewOpenInput[] = [];
  let next = 0;
  const openPreview: OpenPreviewCommand = async ({ input }) => {
    opened.push(input);
    next += 1;
    return AsyncResult.success(snapshot(`tab_${next}`, input.url ?? "", { reveal: true }));
  };
  return { opened, openPreview };
}

function dock(tabId: string, url: string, extra: Partial<PreviewSessionSnapshot> = {}) {
  applyPreviewServerSnapshot(ref, snapshot(tabId, url, extra));
  useRightPanelStore.getState().openBrowser(ref, tabId);
}

describe("openIter8Review", () => {
  it("rejects an address that is not an iter8 page without opening anything", async () => {
    const { opened, openPreview } = setup();
    for (const url of ["http://localhost:3000/", "https://abc123.localhost:3990/", "nonsense"]) {
      await expect(openIter8Review({ threadRef: ref, url, openPreview })).resolves.toEqual({
        kind: "unavailable",
        reason: "not-a-page",
      });
    }
    expect(opened).toEqual([]);
  });

  it("says no preview is available, and opens nothing, when the thread cannot open pages in-app", async () => {
    const { opened, openPreview } = setup();
    mocks.canOpenLinksInApp.mockReturnValue(false);
    await expect(openIter8Review({ threadRef: ref, url: pageUrl, openPreview })).resolves.toEqual({
      kind: "unavailable",
      reason: "no-preview",
    });
    expect(opened).toEqual([]);
    expect(panel()).toBeUndefined();
  });

  it("opens a new docked tab on the page and makes it the panel's active surface", async () => {
    const { opened, openPreview } = setup();
    await expect(openIter8Review({ threadRef: ref, url: pageUrl, openPreview })).resolves.toEqual({
      kind: "opened",
      tabId: "tab_1",
    });
    expect(opened.map((input) => input.url)).toEqual([pageUrl]);
    expect(panel()?.isOpen).toBe(true);
    expect(panel()?.activeSurfaceId).toBe("browser:tab_1");
  });

  it("reuses a docked tab already on the page's origin and reveals it", async () => {
    const { opened, openPreview } = setup();
    dock("tab_a", pageUrl);
    useRightPanelStore.getState().open(ref, "diff");

    await expect(openIter8Review({ threadRef: ref, url: pageUrl, openPreview })).resolves.toEqual({
      kind: "opened",
      tabId: "tab_a",
    });
    expect(opened).toEqual([]);
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(panel()?.activeSurfaceId).toBe("browser:tab_a");
    expect(panel()?.surfaces.filter((surface) => surface.kind === "preview")).toHaveLength(1);
  });

  it("navigates a desktop tab on the same origin to the requested path", async () => {
    const { opened, openPreview } = setup();
    dock("tab_a", pageUrl, { runtime: "desktop" });
    const target = "http://abc123.localhost:3990/digest.html";

    await expect(openIter8Review({ threadRef: ref, url: target, openPreview })).resolves.toEqual({
      kind: "opened",
      tabId: "tab_a",
    });

    expect(opened).toEqual([]);
    expect(mocks.navigate).toHaveBeenCalledTimes(1);
    expect(mocks.navigate.mock.calls[0]?.[1]).toBe(target);
    expect(mocks.navigate.mock.calls[0]?.[0]).toContain("tab_a");
  });

  it("opens a new tab for a different path when the docked tab on the origin is server-run", async () => {
    const { opened, openPreview } = setup();
    dock("tab_a", pageUrl, { runtime: "server" });
    const target = "http://abc123.localhost:3990/other.html";

    await expect(openIter8Review({ threadRef: ref, url: target, openPreview })).resolves.toEqual({
      kind: "opened",
      tabId: "tab_1",
    });

    expect(opened.map((input) => input.url)).toEqual([target]);
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(panel()?.activeSurfaceId).toBe("browser:tab_1");
  });

  it("reveals a server-run tab already on the requested url without a second tab", async () => {
    const { opened, openPreview } = setup();
    dock("tab_a", pageUrl, { runtime: "server" });
    useRightPanelStore.getState().open(ref, "diff");

    await expect(openIter8Review({ threadRef: ref, url: pageUrl, openPreview })).resolves.toEqual({
      kind: "opened",
      tabId: "tab_a",
    });

    expect(opened).toEqual([]);
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(panel()?.activeSurfaceId).toBe("browser:tab_a");
  });

  it("opens another tab for a page on a different origin", async () => {
    const { opened, openPreview } = setup();
    dock("tab_a", pageUrl);

    await expect(
      openIter8Review({ threadRef: ref, url: "http://def456.localhost:3991/", openPreview }),
    ).resolves.toEqual({ kind: "opened", tabId: "tab_1" });
    expect(opened.map((input) => input.url)).toEqual(["http://def456.localhost:3991/"]);
  });

  it("ignores a docked tab on a page that is not an iter8 page", async () => {
    const { opened, openPreview } = setup();
    dock("tab_a", "http://localhost:3990/");

    await openIter8Review({ threadRef: ref, url: pageUrl, openPreview });
    expect(opened).toHaveLength(1);
  });

  it("opens one tab when two opens for the same page overlap", async () => {
    const { opened, openPreview } = setup();
    const [first, second] = await Promise.all([
      openIter8Review({ threadRef: ref, url: pageUrl, openPreview }),
      openIter8Review({ threadRef: ref, url: pageUrl, openPreview }),
    ]);
    expect(opened).toHaveLength(1);
    expect(first).toEqual({ kind: "opened", tabId: "tab_1" });
    expect(second).toEqual({ kind: "opened", tabId: "tab_1" });
    expect(readThreadPreviewState(ref).activeTabId).toBe("tab_1");
  });

  it("docks a side chat's page in its host thread's panel", async () => {
    const { openPreview } = setup();
    const host = scopeThreadRef(ref.environmentId, ThreadId.make("host-thread"));
    using _hosted = { [Symbol.dispose]: hostRightPanel(ref, host) };

    await openIter8Review({ threadRef: ref, url: pageUrl, openPreview });

    expect(useRightPanelStore.getState().byThreadKey[scopedThreadKey(host)]?.isOpen).toBe(true);
    expect(panel()).toBeUndefined();
  });

  it("reports the failure message and leaves the panel alone", async () => {
    setup();
    const openPreview: OpenPreviewCommand = async () =>
      AsyncResult.failure(Cause.fail(new Error("The browser host is down.")));

    await expect(openIter8Review({ threadRef: ref, url: pageUrl, openPreview })).resolves.toEqual({
      kind: "failed",
      message: "The browser host is down.",
    });
    expect(panel()).toBeUndefined();
  });
});
