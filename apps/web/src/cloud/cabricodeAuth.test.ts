import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { type CabriCodeAuthBackend, makeCabriCodeAuthStore } from "./cabricodeAuth";
import { makeBrowserAuthBackend, makeCabriCodeAuthClient } from "./cabricodeAuthClient";

const user = { id: "user-1", name: "Ada", email: "ada@example.test" };

describe("makeCabriCodeAuthStore", () => {
  function setup() {
    const reads: Array<PromiseWithResolvers<{ user: typeof user } | null>> = [];
    let changed = () => {};
    const backend: CabriCodeAuthBackend = {
      getSession: () => {
        const read = Promise.withResolvers<{ user: typeof user } | null>();
        reads.push(read);
        return read.promise;
      },
      subscribe: (onChange) => {
        changed = onChange;
        return () => {};
      },
      getJwt: async () => null,
      signOut: async () => {},
    };
    const store = makeCabriCodeAuthStore(async () => backend);
    store.subscribe(() => {});
    return { store, reads, change: () => changed() };
  }

  it("does not report a cloud that could not answer as signed out", async () => {
    const { store, reads, change } = setup();
    await vi.waitUntil(() => reads.length === 1);
    reads[0]!.reject(new Error("offline"));
    await vi.waitUntil(() => store.getState().status === "error");
    await expect(store.getSession()).rejects.toThrow("offline");

    change();
    await vi.waitUntil(() => reads.length === 2);
    reads[1]!.resolve({ user });
    await vi.waitUntil(() => store.getState().user !== null);

    change();
    await vi.waitUntil(() => reads.length === 3);
    reads[2]!.reject(new Error("offline"));
    await expect(store.getSession()).rejects.toThrow("offline");
    expect(store.getState()).toEqual({ status: "ready", user });
  });

  it("ignores an older read that answers last", async () => {
    const { store, reads, change } = setup();
    await vi.waitUntil(() => reads.length === 1);
    change();
    await vi.waitUntil(() => reads.length === 2);
    reads[1]!.resolve(null);
    await vi.waitUntil(() => store.getState().status === "ready");
    reads[0]!.resolve({ user });
    await reads[0]!.promise;
    await store.getSession();
    expect(store.getState().user).toBeNull();
  });
});

describe("makeBrowserAuthBackend", () => {
  let answer: () => Response;
  beforeEach(() => {
    // Better Auth fetches the session by itself only where there is a window.
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal("fetch", async () => answer());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  const connect = () => {
    const backend = makeBrowserAuthBackend(makeCabriCodeAuthClient("https://cloud.example.test"));
    return { backend, unsubscribe: backend.subscribe(() => {}) };
  };

  it.each([
    ["the session", () => Response.json({ session: { id: "s" }, user }), "user-1"],
    ["no session", () => Response.json(null), null],
    ["a refused session", () => Response.json({ message: "no" }, { status: 401 }), null],
  ])("reads %s", async (_name, response, expected) => {
    answer = response;
    const { backend, unsubscribe } = connect();
    expect((await backend.getSession())?.user.id ?? null).toBe(expected);
    unsubscribe();
  });

  it("rejects when the cloud could not answer", async () => {
    answer = () => Response.json({ message: "down" }, { status: 503 });
    const { backend, unsubscribe } = connect();
    await expect(backend.getSession()).rejects.toMatchObject({ status: 503 });
    await expect(backend.getJwt()).rejects.toMatchObject({ status: 503 });
    unsubscribe();
  });

  it("reads a relay token, or null once the session is refused", async () => {
    answer = () => Response.json({ token: "jwt-1" });
    const { backend, unsubscribe } = connect();
    expect(await backend.getJwt()).toBe("jwt-1");
    answer = () => Response.json({ message: "no" }, { status: 401 });
    expect(await backend.getJwt()).toBeNull();
    unsubscribe();
  });
});
