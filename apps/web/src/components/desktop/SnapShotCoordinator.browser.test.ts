import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { type DesktopBridge, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { hydrateImagesFromPersisted, useComposerDraftStore } from "../../composerDraftStore";
import {
  questionAttachmentDraftId,
  trackOpenQuestionAttachmentDraft,
} from "../../questionAttachments";
import {
  deliverSnapShot,
  resolveSnapShotAttachmentTarget,
  resolveSnapShotDeliveryTarget,
} from "./SnapShotCoordinator";
import {
  beginSnapShotAnimation,
  dismissAllSnapShotAnimations,
  getPendingSnapShotAnimations,
  scheduleSnapShotAnimationDestination,
} from "../../lib/snapShotAnimation";

vi.mock(import("../../hooks/useSettings"), { spy: true });
vi.mock(import("../../hooks/useHandleNewThread"), { spy: true });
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
    sizeBytes: 3,
    dataUrl: "data:image/png;base64,AQID",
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
  it.each([false])(
    "retains a capture on quota failure and retries without duplicates (staged: %s)",
    async (staged) => {
      using _env = setup();
      const target = scopeThreadRef(environmentId, ThreadId.make("quota-thread"));
      const capture = {
        id: "12345678-1234-1234-1234-123456789abc",
        name: "window.png",
        mimeType: "image/png" as const,
        sizeBytes: 3,
        dataUrl: "data:image/png;base64,AQID",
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

  it("acknowledges a retried capture without overwriting a saved edit", async () => {
    using _env = setup();
    const target = scopeThreadRef(environmentId, ThreadId.make("edited-retry-thread"));
    const capture = {
      id: "12345678-1234-1234-1234-123456789def",
      name: "window.png",
      mimeType: "image/png" as const,
      sizeBytes: 3,
      dataUrl: "data:image/png;base64,AQID",
      source: {
        kind: "snap-shot" as const,
        capturedAt: "2026-09-01T00:00:00.000Z",
        appName: "Editor",
        windowTitle: "main.ts",
      },
    };
    const acknowledgeSnapShot = vi
      .fn<DesktopBridge["acknowledgeSnapShot"]>()
      .mockRejectedValueOnce(new Error("ack interrupted"))
      .mockResolvedValueOnce(undefined);
    const bridge = {
      readSnapShot: async () => capture,
      acknowledgeSnapShot,
    } as unknown as DesktopBridge;

    await expect(deliverSnapShot(bridge, capture, () => target)).rejects.toThrow("ack interrupted");

    const store = useComposerDraftStore.getState();
    const editedFile = new File([new Uint8Array([9, 8, 7, 6])], "window.png", {
      type: "image/png",
    });
    const editedPersisted = {
      ...capture,
      sizeBytes: editedFile.size,
      dataUrl: "data:image/png;base64,CQgHBg==",
    };
    expect(
      store.replaceImageFile(target, capture.id, editedFile, { persisted: editedPersisted }),
    ).toBe(true);

    await deliverSnapShot(bridge, capture, () => target);

    expect(acknowledgeSnapShot).toHaveBeenCalledTimes(2);
    const draft = useComposerDraftStore.getState().getComposerDraft(target);
    expect(draft?.images).toHaveLength(1);
    expect(draft?.images[0]?.file).toBe(editedFile);
    expect(draft?.persistedAttachments).toEqual([editedPersisted]);
  });

  it("keeps a saved screenshot edit in memory and durable storage when a retried delivery hits a failed storage read", async () => {
    using _env = setup();
    const target = scopeThreadRef(environmentId, ThreadId.make("edited-retry-read-fail-thread"));
    const capture = {
      id: "12345678-1234-1234-1234-123456789abc",
      name: "window.png",
      mimeType: "image/png" as const,
      sizeBytes: 3,
      dataUrl: "data:image/png;base64,AQID",
      source: {
        kind: "snap-shot" as const,
        capturedAt: "2026-09-01T00:00:00.000Z",
        appName: "Editor",
        windowTitle: "main.ts",
      },
    };
    const acknowledgeSnapShot = vi
      .fn<DesktopBridge["acknowledgeSnapShot"]>()
      .mockRejectedValueOnce(new Error("ack interrupted"))
      .mockResolvedValueOnce(undefined);
    const bridge = {
      readSnapShot: async () => capture,
      acknowledgeSnapShot,
    } as unknown as DesktopBridge;

    // 1. Capture saves to the draft, but acknowledgment is interrupted.
    await expect(deliverSnapShot(bridge, capture, () => target)).rejects.toThrow("ack interrupted");

    // 2. User edits the saved screenshot successfully.
    const store = useComposerDraftStore.getState();
    const editedFile = new File([new Uint8Array([9, 8, 7, 6])], "window.png", {
      type: "image/png",
    });
    const editedPersisted = {
      ...capture,
      sizeBytes: editedFile.size,
      dataUrl: "data:image/png;base64,CQgHBg==",
    };
    expect(
      store.replaceImageFile(target, capture.id, editedFile, { persisted: editedPersisted }),
    ).toBe(true);

    // 3. Retry delivery while one durable storage read fails.
    const originalGetItem = storage.getItem;
    let remainingReadFailures = 1;
    storage.getItem = (key: string) => {
      if (remainingReadFailures > 0) {
        remainingReadFailures -= 1;
        throw new DOMException("Storage read denied", "SecurityError");
      }
      return originalGetItem(key);
    };
    try {
      await deliverSnapShot(bridge, capture, () => target);
    } finally {
      storage.getItem = originalGetItem;
    }

    expect(acknowledgeSnapShot).toHaveBeenCalledTimes(2);
    const draft = useComposerDraftStore.getState().getComposerDraft(target);
    expect(draft?.images).toHaveLength(1);
    expect(draft?.images[0]?.file).toBe(editedFile);
    expect(draft?.persistedAttachments).toEqual([editedPersisted]);
    expect(draft?.nonPersistedImageIds).toEqual([]);
    const persistedRaw = storage.getItem("t3code:composer-drafts:v1");
    expect(persistedRaw).not.toBeNull();
    expect(persistedRaw).toContain(editedPersisted.dataUrl);
  });
});

describe("snapshot destination ownership", () => {
  it.each(["unmount"])("keeps the original environment and thread after %s", async (reason) => {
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
  });
});
