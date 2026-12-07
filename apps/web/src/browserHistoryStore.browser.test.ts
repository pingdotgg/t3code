import { expect, it, vi } from "vite-plus/test";

import { resetBrowserHistoryForTests, useBrowserHistoryStore } from "./browserHistoryStore";
import { randomUUID } from "./lib/utils";

const storageKey = "t3code:browser-history:v1";
const oldEntry = { url: "http://example.test/removed", lastVisitedAt: 1 };
const otherEntry = { url: "http://example.test/other", lastVisitedAt: 2 };
const page = { url: "http://localhost:3000/page", lastVisitedAt: 3, title: "Page" };

function openHistoryFixture(disposables: DisposableStack) {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(storageKey, 1);
    request.onupgradeneeded = () => request.result.createObjectStore("history");
    request.onsuccess = () => {
      const db = request.result;
      disposables.defer(() => db.close());
      resolve(db);
    };
    request.onerror = () => reject(request.error);
  });
}

function readHistoryFixture(db: IDBDatabase): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const request = db.transaction("history").objectStore("history").get(storageKey);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function writeHistoryFixture(db: IDBDatabase, state: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction("history", "readwrite");
    transaction.objectStore("history").put(state, storageKey);
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
  });
}

it.each([
  {
    name: "records a visit without bringing back a deleted URL",
    change: () => useBrowserHistoryStore.getState().recordVisit("a", "http://example.test/new", 4),
    expected: {
      byProjectKey: {
        a: [{ url: "http://example.test/new", lastVisitedAt: 4 }, page],
        b: [otherEntry],
      },
    },
  },
])("$name", async ({ change, expected }) => {
  await resetHistoryFixture();
  try {
    using fixture = new DisposableStack();
    const db = await openHistoryFixture(fixture);
    useBrowserHistoryStore.getState().recordVisit("a", oldEntry.url, oldEntry.lastVisitedAt);
    await vi.waitFor(async () =>
      expect(await readHistoryFixture(db)).toMatchObject({ byProjectKey: { a: [oldEntry] } }),
    );

    // Another document has committed newer history that this store has not heard about.
    await writeHistoryFixture(db, {
      byProjectKey: { a: [page], b: [otherEntry] },
      projectKeyByThreadKey: {},
    });
    change();

    await vi.waitFor(async () => {
      const saved = await readHistoryFixture(db);
      expect(saved).toHaveProperty("byProjectKey", expected.byProjectKey);
      expect(saved).toHaveProperty(
        "projectKeyByThreadKey",
        useBrowserHistoryStore.getState().projectKeyByThreadKey,
      );
    });
    await vi.waitFor(() =>
      expect(useBrowserHistoryStore.getState().byProjectKey).toEqual(expected.byProjectKey),
    );
  } finally {
    await resetHistoryFixture();
  }
});

// A fresh module instance stands in for another tab: it gets its own store, IndexedDB connection
// and BroadcastChannel without an iframe reloading the app's whole module graph.
async function openHistoryDocument() {
  const source = new URL("./browserHistoryStore.ts", import.meta.url);
  source.searchParams.set("document", randomUUID());
  const module: typeof import("./browserHistoryStore") = await import(
    /* @vite-ignore */ source.href
  );
  return module.useBrowserHistoryStore;
}

function deleteHistoryDatabase() {
  return new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(storageKey);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
}

async function resetHistoryFixture() {
  localStorage.removeItem(storageKey);
  await deleteHistoryDatabase();
  resetBrowserHistoryForTests();
}

it("moves the legacy snapshot into the shared database", async () => {
  await resetHistoryFixture();
  localStorage.setItem(
    storageKey,
    JSON.stringify({ state: { byProjectKey: { a: [page] } }, version: 1 }),
  );
  try {
    const first = await openHistoryDocument();
    await vi.waitFor(() => expect(first.getState().byProjectKey).toEqual({ a: [page] }));
    expect(localStorage.getItem(storageKey)).toBeNull();
    first.getState().recordVisit("b", otherEntry.url, otherEntry.lastVisitedAt);
    await vi.waitFor(() => expect(first.getState().byProjectKey.b).toEqual([otherEntry]));

    const reopened = await openHistoryDocument();
    await vi.waitFor(() =>
      expect(reopened.getState().byProjectKey).toEqual({ a: [page], b: [otherEntry] }),
    );
  } finally {
    await resetHistoryFixture();
  }
});
