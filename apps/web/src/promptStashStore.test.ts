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
    store.stashEntry({ ...makeEntry({ id: "pending-restore" }), pendingImageCount: 1 });
    const menuSnapshot = usePromptStashStore.getState().entries[0];
    expect(menuSnapshot?.attachments).toEqual([]);
    store.stashEntry(makeEntry({ id: "stashed-while-encoding" }));
    expect(
      usePromptStashStore.getState().entries.find((entry) => entry.id === "pending-restore")
        ?.pendingImageCount,
    ).toBe(1);

    store.finalizeEntryImages("pending-restore", {
      attachments: [
        {
          id: "img-finalized",
          name: "finalized.webp",
          mimeType: "image/webp",
          sizeBytes: 12,
          dataUrl: "data:image/webp;base64,BBBB",
        },
      ],
      droppedImageNames: ["too-large.png"],
      unreadableImageNames: ["unreadable.png"],
    });

    const { entry: taken } = store.takeEntry("pending-restore");
    expect(taken).not.toBe(menuSnapshot);
    expect(taken).toMatchObject({
      attachments: [
        {
          id: "img-finalized",
          name: "finalized.webp",
        },
      ],
      droppedImageNames: ["too-large.png"],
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

  it("preserves concurrent Tab B entries on failed quota fallback, keeps sibling memory-only photos, and prevents resurrecting consumed entries", async () => {
    const sharedStorage = createMemoryStorage();
    let rejectFinalizeWrite = false;
    const quotaStorage = {
      getItem: (key: string) => sharedStorage.getItem(key),
      setItem: (key: string, value: string) => {
        if (rejectFinalizeWrite && key === PROMPT_STASH_STORAGE_KEY) {
          throw new DOMException("Quota exceeded", "QuotaExceededError");
        }
        sharedStorage.setItem(key, value);
      },
      removeItem: (key: string) => sharedStorage.removeItem(key),
    };
    vi.stubGlobal("localStorage", quotaStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.resetModules();
    try {
      const tabA = await import("./promptStashStore");

      // Seed entryA and a sibling entry whose finalized photo only lives in Tab A's memory.
      expect(
        tabA.usePromptStashStore.getState().stashEntry(makeEntry({ id: "entry-a" })).written,
      ).toBe(true);
      expect(
        tabA.usePromptStashStore
          .getState()
          .stashEntry({ ...makeEntry({ id: "entry-sibling" }), pendingImageCount: 1 }).written,
      ).toBe(true);
      const siblingPhoto = makeEntry({ id: "sibling-photo", attachmentChars: 8 }).attachments;
      rejectFinalizeWrite = true;
      const finalized = tabA.usePromptStashStore.getState().finalizeEntryImages("entry-sibling", {
        attachments: siblingPhoto,
        droppedImageNames: [],
        unreadableImageNames: [],
      });
      rejectFinalizeWrite = false;
      expect(finalized).toEqual({ attached: true, durable: false });

      // 1. Failed near-quota fallback merges entry-a back WITHOUT overwriting Tab B's concurrent entry-b,
      // and keeps entry-sibling's in-memory finalized photo.
      const failed = tabA.usePromptStashStore.getState().tryRestoreWithFreedEntry(
        "entry-a",
        () => {
          const current = JSON.parse(sharedStorage.getItem(PROMPT_STASH_STORAGE_KEY) as string);
          current.state.entries.unshift(makeEntry({ id: "entry-b-concurrent" }));
          sharedStorage.setItem(PROMPT_STASH_STORAGE_KEY, JSON.stringify(current));
          return { ok: false };
        },
        (res) => res.ok,
      );
      expect(failed?.taken).toBeNull();
      const storedAfterFail = JSON.parse(sharedStorage.getItem(PROMPT_STASH_STORAGE_KEY) as string);
      expect(storedAfterFail.state.entries.map((e: PromptStashEntry) => e.id)).toEqual([
        "entry-b-concurrent",
        "entry-sibling",
        "entry-a",
      ]);
      expect(
        tabA.usePromptStashStore.getState().entries.find((e) => e.id === "entry-sibling")
          ?.attachments,
      ).toEqual(siblingPhoto);

      // 2. Successful near-quota fallback preserves entry-sibling's memory-only finalized photo.
      const committed = tabA.usePromptStashStore.getState().tryRestoreWithFreedEntry(
        "entry-a",
        () => ({ ok: true }),
        (res) => res.ok,
      );
      expect(committed?.taken?.id).toBe("entry-a");
      expect(
        tabA.usePromptStashStore.getState().entries.find((e) => e.id === "entry-sibling")
          ?.attachments,
      ).toEqual(siblingPhoto);

      // 3. Consuming the last stash entry via tryRestoreWithFreedEntry prevents another tab from resurrecting it.
      tabA.writePromptStashStorageForTest(
        JSON.stringify({ version: 2, state: { entries: [makeEntry({ id: "last-entry" })] } }),
      );
      vi.resetModules();
      const tabB = await import("./promptStashStore");
      expect(tabB.usePromptStashStore.getState().entries.map((e) => e.id)).toEqual(["last-entry"]);

      const consumed = tabA.usePromptStashStore.getState().tryRestoreWithFreedEntry(
        "last-entry",
        () => ({ ok: true }),
        (res) => res.ok,
      );
      expect(consumed?.taken?.id).toBe("last-entry");
      expect(
        JSON.parse(sharedStorage.getItem(PROMPT_STASH_STORAGE_KEY) as string).state.entries,
      ).toEqual([]);

      // Even if the key was removed completely, Tab B stashing a new entry must never resurrect last-entry.
      tabB.usePromptStashStore.getState().stashEntry(makeEntry({ id: "tab-b-fresh" }));
      const storedAfterTabB = JSON.parse(sharedStorage.getItem(PROMPT_STASH_STORAGE_KEY) as string);
      expect(storedAfterTabB.state.entries.map((e: PromptStashEntry) => e.id)).toEqual([
        "tab-b-fresh",
      ]);

      // Also verify resurrection prevention if storage key itself was removed.
      sharedStorage.removeItem(PROMPT_STASH_STORAGE_KEY);
      tabB.usePromptStashStore.getState().stashEntry(makeEntry({ id: "tab-b-after-remove" }));
      const storedAfterRemove = JSON.parse(
        sharedStorage.getItem(PROMPT_STASH_STORAGE_KEY) as string,
      );
      expect(storedAfterRemove.state.entries.map((e: PromptStashEntry) => e.id)).toEqual([
        "tab-b-after-remove",
      ]);
    } finally {
      rejectFinalizeWrite = false;
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});
