import { describe, expect, it } from "vite-plus/test";

import { TextGenerationError } from "@t3tools/contracts";

import { promptImprovementFailureDetail, watchPromptImprovement } from "./promptImprovement.ts";

function makeDrafts(drafts: Record<string, string>) {
  const listeners = new Set<() => void>();
  return {
    read: (key: string) => drafts[key] ?? "",
    write: (key: string, text: string) => {
      drafts[key] = text;
      for (const listener of listeners) listener();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    listenerCount: () => listeners.size,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function improve(store: ReturnType<typeof makeDrafts>, response: Promise<string>) {
  const run = watchPromptImprovement({
    readText: () => store.read("a"),
    subscribe: store.subscribe,
  });
  const settled = response.then((improved) => {
    const state = run.finish();
    if (state === "current") store.write("a", improved);
    return state;
  });
  return { run, settled };
}

describe("watchPromptImprovement", () => {
  it("applies a late rewrite to the draft that started it", async () => {
    const store = makeDrafts({ a: "fix it" });
    const response = deferred<string>();
    const { settled } = improve(store, response.promise);
    response.resolve("Fix the bug.");
    expect(await settled).toBe("current");
    expect(store.read("a")).toBe("Fix the bug.");
    expect(store.listenerCount()).toBe(0);
  });

  it("drops a late rewrite and stops listening once disposed by a blur, unmount, or draft switch", async () => {
    const store = makeDrafts({ a: "fix it" });
    const response = deferred<string>();
    const { run, settled } = improve(store, response.promise);
    expect(store.listenerCount()).toBe(1);
    run.dispose();
    expect(store.listenerCount()).toBe(0);
    response.resolve("Fix the bug.");
    expect(await settled).toBe("gone");
    expect(store.read("a")).toBe("fix it");
  });

  it("drops a late rewrite after an edit, even one typed back to the original", async () => {
    const store = makeDrafts({ a: "fix it" });
    const response = deferred<string>();
    const { settled } = improve(store, response.promise);
    store.write("a", "fix it now");
    store.write("a", "fix it");
    response.resolve("Fix the bug.");
    expect(await settled).toBe("edited");
    expect(store.read("a")).toBe("fix it");
  });
});

describe("promptImprovementFailureDetail", () => {
  it("shows the server's reason without the operation name", () => {
    const error = new TextGenerationError({
      operation: "generateImprovedPrompt",
      detail: "Muse Code cannot run with its tools turned off.",
    });
    expect(promptImprovementFailureDetail(error)).toBe(
      "Muse Code cannot run with its tools turned off.",
    );
    expect(promptImprovementFailureDetail(new Error("boom"))).toBeNull();
  });
});
