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

function resetPromptStashStore() {
  usePromptStashStore.setState({ entries: [] });
  writePromptStashStorageForTest("");
  removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
}

// Each imported store module is one tab; closing its channel is that tab going away.
function stubTabChannels() {
  const channels: BroadcastChannel[] = [];
  let onAnswer = () => {};
  vi.stubGlobal(
    "BroadcastChannel",
    class extends BroadcastChannel {
      constructor(name: string) {
        super(name);
        channels.push(this);
      }
      override addEventListener(type: string, listener: EventListener) {
        super.addEventListener(type, (event) => {
          listener(event);
          if (event instanceof MessageEvent && event.data.encoding) onAnswer();
        });
      }
    },
  );
  return {
    close: (tab: number) => channels[tab]?.close(),
    /** Resolves once a waiting tab has handled the saving tab's next answer. */
    nextAnswer: () => new Promise<void>((resolve) => (onAnswer = resolve)),
  };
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

  it("waits for images another tab is saving and restores the text once that tab gives up", async () => {
    const sharedStorage = createMemoryStorage();
    vi.stubGlobal("localStorage", sharedStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.resetModules();
    using _consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { usePromptStashStore: observer } = await import("./promptStashStore");
      vi.resetModules();
      const { usePromptStashStore: writer } = await import("./promptStashStore");
      const observed = (id: string, store = observer) => {
        window.dispatchEvent(
          Object.assign(new Event("storage"), { key: PROMPT_STASH_STORAGE_KEY }),
        );
        return store.getState().entries.find((entry) => entry.id === id);
      };
      const stashPending = (id: string) => {
        const prompt = `Explain ![shot.png](t3-context://v1/image/image_${id}-img) this`;
        writer.getState().stashEntry({ ...makeEntry({ id, prompt }), pendingImageCount: 1 });
        return prompt;
      };
      const finalize = (id: string, attachmentChars: number) => {
        const { attachments } = makeEntry({ id, attachmentChars });
        writer.getState().finalizeEntryImages(id, {
          sourceImageIds: attachments.map((image) => image.id),
          attachments,
          droppedImageNames: [],
          unreadableImageNames: [],
        });
        return attachments;
      };

      const prompt = stashPending("saving");
      expect(observed("saving")).toMatchObject({ pendingImageCount: 1, prompt });
      vi.resetModules();
      const { usePromptStashStore: openedMidSave } = await import("./promptStashStore");
      expect(observed("saving", openedMidSave)).toMatchObject({ pendingImageCount: 1, prompt });
      const attachments = finalize("saving", 12);
      expect(observed("saving")).toMatchObject({ pendingImageCount: 0, prompt, attachments });
      expect(observed("saving", openedMidSave)).toMatchObject({ pendingImageCount: 0, prompt });

      // Storage rejects both finalized images, so the stored counts stay pending forever.
      stashPending("rejected-large");
      stashPending("rejected-small");
      expect(observed("rejected-large")?.pendingImageCount).toBe(1);
      expect(observed("rejected-small")?.pendingImageCount).toBe(1);
      vi.spyOn(sharedStorage, "setItem").mockImplementation(() => {
        throw new DOMException("full", "QuotaExceededError");
      });
      const restorable = new Promise<void>((resolve) => {
        observer.subscribe(({ entries }) => {
          if (entries.every((entry) => !entry.pendingImageCount)) resolve();
        });
      });
      finalize("rejected-large", 2_000);
      finalize("rejected-small", 12);
      await restorable;
      expect(observer.getState().entries.map((entry) => entry.prompt)).toEqual([
        "Explain this",
        "Explain this",
        prompt,
      ]);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("waits for a saving tab on an origin without Web Locks until it stops answering", async () => {
    vi.stubGlobal("localStorage", createMemoryStorage());
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal("navigator", {});
    const tabs = stubTabChannels();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.resetModules();
    try {
      const { usePromptStashStore: observer } = await import("./promptStashStore");
      vi.resetModules();
      const { usePromptStashStore: writer } = await import("./promptStashStore");
      const prompt = "Explain ![shot.png](t3-context://v1/image/image_img-1) this";
      writer
        .getState()
        .stashEntry({ ...makeEntry({ id: "saving", prompt }), pendingImageCount: 1 });

      const stillSaving = async (answered: Promise<void>) => {
        await answered;
        vi.advanceTimersByTime(2_000);
        expect(observer.getState().entries[0]).toMatchObject({ pendingImageCount: 1, prompt });
      };
      const firstAnswer = tabs.nextAnswer();
      window.dispatchEvent(Object.assign(new Event("storage"), { key: PROMPT_STASH_STORAGE_KEY }));
      await stillSaving(firstAnswer);
      // The timeout asked again; a writer that keeps answering keeps the entry pending.
      await stillSaving(tabs.nextAnswer());

      tabs.close(1);
      vi.advanceTimersByTime(2_000);
      await Promise.resolve();
      expect(observer.getState().entries[0]).toMatchObject({
        pendingImageCount: 0,
        prompt: "Explain this",
      });
    } finally {
      tabs.close(0);
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("drops inline image references when a pending image is lost across reload", async () => {
    vi.stubGlobal("localStorage", createMemoryStorage());
    vi.stubGlobal("window", new EventTarget());
    // The pre-reload module cannot drop a Web Lock in-process, but its channel can be closed.
    vi.stubGlobal("navigator", {});
    const tabs = stubTabChannels();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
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
      tabs.close(0);
      vi.resetModules();
      const afterReload = await import("./promptStashStore");
      vi.advanceTimersByTime(2_000);
      await Promise.resolve();
      const { entry } = afterReload.usePromptStashStore.getState().takeEntry("pending-image");
      expect(entry?.pendingImageCount).toBe(0);
      expect(entry?.prompt).toBe("Compare with [Terminal 1](t3-context://v1/terminal/ctx-1) here");
    } finally {
      tabs.close(1);
      vi.useRealTimers();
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
