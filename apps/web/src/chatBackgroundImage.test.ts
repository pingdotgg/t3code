import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";

import {
  __resetChatBackgroundImageForTests,
  getChatBackgroundImageSnapshot,
  removeChatBackgroundImage,
  saveChatBackgroundImage,
  subscribeChatBackgroundImage,
} from "./chatBackgroundImage";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
  getClientSettings,
} from "./hooks/useSettings";
import { setTheme } from "./hooks/useTheme";

function createFakeIndexedDb() {
  const storeData = new Map<string, unknown>();

  const makeRequest = <T>(getResult: () => T) => {
    const listeners = new Map<string, Array<() => void>>();
    const request = {
      result: undefined as unknown as T,
      error: null as DOMException | null,
      addEventListener: (type: string, listener: () => void) => {
        const list = listeners.get(type) ?? [];
        list.push(listener);
        listeners.set(type, list);
      },
      fire: (type: string) => {
        request.result = getResult();
        for (const listener of listeners.get(type) ?? []) listener();
      },
    };
    return request;
  };

  const fakeDb = {
    objectStoreNames: {
      contains: () => true,
    },
    createObjectStore: () => undefined,
    addEventListener: () => undefined,
    close: () => undefined,
    transaction: () => {
      const txListeners = new Map<string, Array<() => void>>();
      const scheduleComplete = () => {
        queueMicrotask(() => {
          for (const listener of txListeners.get("complete") ?? []) listener();
        });
      };
      return {
        error: null,
        addEventListener: (type: string, listener: () => void) => {
          const list = txListeners.get(type) ?? [];
          list.push(listener);
          txListeners.set(type, list);
        },
        objectStore: () => ({
          get: (key: string) => {
            const req = makeRequest(() => storeData.get(key));
            queueMicrotask(() => {
              req.fire("success");
              scheduleComplete();
            });
            return req;
          },
          put: (value: unknown, key: string) => {
            storeData.set(key, value);
            const req = makeRequest(() => key);
            queueMicrotask(() => {
              req.fire("success");
              scheduleComplete();
            });
            return req;
          },
          delete: (key: string) => {
            storeData.delete(key);
            const req = makeRequest(() => undefined);
            queueMicrotask(() => {
              req.fire("success");
              scheduleComplete();
            });
            return req;
          },
        }),
      };
    },
  };

  return {
    storeData,
    indexedDB: {
      open: () => {
        const req = makeRequest(() => fakeDb);
        queueMicrotask(() => req.fire("success"));
        return req;
      },
    },
  };
}

describe("chatBackgroundImage", () => {
  afterEach(() => {
    __resetChatBackgroundImageForTests();
    __resetClientSettingsPersistenceForTests();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("degrades cleanly when IndexedDB is unavailable", async () => {
    vi.stubGlobal("indexedDB", undefined);
    const file = new File([new Uint8Array([1, 2, 3])], "wall.png", { type: "image/png" });
    vi.stubGlobal("createImageBitmap", async () => ({ width: 4, height: 4, close: vi.fn() }));

    const unsubscribe = subscribeChatBackgroundImage(() => undefined);
    await vi.waitFor(() => expect(getChatBackgroundImageSnapshot().status).toBe("ready"));
    expect(getChatBackgroundImageSnapshot().hasImage).toBe(false);

    const saveResult = await saveChatBackgroundImage(file);
    expect(saveResult).toEqual({ ok: false, reason: "storage-failed" });
    unsubscribe();
  });

  it("revokes object URLs on replace, remove, and last-subscriber unmount", async () => {
    const fakeIdb = createFakeIndexedDb();
    let urlCounter = 0;
    const revoked: string[] = [];
    vi.stubGlobal("indexedDB", fakeIdb.indexedDB);
    vi.stubGlobal("createImageBitmap", async () => ({ width: 16, height: 16, close: vi.fn() }));
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:test/${++urlCounter}`);
    vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => {
      revoked.push(url);
    });

    const unsubscribe = subscribeChatBackgroundImage(() => undefined);
    await vi.waitFor(() => expect(getChatBackgroundImageSnapshot().status).toBe("ready"));

    const first = new File([new Uint8Array([1, 2, 3])], "first.png", { type: "image/png" });
    expect(await saveChatBackgroundImage(first)).toEqual({ ok: true });
    expect(getChatBackgroundImageSnapshot().objectUrl).toBe("blob:test/1");

    const second = new File([new Uint8Array([4, 5, 6])], "second.webp", { type: "image/webp" });
    expect(await saveChatBackgroundImage(second)).toEqual({ ok: true });
    expect(getChatBackgroundImageSnapshot().objectUrl).toBe("blob:test/2");
    expect(revoked).toEqual(["blob:test/1"]);

    await removeChatBackgroundImage();
    expect(getChatBackgroundImageSnapshot().hasImage).toBe(false);
    expect(getChatBackgroundImageSnapshot().objectUrl).toBeNull();
    expect(revoked).toEqual(["blob:test/1", "blob:test/2"]);

    expect(await saveChatBackgroundImage(first)).toEqual({ ok: true });
    expect(getChatBackgroundImageSnapshot().objectUrl).toBe("blob:test/3");

    unsubscribe();
    expect(revoked).toEqual(["blob:test/1", "blob:test/2", "blob:test/3"]);
  });

  it("keeps background settings and stored image unchanged when switching themes", async () => {
    const fakeIdb = createFakeIndexedDb();
    const storage = new Map<string, string>();
    vi.stubGlobal("indexedDB", fakeIdb.indexedDB);
    vi.stubGlobal("createImageBitmap", async () => ({ width: 8, height: 8, close: vi.fn() }));
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test/theme-independent");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => void storage.set(key, value),
        removeItem: (key: string) => void storage.delete(key),
      },
      matchMedia: () => ({
        matches: true,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }),
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    });

    const unsubscribe = subscribeChatBackgroundImage(() => undefined);
    await vi.waitFor(() => expect(getChatBackgroundImageSnapshot().status).toBe("ready"));
    const file = new File([new Uint8Array([9, 8, 7])], "bg.jpg", { type: "image/jpeg" });
    expect(await saveChatBackgroundImage(file)).toEqual({ ok: true });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      chatBackgroundImageEnabled: true,
      chatBackgroundOpacity: 55,
      chatBackgroundOverlay: 45,
    });

    expect(setTheme("venator")).toBe(true);
    expect(setTheme("grove")).toBe(true);
    expect(setTheme("t3-chat")).toBe(true);

    expect(getClientSettings()).toMatchObject({
      chatBackgroundImageEnabled: true,
      chatBackgroundOpacity: 55,
      chatBackgroundOverlay: 45,
    });
    expect(getChatBackgroundImageSnapshot()).toMatchObject({
      hasImage: true,
      objectUrl: "blob:test/theme-independent",
    });
    unsubscribe();
  });
});
