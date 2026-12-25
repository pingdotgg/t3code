import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, MessageId, ThreadId } from "@t2code/contracts/baseSchemas";
import {
  collectAssistantCitations,
  serializeAssistantCitation,
} from "@t2code/shared/assistantCitations";

import { removeLocalStorageItem } from "./hooks/useLocalStorage";
import { createMemoryStorage } from "./lib/storage";

import {
  MAX_STASH_ENTRIES,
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

  it("restores citations and bound comments from a persisted stash", () => {
    const citation = {
      version: 1 as const,
      environmentId: EnvironmentId.make("remote-source"),
      threadId: ThreadId.make("source-thread"),
      messageId: MessageId.make("source-message"),
      text: "A quote to revisit later.",
      comment: "Revisit this tomorrow.\nCheck whether the example still applies.",
      start: 0,
      end: 24,
      prefix: "",
      suffix: " Next.",
    };
    const prompt = `Revisit ${serializeAssistantCitation(citation)}`;
    writePromptStashStorageForTest(
      JSON.stringify({
        version: 2,
        state: { entries: [makeEntry({ id: "citation-stash", prompt })] },
      }),
    );
    const restored = usePromptStashStore.getState().takeEntry("citation-stash").entry;
    expect(restored?.prompt).toBe(prompt);
    expect(
      collectAssistantCitations(restored?.prompt ?? "").map((entry) => entry.citation),
    ).toEqual([citation]);
    expect(usePromptStashStore.getState().takeEntry("citation-stash").entry).toBeNull();
  });

  it("refuses a new entry when full instead of discarding the oldest", () => {
    const store = usePromptStashStore.getState();
    for (let index = 0; index < MAX_STASH_ENTRIES; index += 1) {
      expect(store.stashEntry(makeEntry({ id: `entry-${index}` })).written).toBe(true);
    }
    const result = store.stashEntry(makeEntry({ id: "overflow" }));
    expect(result).toEqual({ full: true, written: false, durable: false });
    const entries = usePromptStashStore.getState().entries;
    expect(entries).toHaveLength(MAX_STASH_ENTRIES);
    expect(entries.map((entry) => entry.id)).not.toContain("overflow");
    expect(entries.map((entry) => entry.id)).toContain("entry-0");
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
    const kept = "![shot.png](t2-context://v1/image/image_img-finalized)";
    const dropped = "![shot.png](t2-context://v1/image/image_img-dropped)";
    const unreadable = "![unreadable.png](t2-context://v1/image/image_img-unreadable)";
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

  it("preserves uploaded file references without storing file contents", () => {
    const store = usePromptStashStore.getState();
    const file = {
      id: "file-1",
      name: "report.pdf",
      mimeType: "application/pdf",
      sizeBytes: 42,
      attachmentId: "pending-report-pdf",
      environmentId: EnvironmentId.make("environment-1"),
    };

    writePromptStashStorageForTest(
      JSON.stringify({
        version: 2,
        state: { entries: [{ ...makeEntry({ id: "with-file" }), files: [file] }] },
      }),
    );
    store.finalizeEntryImages("with-file", {
      sourceImageIds: [],
      attachments: [],
      droppedImageNames: [],
      unreadableImageNames: [],
    });

    expect(usePromptStashStore.getState().entries[0]?.files).toEqual([file]);
  });

  it("finalizeEntryImages reports false when the entry was already taken", () => {
    const store = usePromptStashStore.getState();
    store.stashEntry({ ...makeEntry({ id: "racing" }), pendingImageCount: 1 });
    store.takeEntry("racing");

    const { attached } = store.finalizeEntryImages("racing", {
      sourceImageIds: [],
      attachments: [],
      droppedImageNames: [],
      unreadableImageNames: [],
    });

    expect(attached).toBe(false);
  });

  it("settles a pending count left behind by a crashed or closed session", () => {
    writePromptStashStorageForTest(
      JSON.stringify({
        version: 2,
        state: {
          entries: [{ ...makeEntry({ id: "orphan" }), pendingImageCount: 2 }],
        },
      }),
    );

    const entry = usePromptStashStore.getState().entries[0];
    expect(entry?.pendingImageCount).toBe(0);
    expect(entry?.unreadableImageNames).toHaveLength(2);
  });

  it("ignores an unreadable v1 payload seeded under the current key", () => {
    writePromptStashStorageForTest(
      JSON.stringify({
        version: 1,
        state: { queuesByScopeKey: { "provider:claudeAgent": [] } },
      }),
    );
    expect(usePromptStashStore.getState().entries).toEqual([]);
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
  // Plain-HTTP LAN origins have no Web Locks; tabs there only ask each other over a channel.
  it.each(["Web Locks", "no Web Locks"])(
    "keeps another open tab's image pending while it is still being saved (%s)",
    async (mode) => {
      const realLocks = navigator.locks;
      // The saving tab's lock request can reach the browser after another tab's.
      let holdNextLockRequest = false;
      let sendHeldLockRequest = () => {};
      const locks = {
        request: (name: string, callback: () => unknown) => {
          if (!holdNextLockRequest) return realLocks.request(name, callback);
          holdNextLockRequest = false;
          return new Promise((resolve) => {
            sendHeldLockRequest = () => resolve(realLocks.request(name, callback));
          });
        },
      };
      // Other tabs hear a write as it lands, before the writing tab runs another line.
      const windows = new Set<EventTarget>();
      const sharedStorage = createMemoryStorage();
      const write = sharedStorage.setItem;
      sharedStorage.setItem = (name, value) => {
        write(name, value);
        for (const tabWindow of windows) {
          tabWindow.dispatchEvent(Object.assign(new Event("storage"), { key: name }));
        }
      };
      vi.stubGlobal("localStorage", sharedStorage);
      vi.stubGlobal("navigator", mode === "Web Locks" ? { locks } : {});
      vi.stubGlobal("BroadcastChannel", TabChannel);
      vi.useFakeTimers();
      TabChannel.open.clear();
      const probe = new TabChannel();
      const nextAskAbout = (entryId: string) =>
        new Promise<void>((resolve) => {
          probe.addEventListener("message", ({ data }) => {
            if ((data as { ask?: string }).ask === entryId) resolve();
          });
        });
      const openTab = async () => {
        const tabWindow = new EventTarget();
        vi.stubGlobal("window", tabWindow);
        vi.resetModules();
        const { usePromptStashStore: store } = await import("./promptStashStore");
        const channel = [...TabChannel.open].at(-1);
        windows.add(tabWindow);
        const close = () => {
          windows.delete(tabWindow);
          if (channel) TabChannel.open.delete(channel);
        };
        return { store, close };
      };
      try {
        const tabA = await openTab();
        const tabB = await openTab();
        const seenByB = (entryId: string) =>
          tabB.store.getState().entries.find((entry) => entry.id === entryId);
        const stoppedSavingInB = (entryId: string) =>
          new Promise<void>((resolve) => {
            const stop = tabB.store.subscribe(() => {
              if (seenByB(entryId)?.pendingImageCount) return;
              stop();
              resolve();
            });
          });
        const stashPendingInA = (entryId: string, prompt?: string) =>
          tabA.store.getState().stashEntry({
            ...makeEntry({ id: entryId, ...(prompt ? { prompt } : {}) }),
            pendingImageCount: 1,
          });

        // B reacts to the write itself, ahead of A's lock, and still finds A saving.
        holdNextLockRequest = true;
        let asked = nextAskAbout("encoding-image");
        stashPendingInA(
          "encoding-image",
          "Check this screenshot ![shot.png](t2-context://v1/image/image_encoding-image-img)",
        );
        await asked;
        asked = nextAskAbout("encoding-image");
        await vi.advanceTimersByTimeAsync(1_000);
        await asked;
        sendHeldLockRequest();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(seenByB("encoding-image")?.pendingImageCount).toBe(1);
        expect(seenByB("encoding-image")?.unreadableImageNames ?? []).toEqual([]);

        const finalized = makeEntry({ id: "encoding-image", attachmentChars: 12 }).attachments;
        const images = {
          sourceImageIds: finalized.map((image) => image.id),
          attachments: finalized,
          droppedImageNames: [],
          unreadableImageNames: [],
        };
        tabA.store.getState().finalizeEntryImages("encoding-image", images);
        expect(tabB.store.getState().takeEntry("encoding-image").entry).toMatchObject({
          attachments: finalized,
          pendingImageCount: 0,
        });

        // Storage rejected the image: the save is over, so the other tab must not wait on it.
        stashPendingInA("rejected-image");
        expect(seenByB("rejected-image")?.pendingImageCount).toBe(1);
        asked = nextAskAbout("rejected-image");
        let stopped = stoppedSavingInB("rejected-image");
        const quota = vi.spyOn(sharedStorage, "setItem").mockImplementation(() => {
          throw new DOMException("full", "QuotaExceededError");
        });
        const logged = vi.spyOn(console, "error").mockImplementation(() => {});
        tabA.store.getState().finalizeEntryImages("rejected-image", images);
        quota.mockRestore();
        logged.mockRestore();
        await vi.advanceTimersByTimeAsync(1_000);
        await asked;
        await vi.advanceTimersByTimeAsync(1_000);
        await stopped;
        expect(seenByB("rejected-image")?.unreadableImageNames).toHaveLength(1);
        expect(tabA.store.getState().entries[0]?.attachments).toEqual(finalized);
        // Tab B's orphan-cleared view stays in memory and must not overwrite storage.
        tabB.store.getState().stashEntry(makeEntry({ id: "tab-b-after-reject" }));
        const storedAfterTabB = (
          JSON.parse(sharedStorage.getItem(PROMPT_STASH_STORAGE_KEY) as string).state
            .entries as PromptStashEntry[]
        ).find((entry) => entry.id === "rejected-image");
        expect(storedAfterTabB?.pendingImageCount).toBe(1);
        expect(storedAfterTabB?.unreadableImageNames ?? []).toEqual([]);

        // A tab opened while another is saving reads the entry as saving too.
        stashPendingInA("opened-mid-save");
        const tabC = await openTab();
        expect(tabC.store.getState().entries[0]?.pendingImageCount).toBe(1);
        tabC.close();

        // A tab that closed mid-save cannot answer, so its image is reported lost, not saving.
        stashPendingInA("closed-tab");
        expect(seenByB("closed-tab")?.pendingImageCount).toBe(1);
        asked = nextAskAbout("closed-tab");
        stopped = stoppedSavingInB("closed-tab");
        tabA.close();
        if (mode === "Web Locks") {
          const lockName = `${PROMPT_STASH_STORAGE_KEY}:encoding:closed-tab`;
          await realLocks.request(lockName, { steal: true }, () => {});
        }
        await vi.advanceTimersByTimeAsync(1_000);
        await asked;
        await vi.advanceTimersByTimeAsync(1_000);
        await stopped;
        expect(seenByB("closed-tab")?.unreadableImageNames).toEqual([
          "image 1 (not saved before reload)",
        ]);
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
    vi.stubGlobal("navigator", {});
    vi.stubGlobal("BroadcastChannel", TabChannel);
    vi.useFakeTimers();
    vi.resetModules();
    TabChannel.open.clear();
    try {
      const beforeReload = await import("./promptStashStore");
      beforeReload.usePromptStashStore.getState().stashEntry({
        ...makeEntry({
          id: "pending-image",
          prompt:
            "Compare ![shot.png](t2-context://v1/image/image_img-1) with [Terminal 1](t2-context://v1/terminal/ctx-1) here",
        }),
        pendingImageCount: 1,
      });
      // The page that was encoding is gone, so nothing answers the reloaded one.
      TabChannel.open.clear();
      vi.resetModules();
      const afterReload = await import("./promptStashStore");
      await vi.advanceTimersByTimeAsync(1_000);
      const { entry } = afterReload.usePromptStashStore.getState().takeEntry("pending-image");
      expect(entry?.pendingImageCount).toBe(0);
      expect(entry?.prompt).toBe("Compare with [Terminal 1](t2-context://v1/terminal/ctx-1) here");
    } finally {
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
              prompt: "see [Terminal 1 line 4](t2-context://v1/terminal/ctx-1)",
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

it("refuses automatic recovery in memory-only storage without adding an entry", () => {
  expect(
    usePromptStashStore.getState().reserveSendRecovery({
      ...makeEntry({ id: "automatic" }),
      recovery: {
        environmentId: EnvironmentId.make("env"),
        threadId: ThreadId.make("thread"),
        targetKey: "target",
        context: {},
      },
    }),
  ).toEqual({ written: false, durable: false });
  expect(usePromptStashStore.getState().entries).toEqual([]);
});

it("rehydrates exact recovery context and never evicts it or removes a different reservation", async () => {
  const values = new Map<string, string>();
  let rejectWrites = false;
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (rejectWrites) throw new Error("Storage quota exceeded");
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  };
  vi.stubGlobal("localStorage", storage);
  vi.resetModules();
  try {
    const first = await import("./promptStashStore");
    const entry = {
      ...makeEntry({ id: "recovery", prompt: "  Exact prompt  " }),
      recovery: {
        environmentId: EnvironmentId.make("env"),
        threadId: ThreadId.make("thread"),
        targetKey: "target",
        context: {},
      },
    };
    expect(first.usePromptStashStore.getState().reserveSendRecovery(entry)).toEqual({
      written: true,
      durable: true,
    });
    const other = { ...entry, id: "another-recovery", prompt: "A separate failed send" };
    expect(first.usePromptStashStore.getState().reserveSendRecovery(other).durable).toBe(true);
    first.usePromptStashStore.getState().settleSendRecovery(other.id, false);
    expect(
      first.usePromptStashStore
        .getState()
        .reserveSendRecovery({ ...entry, prompt: "Duplicate identity" }).written,
    ).toBe(false);
    for (let index = 0; index < MAX_STASH_ENTRIES - 2; index += 1) {
      first.usePromptStashStore.getState().stashEntry(makeEntry({ id: `manual-${index}` }));
    }
    expect(
      first.usePromptStashStore.getState().reserveSendRecovery({ ...entry, id: "full" }),
    ).toEqual({ written: false, durable: false });
    // Manual stashing must not evict an in-flight or failed recovery.
    first.usePromptStashStore.getState().stashEntry(makeEntry({ id: "manual-overflow" }));
    expect(first.usePromptStashStore.getState().entries).toContainEqual(entry);
    expect(first.usePromptStashStore.getState().takeEntry(entry.id).entry).toBeNull();
    first.usePromptStashStore.getState().settleSendRecovery("missing-id", true);
    expect(first.usePromptStashStore.getState().entries).toContainEqual(entry);
    vi.resetModules();
    const reloaded = await import("./promptStashStore");
    expect(reloaded.usePromptStashStore.getState().entries).toContainEqual(entry);
    rejectWrites = true;
    expect(reloaded.usePromptStashStore.getState().settleSendRecovery(entry.id, true).durable).toBe(
      false,
    );
    expect(reloaded.usePromptStashStore.getState().entries).toContainEqual(entry);
    rejectWrites = false;
    reloaded.usePromptStashStore.getState().settleSendRecovery(entry.id, true);
    expect(reloaded.usePromptStashStore.getState().entries).toHaveLength(MAX_STASH_ENTRIES - 1);
    expect(reloaded.usePromptStashStore.getState().entries).toContainEqual(other);
    expect(JSON.parse(storage.getItem(PROMPT_STASH_STORAGE_KEY)!).state.entries).toHaveLength(
      MAX_STASH_ENTRIES - 1,
    );
  } finally {
    vi.unstubAllGlobals();
    vi.resetModules();
  }
});
