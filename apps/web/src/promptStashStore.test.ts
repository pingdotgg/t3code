import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { removeLocalStorageItem } from "./hooks/useLocalStorage";
import { createMemoryStorage } from "./lib/storage";

import {
  PROMPT_STASH_STORAGE_KEY,
  MAX_STASH_ENTRY_ATTACHMENT_CHARS,
  partitionStashAttachments,
  usePromptStashStore,
  writePromptStashStorageForTest,
  type PromptStashEntry,
} from "./promptStashStore";

function makeEntry(input: {
  id: string;
  prompt?: string;
  attachmentChars?: number;
}): PromptStashEntry {
  return {
    id: input.id,
    createdAt: "2026-07-24T12:00:00.000Z",
    prompt: input.prompt ?? `prompt ${input.id}`,
    attachments:
      input.attachmentChars !== undefined
        ? [
            {
              id: `${input.id}-img`,
              name: "shot.png",
              mimeType: "image/png",
              sizeBytes: input.attachmentChars,
              dataUrl: "x".repeat(input.attachmentChars),
            },
          ]
        : [],
    droppedImageNames: [],
  };
}

// Stands in for BroadcastChannel between store instances that share one test process.
class TabChannel {
  static readonly open = new Set<TabChannel>();
  readonly listeners: Array<(event: { data: unknown }) => void> = [];
  constructor() {
    TabChannel.open.add(this);
  }
  addEventListener(_type: string, listener: (event: { data: unknown }) => void) {
    this.listeners.push(listener);
  }
  postMessage(data: unknown) {
    for (const channel of TabChannel.open) {
      if (channel !== this) for (const listener of channel.listeners) listener({ data });
    }
  }
}

function resetPromptStashStore() {
  usePromptStashStore.setState({ entries: [] });
  writePromptStashStorageForTest("");
  removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
}

describe("partitionStashAttachments", () => {
  it("keeps attachments within the budget and reports dropped names in order", () => {
    const small = {
      id: "a",
      name: "small.png",
      mimeType: "image/png",
      sizeBytes: 10,
      dataUrl: "x".repeat(10),
    };
    const huge = {
      id: "b",
      name: "huge.png",
      mimeType: "image/png",
      sizeBytes: MAX_STASH_ENTRY_ATTACHMENT_CHARS,
      dataUrl: "x".repeat(MAX_STASH_ENTRY_ATTACHMENT_CHARS),
    };
    const alsoSmall = {
      id: "c",
      name: "also-small.png",
      mimeType: "image/png",
      sizeBytes: 10,
      dataUrl: "x".repeat(10),
    };
    const { kept, droppedNames } = partitionStashAttachments([small, huge, alsoSmall]);
    expect(kept.map((attachment) => attachment.id)).toEqual(["a", "c"]);
    expect(droppedNames).toEqual(["huge.png"]);
  });
});

describe("promptStashStore", () => {
  beforeEach(() => {
    resetPromptStashStore();
  });

  afterEach(() => {
    resetPromptStashStore();
  });

  // regression: #4787 stashed prompts were lost when switching providers
  it("distinguishes a memory-only write (written, not durable) from a failed one", () => {
    const store = usePromptStashStore.getState();
    const result = store.stashEntry(makeEntry({ id: "memory-only" }));
    expect(result.written).toBe(true);
    expect(result.durable).toBe(false);
    expect(usePromptStashStore.getState().entries.map((entry) => entry.id)).toEqual([
      "memory-only",
    ]);
  });

  it("takeEntry returns images and drop metadata finalized after a menu snapshot", () => {
    const store = usePromptStashStore.getState();
    const kept = "![shot.png](t3-context://v1/image/image_img-finalized)";
    const dropped = "![shot.png](t3-context://v1/image/image_img-dropped)";
    const unreadable = "![unreadable.png](t3-context://v1/image/image_img-unreadable)";
    store.stashEntry({
      ...makeEntry({
        id: "pending-restore",
        prompt: `Compare ${kept} ${dropped} ${unreadable} here`,
      }),
      pendingImageCount: 3,
    });
    const menuSnapshot = usePromptStashStore.getState().entries[0];
    expect(menuSnapshot?.attachments).toEqual([]);
    store.stashEntry(makeEntry({ id: "stashed-while-encoding" }));
    expect(
      usePromptStashStore.getState().entries.find((entry) => entry.id === "pending-restore")
        ?.pendingImageCount,
    ).toBe(3);

    store.finalizeEntryImages("pending-restore", {
      sourceImageIds: ["img-finalized", "img-dropped", "img-unreadable"],
      attachments: [
        {
          id: "img-finalized",
          name: "shot.png",
          mimeType: "image/png",
          sizeBytes: 12,
          dataUrl: "data:image/png;base64,BBBB",
        },
      ],
      droppedImageNames: ["shot.png"],
      unreadableImageNames: ["unreadable.png"],
    });

    const { entry: taken } = store.takeEntry("pending-restore");
    expect(taken).not.toBe(menuSnapshot);
    expect(taken).toMatchObject({
      prompt: `Compare ${kept} here`,
      attachments: [
        {
          id: "img-finalized",
          name: "shot.png",
        },
      ],
      droppedImageNames: ["shot.png"],
      unreadableImageNames: ["unreadable.png"],
      pendingImageCount: 0,
    });
  });

  // regression: #35010 stashing in one tab erased what another tab stashed after it loaded
  it("keeps an entry another tab stashed after this tab loaded", async () => {
    const sharedStorage = createMemoryStorage();
    vi.stubGlobal("localStorage", sharedStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.resetModules();
    try {
      const thisTab = await import("./promptStashStore");
      sharedStorage.setItem(
        PROMPT_STASH_STORAGE_KEY,
        JSON.stringify({ version: 2, state: { entries: [makeEntry({ id: "other-tab" })] } }),
      );
      window.dispatchEvent(Object.assign(new Event("storage"), { key: PROMPT_STASH_STORAGE_KEY }));

      thisTab.usePromptStashStore.getState().stashEntry(makeEntry({ id: "this-tab" }));

      const saved = JSON.parse(sharedStorage.getItem(PROMPT_STASH_STORAGE_KEY) as string);
      expect(saved.state.entries.map((entry: PromptStashEntry) => entry.id)).toEqual([
        "this-tab",
        "other-tab",
      ]);

      thisTab.usePromptStashStore.getState().stashEntry({
        ...makeEntry({ id: "encoding-image" }),
        pendingImageCount: 1,
      });
      vi.resetModules();
      const secondTab = await import("./promptStashStore");
      const finalized = makeEntry({ id: "encoding-image", attachmentChars: 12 }).attachments;
      thisTab.usePromptStashStore.getState().finalizeEntryImages("encoding-image", {
        sourceImageIds: finalized.map((image) => image.id),
        attachments: finalized,
        droppedImageNames: [],
        unreadableImageNames: [],
      });
      secondTab.usePromptStashStore.getState().stashEntry(makeEntry({ id: "second-tab-new" }));
      const afterFinalization = JSON.parse(
        sharedStorage.getItem(PROMPT_STASH_STORAGE_KEY) as string,
      );
      expect(
        afterFinalization.state.entries.find(
          (entry: PromptStashEntry) => entry.id === "encoding-image",
        )?.attachments,
      ).toEqual(finalized);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("drops entries another tab cleared from storage but keeps them when storage cannot be read", async () => {
    const sharedStorage = createMemoryStorage();
    vi.stubGlobal("localStorage", sharedStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.resetModules();
    try {
      const thisTab = await import("./promptStashStore");
      thisTab.usePromptStashStore.getState().stashEntry(makeEntry({ id: "kept" }));
      const getItem = vi.spyOn(sharedStorage, "getItem").mockImplementation(() => {
        throw new DOMException("denied", "SecurityError");
      });
      window.dispatchEvent(Object.assign(new Event("storage"), { key: PROMPT_STASH_STORAGE_KEY }));
      expect(thisTab.usePromptStashStore.getState().entries.map((entry) => entry.id)).toEqual([
        "kept",
      ]);
      getItem.mockRestore();

      sharedStorage.removeItem(PROMPT_STASH_STORAGE_KEY);
      window.dispatchEvent(Object.assign(new Event("storage"), { key: null }));
      expect(thisTab.usePromptStashStore.getState().entries).toEqual([]);

      thisTab.usePromptStashStore.getState().stashEntry(makeEntry({ id: "new" }));
      const saved = JSON.parse(sharedStorage.getItem(PROMPT_STASH_STORAGE_KEY) as string);
      expect(saved.state.entries.map((entry: PromptStashEntry) => entry.id)).toEqual(["new"]);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  // regression: #56725 another open tab marked a still-encoding image as lost
  // Plain-HTTP LAN origins have no Web Locks; tabs there ask each other over a channel.
  it.each(["Web Locks", "no Web Locks"])(
    "keeps another open tab's image pending while it is still being saved (%s)",
    async (mode) => {
      const sharedStorage = createMemoryStorage();
      const locks = navigator.locks;
      vi.stubGlobal("localStorage", sharedStorage);
      vi.stubGlobal("window", new EventTarget());
      if (mode === "no Web Locks") {
        vi.stubGlobal("navigator", {});
        vi.stubGlobal("BroadcastChannel", TabChannel);
      }
      vi.useFakeTimers();
      vi.resetModules();
      // Long enough for a tab without locks to ask and hear nothing back.
      const encoderStopped = async (entryId: string) => {
        vi.advanceTimersByTime(2_000);
        if (mode === "Web Locks") {
          await locks.request(`${PROMPT_STASH_STORAGE_KEY}:encoding:${entryId}`, () => {});
        }
      };
      try {
        const tabA = await import("./promptStashStore");
        vi.resetModules();
        const tabB = await import("./promptStashStore");
        const seenOnLoad = async () => {
          vi.resetModules();
          const tab = await import("./promptStashStore");
          return tab.usePromptStashStore.getState().entries[0];
        };

        tabA.usePromptStashStore.getState().stashEntry({
          ...makeEntry({
            id: "encoding-image",
            prompt:
              "Check this screenshot ![shot.png](t3-context://v1/image/image_encoding-image-img)",
          }),
          pendingImageCount: 1,
        });
        window.dispatchEvent(
          Object.assign(new Event("storage"), { key: PROMPT_STASH_STORAGE_KEY }),
        );

        const seenByB = tabB.usePromptStashStore
          .getState()
          .entries.find((entry) => entry.id === "encoding-image");
        expect(seenByB?.pendingImageCount).toBe(1);
        expect(seenByB?.unreadableImageNames ?? []).toEqual([]);
        expect((await seenOnLoad())?.pendingImageCount).toBe(1);
        vi.advanceTimersByTime(5_000);
        expect(tabB.usePromptStashStore.getState().entries[0]?.pendingImageCount).toBe(1);

        const finalized = makeEntry({ id: "encoding-image", attachmentChars: 12 }).attachments;
        tabA.usePromptStashStore.getState().finalizeEntryImages("encoding-image", {
          sourceImageIds: finalized.map((image) => image.id),
          attachments: finalized,
          droppedImageNames: [],
          unreadableImageNames: [],
        });
        window.dispatchEvent(
          Object.assign(new Event("storage"), { key: PROMPT_STASH_STORAGE_KEY }),
        );
        expect(tabB.usePromptStashStore.getState().takeEntry("encoding-image").entry).toMatchObject(
          {
            attachments: finalized,
            pendingImageCount: 0,
          },
        );

        // Storage rejected the image: the save is over, so the other tab must not wait on it.
        tabA.usePromptStashStore.getState().stashEntry({
          ...makeEntry({ id: "rejected-image" }),
          pendingImageCount: 1,
        });
        window.dispatchEvent(
          Object.assign(new Event("storage"), { key: PROMPT_STASH_STORAGE_KEY }),
        );
        expect(tabB.usePromptStashStore.getState().entries[0]?.pendingImageCount).toBe(1);
        const quota = vi.spyOn(sharedStorage, "setItem").mockImplementation(() => {
          throw new DOMException("full", "QuotaExceededError");
        });
        const logged = vi.spyOn(console, "error").mockImplementation(() => {});
        tabA.usePromptStashStore.getState().finalizeEntryImages("rejected-image", {
          sourceImageIds: finalized.map((image) => image.id),
          attachments: finalized,
          droppedImageNames: [],
          unreadableImageNames: [],
        });
        quota.mockRestore();
        logged.mockRestore();
        await encoderStopped("rejected-image");
        expect(tabB.usePromptStashStore.getState().entries[0]?.pendingImageCount).toBe(0);
        expect(tabA.usePromptStashStore.getState().entries[0]?.attachments).toEqual(finalized);

        // A tab that closed mid-save cannot answer, so its image is reported lost, not saving.
        sharedStorage.setItem(
          PROMPT_STASH_STORAGE_KEY,
          JSON.stringify({
            version: 2,
            state: { entries: [{ ...makeEntry({ id: "closed-tab" }), pendingImageCount: 1 }] },
          }),
        );
        window.dispatchEvent(
          Object.assign(new Event("storage"), { key: PROMPT_STASH_STORAGE_KEY }),
        );
        await encoderStopped("closed-tab");
        expect(tabB.usePromptStashStore.getState().entries[0]).toMatchObject({
          pendingImageCount: 0,
          unreadableImageNames: ["image 1 (not saved before reload)"],
        });
      } finally {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.resetModules();
      }
    },
  );

  it("drops inline image references when a pending image is lost across reload", async () => {
    vi.stubGlobal("localStorage", createMemoryStorage());
    vi.stubGlobal("window", new EventTarget());
    vi.resetModules();
    try {
      const beforeReload = await import("./promptStashStore");
      beforeReload.usePromptStashStore.getState().stashEntry({
        ...makeEntry({
          id: "pending-image",
          prompt:
            "Compare ![shot.png](t3-context://v1/image/image_img-1) with [Terminal 1](t3-context://v1/terminal/ctx-1) here",
        }),
        pendingImageCount: 1,
      });
      vi.resetModules();
      const afterReload = await import("./promptStashStore");
      // Reloading frees the old page's lock; the new page then sees the encoder is gone.
      const lockName = `${PROMPT_STASH_STORAGE_KEY}:encoding:pending-image`;
      await navigator.locks.request(lockName, { steal: true }, () => {});
      await navigator.locks.request(lockName, () => {});
      const { entry } = afterReload.usePromptStashStore.getState().takeEntry("pending-image");
      expect(entry?.pendingImageCount).toBe(0);
      expect(entry?.prompt).toBe("Compare with [Terminal 1](t3-context://v1/terminal/ctx-1) here");
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});

describe("prompt stash context records", () => {
  it("restores the records behind a persisted prompt's chips", () => {
    const records = [
      {
        version: 1 as const,
        contextId: "ctx-1" as never,
        kind: "terminal" as const,
        label: "Terminal 1 line 4",
        terminalId: "default",
        terminalLabel: "Terminal 1",
        lineStart: 4,
        lineEnd: 4,
        text: "boom",
      },
    ];
    writePromptStashStorageForTest(
      JSON.stringify({
        version: 2,
        state: {
          entries: [
            {
              id: "entry-records",
              createdAt: "2026-01-01T00:00:00.000Z",
              prompt: "see [Terminal 1 line 4](t3-context://v1/terminal/ctx-1)",
              attachments: [],
              droppedImageNames: [],
              records,
            },
          ],
        },
      }),
    );
    const taken = usePromptStashStore.getState().takeEntry("entry-records");
    expect(taken.entry?.records).toEqual(records);
  });
});
