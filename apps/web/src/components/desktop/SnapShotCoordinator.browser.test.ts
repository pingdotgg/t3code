import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  DesktopBridge,
  DesktopSnapShotEvent,
  DesktopSnapShotId,
} from "@t3tools/contracts/ipc";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { createElement } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render, stubGlobal } from "../../../test/render";
import {
  COMPOSER_DRAFT_STORAGE_KEY,
  composerTargetKey,
  DraftId,
  hydrateImagesFromPersisted,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { registerSnapShotComposerTarget } from "../../lib/desktopSnapShot";
import { LAST_USED_PROJECT_STORAGE_KEY, useHandleNewThread } from "../../hooks/useHandleNewThread";
import { useThreadRouteTarget } from "../../hooks/useThreadRouteTarget";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
} from "../../hooks/useSettings";
import {
  questionAttachmentDraftId,
  trackOpenQuestionAttachmentDraft,
} from "../../questionAttachments";
import {
  deliverSnapShot,
  resolveSnapShotAttachmentTarget,
  resolveSnapShotDeliveryTarget,
  SnapShotCoordinator,
} from "./SnapShotCoordinator";
import { type ThreadPopout, useThreadPopoutStore } from "../../threadPopoutStore";
import {
  beginSnapShotAnimation,
  dismissAllSnapShotAnimations,
  dismissSnapShotAnimation,
  finishSnapShotAnimation,
  getPendingSnapShotAnimations,
  scheduleSnapShotAnimationDestination,
} from "../../lib/snapShotAnimation";

vi.mock(import("../../hooks/useSettings"), { spy: true });
vi.mock(import("../../hooks/useHandleNewThread"), { spy: true });
vi.mock(import("../../hooks/useThreadRouteTarget"), { spy: true });
vi.mock(import("../../lib/snapShotSound"), { spy: true });
vi.mock(import("../../lib/imageCompression"), { spy: true });

const storage = vi.hoisted(() => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: vi.fn((key: string, value: string) => {
      values.set(key, value);
    }),
    removeItem: (key: string) => {
      values.delete(key);
    },
    clear: () => values.clear(),
  };
  vi.stubGlobal("localStorage", storage);
  return storage;
});

const environmentId = EnvironmentId.make("snap-shot-environment");

// Tests stub globals and spy on module exports freely; disposing restores all of them.
function setup(): Disposable {
  storage.clear();
  vi.stubGlobal("localStorage", storage);
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
    stickyModelSelectionByProvider: {},
    stickyActiveProvider: null,
  });
  return {
    [Symbol.dispose]() {
      dismissAllSnapShotAnimations();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    },
  };
}

describe("open question delivery", () => {
  const threadRef = scopeThreadRef(environmentId, ThreadId.make("question-thread"));
  const first = questionAttachmentDraftId(environmentId, threadRef.threadId, "request-1", "q1");
  const second = questionAttachmentDraftId(environmentId, threadRef.threadId, "request-1", "q2");
  const request = { draftId: first, requestKeys: [first, second] };
  const capture = {
    id: "12345678-1234-1234-1234-123456789abc",
    name: "window.png",
    mimeType: "image/png" as const,
    sizeBytes: 68,
    dataUrl:
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGP4/x8AAwAB//wl3FEAAAAASUVORK5CYII=",
    source: {
      kind: "snap-shot" as const,
      capturedAt: "2026-09-01T00:00:00.000Z",
      appName: "Editor",
      windowTitle: "main.ts",
    },
  };
  const makeBridge = (readSnapShot: () => Promise<typeof capture> = async () => capture) => {
    const acknowledgeSnapShot = vi.fn(async () => undefined);
    const bridge = { readSnapShot, acknowledgeSnapShot } as unknown as DesktopBridge;
    return { bridge, acknowledgeSnapShot };
  };

  it("attaches a capture to the open question draft and leaves the thread draft alone", async () => {
    using _env = setup();
    const pins = new Map();
    const untrack = trackOpenQuestionAttachmentDraft(threadRef, request);
    try {
      const { bridge, acknowledgeSnapShot } = makeBridge();
      await deliverSnapShot(bridge, capture, () =>
        resolveSnapShotAttachmentTarget(pins, capture.id, threadRef),
      );
      const store = useComposerDraftStore.getState();
      expect(store.getComposerDraft(first)?.images.map(({ id }) => id)).toEqual([capture.id]);
      expect(store.getComposerDraft(threadRef)?.images ?? []).toHaveLength(0);
      expect(acknowledgeSnapShot).toHaveBeenCalledExactlyOnceWith(capture.id);
      const repeat = hydrateImagesFromPersisted([{ ...capture, id: "repeat" }]);
      expect(store.addImages(first, repeat)).toEqual([]);
      expect(store.getComposerDraft(first)?.images.map(({ id }) => id)).toEqual([capture.id]);
    } finally {
      untrack();
    }
  });
});

describe("durable snapshot delivery", () => {
  it("retains a capture on quota failure and retries without duplicates", async () => {
    using _env = setup();
    const target = scopeThreadRef(environmentId, ThreadId.make("quota-thread"));
    const capture = {
      id: "12345678-1234-1234-1234-123456789abc",
      name: "window.png",
      mimeType: "image/png" as const,
      sizeBytes: 68,
      dataUrl:
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGP4/x8AAwAB//wl3FEAAAAASUVORK5CYII=",
      source: {
        kind: "snap-shot" as const,
        capturedAt: "2026-09-01T00:00:00.000Z",
        appName: "Editor",
        windowTitle: "main.ts",
      },
    };
    const acknowledgeSnapShot = vi.fn(async () => undefined);
    const bridge = {
      readSnapShot: async () => capture,
      acknowledgeSnapShot,
    } as unknown as DesktopBridge;
    const write = storage.setItem.getMockImplementation()!;
    storage.setItem.mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    try {
      await expect(deliverSnapShot(bridge, capture, () => target)).rejects.toThrow(
        "could not be saved",
      );
      expect(acknowledgeSnapShot).not.toHaveBeenCalled();
      expect(
        useComposerDraftStore.getState().getComposerDraft(target)?.nonPersistedImageIds,
      ).toContain(capture.id);
      storage.setItem.mockImplementation(write);
      await deliverSnapShot(bridge, capture, () => target);
      expect(acknowledgeSnapShot).toHaveBeenCalledExactlyOnceWith(capture.id);
      expect(useComposerDraftStore.getState().getComposerDraft(target)?.images).toHaveLength(1);
      expect(
        useComposerDraftStore.getState().getComposerDraft(target)?.persistedAttachments,
      ).toHaveLength(1);
    } finally {
      storage.setItem.mockImplementation(write);
    }
  });

  it("retains a capture whose save was deferred by a failed storage read", async () => {
    using _env = setup();
    const store = useComposerDraftStore.getState();
    store.setPrompt(scopeThreadRef(environmentId, ThreadId.make("existing")), "existing draft");
    window.dispatchEvent(new Event("beforeunload"));
    const target = scopeThreadRef(environmentId, ThreadId.make("deferred-thread"));
    const capture = {
      id: "12345678-1234-1234-1234-123456789abd",
      name: "window.png",
      mimeType: "image/png" as const,
      sizeBytes: 68,
      dataUrl:
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGP4/x8AAwAB//wl3FEAAAAASUVORK5CYII=",
      source: {
        kind: "snap-shot" as const,
        capturedAt: "2026-09-01T00:00:00.000Z",
        appName: "Editor",
        windowTitle: "main.ts",
      },
    };
    const acknowledgeSnapShot = vi.fn(async () => undefined);
    const bridge = {
      readSnapShot: async () => capture,
      acknowledgeSnapShot,
    } as unknown as DesktopBridge;
    const read = storage.getItem;
    let failNextDraftRead = true;
    vi.spyOn(storage, "getItem").mockImplementation((key) => {
      if (key === COMPOSER_DRAFT_STORAGE_KEY && failNextDraftRead) {
        failNextDraftRead = false;
        throw new Error("Storage temporarily unavailable");
      }
      return read(key);
    });

    await expect(deliverSnapShot(bridge, capture, () => target)).rejects.toThrow(
      "could not be saved",
    );
    expect(acknowledgeSnapShot).not.toHaveBeenCalled();
    await deliverSnapShot(bridge, capture, () => target);
    expect(acknowledgeSnapShot).toHaveBeenCalledExactlyOnceWith(capture.id);
  });
});

describe("snapshot destination ownership", () => {
  it("keeps the original environment and thread after unmount", async () => {
    using _env = setup();
    const original = scopeThreadRef(environmentId, ThreadId.make("original"));
    const next = scopeThreadRef(EnvironmentId.make("another-environment"), ThreadId.make("next"));
    const targets = new Map<string, Promise<typeof original | null>>();
    let current = original;
    const resolveTarget = async () => current;
    const requested = resolveSnapShotDeliveryTarget(targets, "capture", resolveTarget);
    beginSnapShotAnimation("capture", original);
    const unmount = scheduleSnapShotAnimationDestination("capture", () => undefined);
    unmount();
    current = next;
    await requested;
    expect(getPendingSnapShotAnimations()).toHaveLength(0);
    expect(await resolveSnapShotDeliveryTarget(targets, "capture", resolveTarget)).toEqual(
      original,
    );
    expect(await resolveSnapShotDeliveryTarget(targets, "later-capture", resolveTarget)).toEqual(
      next,
    );
  });

  it("keeps a pending capture with its conversation after the first message is sent", async () => {
    using _env = setup();
    using _settings = { [Symbol.dispose]: __resetClientSettingsPersistenceForTests };
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      snapShotEnabled: true,
      snapShotAnimations: false,
      snapShotPlaySound: false,
    });
    const projectRef = scopeProjectRef(environmentId, ProjectId.make("snapshot-project"));
    const draftId = DraftId.make("snapshot-draft");
    const threadId = ThreadId.make("snapshot-thread");
    const threadRef = scopeThreadRef(environmentId, threadId);
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    const capture = {
      id: "12345678-1234-1234-1234-123456789abc" as DesktopSnapShotId,
      name: "window.png",
      dataUrl:
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGP4/x8AAwAB//wl3FEAAAAASUVORK5CYII=",
      mimeType: "image/png" as const,
      sizeBytes: 68,
      source: { kind: "snap-shot" as const, capturedAt: "2026-09-01T00:00:00.000Z" },
    };
    let routeIsDraft = true;
    vi.mocked(useHandleNewThread).mockImplementation(() => ({
      activeDraftThread: routeIsDraft ? store.getDraftSession(draftId) : null,
      activeThread: null,
      defaultProjectRef: projectRef,
      defaultProjectFallbackReady: true,
      handleNewThread: async () => null,
      routeDraftId: routeIsDraft ? draftId : null,
      routeThreadRef: routeIsDraft ? null : threadRef,
    }));
    vi.mocked(useThreadRouteTarget).mockImplementation(() =>
      routeIsDraft ? { kind: "draft", draftId } : { kind: "server", threadRef },
    );
    let pending = false;
    let receive: ((event: DesktopSnapShotEvent) => void) | undefined;
    using _bridge = stubGlobal("desktopBridge", {
      onSnapShotEvent: (listener: (event: DesktopSnapShotEvent) => void) => {
        receive = listener;
        return () => {
          receive = undefined;
        };
      },
      listPendingSnapShots: async () => (pending ? [capture] : []),
      readSnapShot: async () => capture,
      acknowledgeSnapShot: async () => {
        pending = false;
      },
    });
    await using screen = await render(createElement(SnapShotCoordinator));
    await act(async () => receive?.({ type: "requested", id: capture.id }));

    store.clearComposerContent(draftId);
    store.markDraftThreadPromoting(draftId, threadRef);
    store.finalizePromotedDraftThread(draftId);
    routeIsDraft = false;
    await screen.rerender(createElement(SnapShotCoordinator));
    await act(async () => {
      pending = true;
      receive?.({ type: "ready", id: capture.id });
    });

    await vi.waitFor(() =>
      expect(store.getComposerDraft(threadRef)?.images.map(({ name }) => name) ?? []).toEqual([
        "window.png",
      ]),
    );
  });

  it("sends a capture to the pop-out the user last worked in", async () => {
    using _env = setup();
    using _settings = { [Symbol.dispose]: __resetClientSettingsPersistenceForTests };
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      snapShotEnabled: true,
      snapShotAnimations: false,
      snapShotPlaySound: false,
    });
    const projectRef = scopeProjectRef(environmentId, ProjectId.make("popout-project"));
    const mainThread = scopeThreadRef(environmentId, ThreadId.make("main-window-thread"));
    const poppedOutThread = scopeThreadRef(environmentId, ThreadId.make("popped-out-thread"));
    const store = useComposerDraftStore.getState();
    // Both threads exist, so either is a valid destination.
    for (const threadRef of [mainThread, poppedOutThread]) {
      store.setProjectDraftThreadId(projectRef, DraftId.make(`draft-${threadRef.threadId}`), {
        threadId: threadRef.threadId,
      });
    }
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: mainThread });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: projectRef,
      defaultProjectFallbackReady: true,
      handleNewThread: async () => null,
      routeDraftId: null,
      routeThreadRef: mainThread,
    });
    const key = scopedThreadKey(poppedOutThread);
    const popout: ThreadPopout = {
      key,
      name: "t3-thread-popout:1",
      threadRef: poppedOutThread,
      window,
      chat: document.createElement("div"),
      popups: document.createElement("div"),
      ChatView: () => null,
      stopMirroringStyles: () => undefined,
    };
    useThreadPopoutStore.setState({ popouts: [popout], workingKey: key });
    using _popouts = {
      [Symbol.dispose]: () => useThreadPopoutStore.setState({ popouts: [], workingKey: null }),
    };
    const capture = {
      id: "12345678-1234-1234-1234-123456789abe" as DesktopSnapShotId,
      name: "popout.png",
      dataUrl:
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGP4/x8AAwAB//wl3FEAAAAASUVORK5CYII=",
      mimeType: "image/png" as const,
      sizeBytes: 68,
      source: { kind: "snap-shot" as const, capturedAt: "2026-09-01T00:00:00.000Z" },
    };
    let pending = false;
    let receive: ((event: DesktopSnapShotEvent) => void) | undefined;
    const acknowledgeSnapShot = vi.fn(async () => {
      pending = false;
    });
    using _bridge = stubGlobal("desktopBridge", {
      onSnapShotEvent: (listener: (event: DesktopSnapShotEvent) => void) => {
        receive = listener;
        return () => {
          receive = undefined;
        };
      },
      listPendingSnapShots: async () => (pending ? [capture] : []),
      readSnapShot: async () => capture,
      acknowledgeSnapShot,
    });
    await using _screen = await render(createElement(SnapShotCoordinator));

    await act(async () => receive?.({ type: "requested", id: capture.id }));
    // Revealing the main window for the capture makes it the window last worked in.
    useThreadPopoutStore.setState({ workingKey: null });
    await act(async () => {
      pending = true;
      receive?.({ type: "ready", id: capture.id });
    });
    await vi.waitFor(() => expect(acknowledgeSnapShot).toHaveBeenCalledWith(capture.id));

    const imageNames = (threadRef: typeof mainThread) =>
      store.getComposerDraft(threadRef)?.images.map(({ name }) => name) ?? [];
    expect({ main: imageNames(mainThread), popout: imageNames(poppedOutThread) }).toEqual({
      main: [],
      popout: ["popout.png"],
    });
  });

  it("sends a capture to the focused side chat and focuses its composer instead of the main chat", async () => {
    using _env = setup();
    using _settings = { [Symbol.dispose]: __resetClientSettingsPersistenceForTests };
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      snapShotEnabled: true,
      snapShotAnimations: false,
      snapShotPlaySound: false,
    });
    const projectRef = scopeProjectRef(environmentId, ProjectId.make("side-chat-project"));
    const mainThread = scopeThreadRef(environmentId, ThreadId.make("main-chat-thread"));
    const sideThread = scopeThreadRef(environmentId, ThreadId.make("side-chat-thread"));
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, DraftId.make(`draft-${mainThread.threadId}`), {
      threadId: mainThread.threadId,
    });
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: mainThread });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: projectRef,
      defaultProjectFallbackReady: true,
      handleNewThread: async () => null,
      routeDraftId: null,
      routeThreadRef: mainThread,
    });

    const mainContainer = document.createElement("div");
    const mainInput = document.createElement("button");
    mainContainer.append(mainInput);
    const sideContainer = document.createElement("div");
    sideContainer.setAttribute("data-side-chat-pane", sideThread.threadId);
    const sideInput = document.createElement("button");
    sideContainer.append(sideInput);
    document.body.append(mainContainer, sideContainer);

    const mainFocus = vi.fn();
    const sideFocus = vi.fn();
    const mainKey = composerTargetKey(mainThread);
    const sideKey = composerTargetKey(sideThread);
    const unregisterMain = registerSnapShotComposerTarget({
      view: window,
      embedded: false,
      threadRef: mainThread,
      container: null,
      matchesTarget: (key) => key === mainKey,
      focus: mainFocus,
    });
    const unregisterSide = registerSnapShotComposerTarget({
      view: window,
      embedded: true,
      threadRef: sideThread,
      container: sideContainer,
      matchesTarget: (key) => key === sideKey,
      focus: sideFocus,
    });
    using _cleanup = {
      [Symbol.dispose]: () => {
        unregisterMain();
        unregisterSide();
        mainContainer.remove();
        sideContainer.remove();
      },
    };

    const makeCapture = (id: string, name: string) => ({
      id: id as DesktopSnapShotId,
      name,
      dataUrl:
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGP4/x8AAwAB//wl3FEAAAAASUVORK5CYII=",
      mimeType: "image/png" as const,
      sizeBytes: 68,
      source: { kind: "snap-shot" as const, capturedAt: "2026-09-01T00:00:00.000Z" },
    });
    const firstCapture = makeCapture("12345678-1234-1234-1234-123456789abf", "side.png");
    const secondCapture = makeCapture("12345678-1234-1234-1234-123456789ac0", "main.png");
    let pending: ReturnType<typeof makeCapture>[] = [];
    let receive: ((event: DesktopSnapShotEvent) => void) | undefined;
    const acknowledgeSnapShot = vi.fn(async (id: string) => {
      pending = pending.filter((entry) => entry.id !== id);
    });
    using _bridge = stubGlobal("desktopBridge", {
      onSnapShotEvent: (listener: (event: DesktopSnapShotEvent) => void) => {
        receive = listener;
        return () => {
          receive = undefined;
        };
      },
      listPendingSnapShots: async () => pending,
      readSnapShot: async (id: string) => pending.find((entry) => entry.id === id)!,
      acknowledgeSnapShot,
    });
    await using _screen = await render(createElement(SnapShotCoordinator));

    sideInput.focus();
    await act(async () => receive?.({ type: "requested", id: firstCapture.id }));
    await act(async () => {
      pending = [firstCapture];
      receive?.({ type: "ready", id: firstCapture.id });
    });
    await vi.waitFor(() => expect(acknowledgeSnapShot).toHaveBeenCalledWith(firstCapture.id));

    expect(store.getComposerDraft(sideThread)?.images.map(({ name }) => name) ?? []).toEqual([
      "side.png",
    ]);
    expect(store.getComposerDraft(mainThread)?.images ?? []).toHaveLength(0);
    expect(sideFocus).toHaveBeenCalledTimes(1);
    expect(mainFocus).not.toHaveBeenCalled();

    mainInput.focus();
    await act(async () => receive?.({ type: "requested", id: secondCapture.id }));
    await act(async () => {
      pending = [secondCapture];
      receive?.({ type: "ready", id: secondCapture.id });
    });
    await vi.waitFor(() => expect(acknowledgeSnapShot).toHaveBeenCalledWith(secondCapture.id));

    expect(store.getComposerDraft(mainThread)?.images.map(({ name }) => name) ?? []).toEqual([
      "main.png",
    ]);
    expect(store.getComposerDraft(sideThread)?.images.map(({ name }) => name) ?? []).toEqual([
      "side.png",
    ]);
    expect(mainFocus).toHaveBeenCalledTimes(1);
    expect(sideFocus).toHaveBeenCalledTimes(1);
  });

  it("sends a capture to a maximized side chat and routes an open side-chat question draft", async () => {
    using _env = setup();
    using _settings = { [Symbol.dispose]: __resetClientSettingsPersistenceForTests };
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      snapShotEnabled: true,
      snapShotAnimations: false,
      snapShotPlaySound: false,
    });
    const projectRef = scopeProjectRef(environmentId, ProjectId.make("side-chat-max-project"));
    const mainThread = scopeThreadRef(environmentId, ThreadId.make("main-chat-max-thread"));
    const sideThread = scopeThreadRef(environmentId, ThreadId.make("side-chat-max-thread"));
    const questionDraft = questionAttachmentDraftId(
      environmentId,
      sideThread.threadId,
      "side-request-1",
      "q1",
    );
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, DraftId.make(`draft-${mainThread.threadId}`), {
      threadId: mainThread.threadId,
    });
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: mainThread });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: projectRef,
      defaultProjectFallbackReady: true,
      handleNewThread: async () => null,
      routeDraftId: null,
      routeThreadRef: mainThread,
    });

    const mainColumn = document.createElement("div");
    mainColumn.setAttribute("data-chat-column-maximized-away", "true");
    const panelHeaderButton = document.createElement("button");
    const sideContainer = document.createElement("div");
    sideContainer.setAttribute("data-side-chat-pane", sideThread.threadId);
    document.body.append(mainColumn, panelHeaderButton, sideContainer);

    const sideFocus = vi.fn();
    const sideKey = composerTargetKey(sideThread);
    const unregisterSide = registerSnapShotComposerTarget({
      view: window,
      embedded: true,
      threadRef: sideThread,
      container: sideContainer,
      matchesTarget: (key) => key === sideKey || key === questionDraft,
      focus: sideFocus,
    });
    const untrackQuestion = trackOpenQuestionAttachmentDraft(sideThread, {
      draftId: questionDraft,
      requestKeys: [questionDraft],
    });
    using _cleanup = {
      [Symbol.dispose]: () => {
        untrackQuestion();
        unregisterSide();
        mainColumn.remove();
        panelHeaderButton.remove();
        sideContainer.remove();
      },
    };

    const capture = {
      id: "12345678-1234-1234-1234-123456789ac1" as DesktopSnapShotId,
      name: "side-question.png",
      dataUrl:
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGP4/x8AAwAB//wl3FEAAAAASUVORK5CYII=",
      mimeType: "image/png" as const,
      sizeBytes: 68,
      source: { kind: "snap-shot" as const, capturedAt: "2026-09-01T00:00:00.000Z" },
    };
    let pending = false;
    let receive: ((event: DesktopSnapShotEvent) => void) | undefined;
    const acknowledgeSnapShot = vi.fn(async () => {
      pending = false;
    });
    using _bridge = stubGlobal("desktopBridge", {
      onSnapShotEvent: (listener: (event: DesktopSnapShotEvent) => void) => {
        receive = listener;
        return () => {
          receive = undefined;
        };
      },
      listPendingSnapShots: async () => (pending ? [capture] : []),
      readSnapShot: async () => capture,
      acknowledgeSnapShot,
    });
    await using _screen = await render(createElement(SnapShotCoordinator));

    panelHeaderButton.focus();
    await act(async () => receive?.({ type: "requested", id: capture.id }));
    await act(async () => {
      pending = true;
      receive?.({ type: "ready", id: capture.id });
    });
    await vi.waitFor(() => expect(acknowledgeSnapShot).toHaveBeenCalledWith(capture.id));

    expect(store.getComposerDraft(questionDraft)?.images.map(({ name }) => name) ?? []).toEqual([
      "side-question.png",
    ]);
    expect(store.getComposerDraft(mainThread)?.images ?? []).toHaveLength(0);
    expect(store.getComposerDraft(sideThread)?.images ?? []).toHaveLength(0);
    expect(sideFocus).toHaveBeenCalledTimes(1);
  });

  it("falls back to the main thread when a focused side chat is removed before capture delivery", async () => {
    using _env = setup();
    using _settings = { [Symbol.dispose]: __resetClientSettingsPersistenceForTests };
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      snapShotEnabled: true,
      snapShotAnimations: false,
      snapShotPlaySound: false,
    });
    const projectRef = scopeProjectRef(environmentId, ProjectId.make("side-chat-deleted-project"));
    const mainThread = scopeThreadRef(environmentId, ThreadId.make("main-chat-fallback-thread"));
    const sideThread = scopeThreadRef(environmentId, ThreadId.make("side-chat-deleted-thread"));
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, DraftId.make(`draft-${mainThread.threadId}`), {
      threadId: mainThread.threadId,
    });
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: mainThread });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: projectRef,
      defaultProjectFallbackReady: true,
      handleNewThread: async () => null,
      routeDraftId: null,
      routeThreadRef: mainThread,
    });

    const sideContainer = document.createElement("div");
    sideContainer.setAttribute("data-side-chat-pane", sideThread.threadId);
    const sideInput = document.createElement("button");
    sideContainer.append(sideInput);
    document.body.append(sideContainer);

    const mainFocus = vi.fn();
    const sideFocus = vi.fn();
    const mainKey = composerTargetKey(mainThread);
    const sideKey = composerTargetKey(sideThread);
    const unregisterMain = registerSnapShotComposerTarget({
      view: window,
      embedded: false,
      threadRef: mainThread,
      container: null,
      matchesTarget: (key) => key === mainKey,
      focus: mainFocus,
    });
    let sideRegistered = true;
    const unregisterSide = registerSnapShotComposerTarget({
      view: window,
      embedded: true,
      threadRef: sideThread,
      container: sideContainer,
      matchesTarget: (key) => key === sideKey,
      focus: sideFocus,
    });
    using _cleanup = {
      [Symbol.dispose]: () => {
        unregisterMain();
        if (sideRegistered) unregisterSide();
        sideContainer.remove();
      },
    };

    const capture = {
      id: "12345678-1234-1234-1234-123456789ac2" as DesktopSnapShotId,
      name: "fallback.png",
      dataUrl:
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGP4/x8AAwAB//wl3FEAAAAASUVORK5CYII=",
      mimeType: "image/png" as const,
      sizeBytes: 68,
      source: { kind: "snap-shot" as const, capturedAt: "2026-09-01T00:00:00.000Z" },
    };
    let pending = false;
    let receive: ((event: DesktopSnapShotEvent) => void) | undefined;
    const acknowledgeSnapShot = vi.fn(async () => {
      pending = false;
    });
    using _bridge = stubGlobal("desktopBridge", {
      onSnapShotEvent: (listener: (event: DesktopSnapShotEvent) => void) => {
        receive = listener;
        return () => {
          receive = undefined;
        };
      },
      listPendingSnapShots: async () => (pending ? [capture] : []),
      readSnapShot: async () => capture,
      acknowledgeSnapShot,
    });
    await using _screen = await render(createElement(SnapShotCoordinator));

    sideInput.focus();
    await act(async () => receive?.({ type: "requested", id: capture.id }));

    unregisterSide();
    sideRegistered = false;
    sideContainer.remove();

    await act(async () => {
      pending = true;
      receive?.({ type: "ready", id: capture.id });
    });
    await vi.waitFor(() => expect(acknowledgeSnapShot).toHaveBeenCalledWith(capture.id));

    expect(store.getComposerDraft(mainThread)?.images.map(({ name }) => name) ?? []).toEqual([
      "fallback.png",
    ]);
    expect(store.getComposerDraft(sideThread)?.images ?? []).toHaveLength(0);
    expect(mainFocus).toHaveBeenCalledTimes(1);
    expect(sideFocus).not.toHaveBeenCalled();
  });

  it("remembers the route's project without starting SnapShot while it is off", async () => {
    using _env = setup();
    using _settings = { [Symbol.dispose]: __resetClientSettingsPersistenceForTests };
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, snapShotEnabled: false });
    const projectRef = scopeProjectRef(environmentId, ProjectId.make("remembered-project"));
    const draftId = DraftId.make("remembered-draft");
    useComposerDraftStore.getState().setProjectDraftThreadId(projectRef, draftId);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "draft", draftId });

    await using _screen = await render(createElement(SnapShotCoordinator));

    expect(JSON.parse(localStorage.getItem(LAST_USED_PROJECT_STORAGE_KEY) ?? "null")).toBe(
      `${environmentId}:remembered-project`,
    );
    expect(useHandleNewThread).not.toHaveBeenCalled();
  });

  it("sends a capture to the conversation shown before SnapShot was turned on", async () => {
    using _env = setup();
    using _settings = { [Symbol.dispose]: __resetClientSettingsPersistenceForTests };
    const settings = {
      ...DEFAULT_CLIENT_SETTINGS,
      snapShotAnimations: false,
      snapShotPlaySound: false,
    };
    __setClientSettingsForTests({ ...settings, snapShotEnabled: false });
    const projectRef = scopeProjectRef(environmentId, ProjectId.make("earlier-project"));
    const draftId = DraftId.make("earlier-draft");
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId);
    const handleNewThread = vi.fn(async () => null);
    vi.mocked(useHandleNewThread).mockImplementation(() => ({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: projectRef,
      defaultProjectFallbackReady: true,
      handleNewThread,
      routeDraftId: null,
      routeThreadRef: null,
    }));
    let routeIsDraft = true;
    vi.mocked(useThreadRouteTarget).mockImplementation(() =>
      routeIsDraft ? { kind: "draft", draftId } : null,
    );
    const capture = {
      id: "12345678-1234-1234-1234-123456789abd" as DesktopSnapShotId,
      name: "earlier.png",
      dataUrl:
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGP4/x8AAwAB//wl3FEAAAAASUVORK5CYII=",
      mimeType: "image/png" as const,
      sizeBytes: 68,
      source: { kind: "snap-shot" as const, capturedAt: "2026-09-01T00:00:00.000Z" },
    };
    let pending = false;
    let receive: ((event: DesktopSnapShotEvent) => void) | undefined;
    using _bridge = stubGlobal("desktopBridge", {
      onSnapShotEvent: (listener: (event: DesktopSnapShotEvent) => void) => {
        receive = listener;
        return () => {
          receive = undefined;
        };
      },
      listPendingSnapShots: async () => (pending ? [capture] : []),
      readSnapShot: async () => capture,
      acknowledgeSnapShot: async () => {
        pending = false;
      },
    });
    await using screen = await render(createElement(SnapShotCoordinator));
    routeIsDraft = false;
    await screen.rerender(createElement(SnapShotCoordinator));
    __setClientSettingsForTests({ ...settings, snapShotEnabled: true });
    await screen.rerender(createElement(SnapShotCoordinator));
    await act(async () => {
      pending = true;
      receive?.({ type: "ready", id: capture.id });
    });

    await vi.waitFor(() =>
      expect(store.getComposerDraft(draftId)?.images.map(({ name }) => name) ?? []).toEqual([
        "earlier.png",
      ]),
    );
    expect(handleNewThread).not.toHaveBeenCalled();
  });

  it("drops its bridge subscription, window listeners and animations when SnapShot is turned off", async () => {
    using _env = setup();
    using _settings = { [Symbol.dispose]: __resetClientSettingsPersistenceForTests };
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, snapShotEnabled: true });
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: null,
      defaultProjectFallbackReady: true,
      handleNewThread: async () => null,
      routeDraftId: null,
      routeThreadRef: null,
    });
    const unsubscribe = vi.fn();
    using _bridge = stubGlobal("desktopBridge", {
      onSnapShotEvent: () => unsubscribe,
      listPendingSnapShots: async () => [],
      dismissSnapShotAnimation: async () => undefined,
    });
    const removeListener = vi.spyOn(window, "removeEventListener");
    await using screen = await render(createElement(SnapShotCoordinator));
    beginSnapShotAnimation("in-flight", scopeThreadRef(environmentId, ThreadId.make("shown")));

    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, snapShotEnabled: false });
    await screen.rerender(createElement(SnapShotCoordinator));

    expect(unsubscribe).toHaveBeenCalled();
    expect(removeListener.mock.calls.map(([type]) => type)).toEqual(
      expect.arrayContaining(["blur", "focus"]),
    );
    expect(getPendingSnapShotAnimations()).toHaveLength(0);
  });

  it("dismisses the desktop overlay even when the capture animation is not pending", async () => {
    using _env = setup();
    const dismissSnapShotAnimationBridge = vi.fn(async () => undefined);
    using _bridge = stubGlobal("desktopBridge", {
      dismissSnapShotAnimation: dismissSnapShotAnimationBridge,
    });

    await dismissSnapShotAnimation("never-begun");
    beginSnapShotAnimation(
      "finished-on-error",
      scopeThreadRef(environmentId, ThreadId.make("err")),
    );
    finishSnapShotAnimation("finished-on-error");
    await dismissSnapShotAnimation("finished-on-error");

    expect(dismissSnapShotAnimationBridge.mock.calls).toEqual([
      ["never-begun"],
      ["finished-on-error"],
    ]);
  });
});
