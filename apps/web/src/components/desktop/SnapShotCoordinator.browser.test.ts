import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type DesktopBridge,
  type DesktopSnapShotEvent,
  type DesktopSnapShotId,
  EnvironmentId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { createElement } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render, stubGlobal } from "../../../test/render";
import {
  COMPOSER_DRAFT_STORAGE_KEY,
  DraftId,
  hydrateImagesFromPersisted,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { LAST_USED_PROJECT_STORAGE_KEY, useHandleNewThread } from "../../hooks/useHandleNewThread";
import { useThreadRouteTarget } from "../../hooks/useThreadRouteTarget";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
} from "../../hooks/useSettings";
import * as imageCompression from "../../lib/imageCompression";
import {
  questionAttachmentDraftId,
  trackOpenQuestionAttachmentDraft,
} from "../../questionAttachments";
import {
  beginSnapShotAnimationWhenReady,
  deliverSnapShot,
  dismissFailedSnapShot,
  resolveExistingSnapShotTarget,
  resolveSnapShotAttachmentTarget,
  resolveSnapShotDeliveryTarget,
  SnapShotCoordinator,
} from "./SnapShotCoordinator";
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
const projectRef = scopeProjectRef(environmentId, ProjectId.make("snap-shot-project"));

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

describe("window capture failures", () => {
  it("does not resurrect a failed capture when its draft becomes ready later", async () => {
    using _env = setup();
    const target = DraftId.make("snap-shot-draft");
    let resolveTarget: ((target: DraftId) => void) | undefined;
    const targetReady = new Promise<DraftId>((resolve) => {
      resolveTarget = resolve;
    });
    const pendingStarts = new Set<string>();
    const soundedIds = new Set(["older", "newer"]);
    const olderStart = beginSnapShotAnimationWhenReady("older", targetReady, pendingStarts);
    await beginSnapShotAnimationWhenReady("newer", Promise.resolve(target), pendingStarts);

    dismissFailedSnapShot("older", soundedIds, pendingStarts);
    resolveTarget?.(target);
    await olderStart;

    expect(getPendingSnapShotAnimations().map(({ id }) => id)).toEqual(["newer"]);
    expect(soundedIds).toEqual(new Set(["newer"]));
    expect(pendingStarts.size).toBe(0);
  });
});

describe("window capture target resolution", () => {
  it("follows a draft to its promoted server thread", () => {
    using _env = setup();
    const draftId = DraftId.make("snap-shot-draft");
    const promotedRef = scopeThreadRef(environmentId, ThreadId.make("snap-shot-promoted-thread"));
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, {
      threadId: ThreadId.make("snap-shot-draft-thread"),
    });
    store.markDraftThreadPromoting(draftId, promotedRef);

    expect(resolveExistingSnapShotTarget(draftId, null)).toEqual(promotedRef);
  });
});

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

  it("falls back to the thread when a newer question replaces the pinned one during compression", async () => {
    using _env = setup();
    const pins = new Map();
    const untrackFirst = trackOpenQuestionAttachmentDraft(threadRef, request);
    let untrackSecond = () => {};
    const compression = vi
      .spyOn(imageCompression, "compressImageToByteLimit")
      .mockImplementationOnce(async (file) => {
        untrackSecond = trackOpenQuestionAttachmentDraft(threadRef, {
          ...request,
          draftId: second,
        });
        untrackFirst();
        return { ok: true, file, recompressed: false };
      });
    try {
      const { bridge, acknowledgeSnapShot } = makeBridge();
      const resolveTarget = () => resolveSnapShotAttachmentTarget(pins, capture.id, threadRef);
      expect(resolveTarget()).toBe(first);
      await deliverSnapShot(bridge, capture, resolveTarget);
      const store = useComposerDraftStore.getState();
      expect(store.getComposerDraft(first)?.images ?? []).toHaveLength(0);
      expect(store.getComposerDraft(second)?.images ?? []).toHaveLength(0);
      expect(store.getComposerDraft(threadRef)?.images.map(({ id }) => id)).toEqual([capture.id]);
      expect(acknowledgeSnapShot).toHaveBeenCalledExactlyOnceWith(capture.id);
    } finally {
      compression.mockRestore();
      untrackFirst();
      untrackSecond();
    }
  });

  it("keeps a capture pinned before any question off a question that opens during the read", async () => {
    using _env = setup();
    const pins = new Map();
    const resolveTarget = () => resolveSnapShotAttachmentTarget(pins, capture.id, threadRef);
    // The drain pins a capture it never saw requested before reading it.
    expect(resolveTarget()).toEqual(threadRef);
    let untrack = () => {};
    const { bridge, acknowledgeSnapShot } = makeBridge(async () => {
      untrack = trackOpenQuestionAttachmentDraft(threadRef, request);
      return capture;
    });
    try {
      await deliverSnapShot(bridge, capture, resolveTarget);
      const store = useComposerDraftStore.getState();
      expect(store.getComposerDraft(first)?.images ?? []).toHaveLength(0);
      expect(store.getComposerDraft(threadRef)?.images.map(({ id }) => id)).toEqual([capture.id]);
      expect(acknowledgeSnapShot).toHaveBeenCalledExactlyOnceWith(capture.id);
    } finally {
      untrack();
    }
  });
});

describe("durable snapshot delivery", () => {
  it.each([false, true])(
    "retains a capture on quota failure and retries without duplicates (staged: %s)",
    async (staged) => {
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
        if (staged) {
          const store = useComposerDraftStore.getState();
          store.addImage(target, {
            type: "image",
            ...capture,
            previewUrl: capture.dataUrl,
            file: new File([new Uint8Array([1, 2, 3])], capture.name, { type: capture.mimeType }),
          });
          void store.syncPersistedAttachments(target, [capture]);
        }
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
    },
  );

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
  it.each(["unmount", "blur", "disabled animations"])(
    "keeps the original environment and thread after %s",
    async (reason) => {
      using _env = setup();
      const original = scopeThreadRef(environmentId, ThreadId.make("original"));
      const next = scopeThreadRef(EnvironmentId.make("another-environment"), ThreadId.make("next"));
      const targets = new Map<string, Promise<typeof original | null>>();
      let current = original;
      const resolveTarget = async () => current;
      const requested = resolveSnapShotDeliveryTarget(targets, "capture", resolveTarget);
      if (reason !== "disabled animations") {
        beginSnapShotAnimation("capture", original);
        if (reason === "unmount") {
          const unmount = scheduleSnapShotAnimationDestination("capture", () => undefined);
          unmount();
        } else dismissAllSnapShotAnimations();
      }
      current = next;
      await requested;
      expect(getPendingSnapShotAnimations()).toHaveLength(0);
      expect(await resolveSnapShotDeliveryTarget(targets, "capture", resolveTarget)).toEqual(
        original,
      );
      expect(await resolveSnapShotDeliveryTarget(targets, "later-capture", resolveTarget)).toEqual(
        next,
      );
    },
  );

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
