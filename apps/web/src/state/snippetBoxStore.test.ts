import { EnvironmentId, MessageId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { selectThreadSnippets, useSnippetBoxStore } from "./snippetBoxStore";

import { generateSnippetHeadline } from "./snippetHeadline";
vi.mock("./snippetHeadline", () => ({ generateSnippetHeadline: vi.fn(async () => null) }));

const threadA: ScopedThreadRef = {
  environmentId: EnvironmentId.make("env-1"),
  threadId: ThreadId.make("thread-a"),
};

const threadB: ScopedThreadRef = {
  environmentId: EnvironmentId.make("env-1"),
  threadId: ThreadId.make("thread-b"),
};

describe("snippetBoxStore", () => {
  beforeEach(() => {
    useSnippetBoxStore.setState({ byThreadKey: {} });
  });

  it("stores manual notes and chat citations newest-first", () => {
    const first = useSnippetBoxStore.getState().addSnippet(threadA, {
      text: "  my own note  ",
      source: "manual",
    });
    const second = useSnippetBoxStore.getState().addSnippet(threadA, {
      text: "quoted from assistant",
      source: "chat",
      citation: {
        version: 1,
        ...threadA,
        messageId: MessageId.make("msg-1"),
        text: "quoted from assistant",
        start: 0,
        end: 21,
        prefix: "",
        suffix: "",
      },
    });

    expect(first).not.toBeNull();
    expect(second).not.toBeNull();

    const items = selectThreadSnippets(useSnippetBoxStore.getState().byThreadKey, threadA);
    expect(items).toHaveLength(2);
    expect(items[0]?.text).toBe("quoted from assistant");
    expect(items[0]?.source).toBe("chat");
    expect(items[1]?.text).toBe("my own note");
    expect(items[1]?.source).toBe("manual");
  });

  it("updates citation captions and manual note text", () => {
    const manual = useSnippetBoxStore
      .getState()
      .addSnippet(threadA, { text: "initial note", source: "manual" });
    const cited = useSnippetBoxStore.getState().addSnippet(threadA, {
      text: "quoted passage",
      source: "chat",
      citation: {
        version: 1,
        ...threadA,
        messageId: MessageId.make("msg-1"),
        text: "quoted passage",
        start: 0,
        end: 14,
        prefix: "",
        suffix: "",
      },
    });
    expect(manual).not.toBeNull();
    expect(cited).not.toBeNull();
    if (!manual || !cited) return;

    useSnippetBoxStore.getState().updateSnippet(threadA, manual.id, { text: "edited note" });
    useSnippetBoxStore.getState().updateSnippet(threadA, cited.id, { comment: "why I saved this" });

    const items = selectThreadSnippets(useSnippetBoxStore.getState().byThreadKey, threadA);
    expect(items[0]?.citation?.comment).toBe("why I saved this");
    expect(items[1]?.text).toBe("edited note");
  });

  it("keeps snippets isolated per thread with no inheritance", () => {
    useSnippetBoxStore.getState().addSnippet(threadA, { text: "only in A", source: "manual" });
    expect(selectThreadSnippets(useSnippetBoxStore.getState().byThreadKey, threadB)).toEqual([]);
  });

  it("ignores blank text and supports removing or clearing snippets", () => {
    expect(
      useSnippetBoxStore.getState().addSnippet(threadA, { text: "   \n  ", source: "manual" }),
    ).toBeNull();

    const saved = useSnippetBoxStore
      .getState()
      .addSnippet(threadA, { text: "keep me", source: "manual" });
    expect(saved).not.toBeNull();
    if (!saved) return;

    useSnippetBoxStore.getState().removeSnippet(threadA, saved.id);
    expect(selectThreadSnippets(useSnippetBoxStore.getState().byThreadKey, threadA)).toEqual([]);

    useSnippetBoxStore.getState().addSnippet(threadA, { text: "one", source: "manual" });
    useSnippetBoxStore.getState().addSnippet(threadA, { text: "two", source: "manual" });
    useSnippetBoxStore.getState().clearSnippets(threadA);
    expect(selectThreadSnippets(useSnippetBoxStore.getState().byThreadKey, threadA)).toEqual([]);
  });
});

it("saves the exact Copy text once per message, and permits saving again after removal", () => {
  const store = useSnippetBoxStore.getState();
  const input = {
    text: "  ```ts\n  hello()\n  ```\n",
    messageId: "full-msg",
    source: "chat" as const,
  };
  const saved = store.addSnippet(threadB, input)!;
  expect(saved.text).toBe(input.text);
  expect(store.addSnippet(threadB, input)).toBeNull();
  store.removeSnippet(threadB, saved.id);
  expect(store.addSnippet(threadB, input)).not.toBeNull();
});
it("renames the heading without changing the saved passage", () => {
  const store = useSnippetBoxStore.getState();
  const saved = store.addSnippet(threadB, {
    text: "vp run check:changed",
    heading: "Before you push",
    source: "chat",
  })!;
  expect(saved.title).toBe("Before you push");
  store.updateSnippet(threadB, saved.id, { title: "Pre-push checks" });
  expect(selectThreadSnippets(useSnippetBoxStore.getState().byThreadKey, threadB)[0]).toMatchObject(
    { title: "Pre-push checks", text: "vp run check:changed" },
  );
});

it.each(["success", "failure", "manual rename"] as const)(
  "settles server naming on %s without losing the saved passage",
  async (outcome) => {
    const response = Promise.withResolvers<string | null>();
    vi.mocked(generateSnippetHeadline).mockReturnValueOnce(response.promise);
    const store = useSnippetBoxStore.getState();
    const saved = store.addSnippet(threadB, {
      text: "Run the checks",
      heading: "Review",
      source: "chat",
    })!;
    expect(saved.title).toBe("Review");
    expect(generateSnippetHeadline).toHaveBeenCalledWith(threadB, "Run the checks", "Review");

    const settled = new Promise<void>((resolve) => {
      const unsubscribe = useSnippetBoxStore.subscribe((state) => {
        if (!(saved.id in state.naming)) {
          unsubscribe();
          resolve();
        }
      });
    });
    if (outcome === "manual rename")
      store.updateSnippet(threadB, saved.id, { title: "My checklist" });
    if (outcome === "failure") response.reject(new Error("Unavailable"));
    else response.resolve("Pre-push checks");
    await settled;
    expect(
      selectThreadSnippets(useSnippetBoxStore.getState().byThreadKey, threadB)[0],
    ).toMatchObject({
      title:
        outcome === "failure"
          ? "Review"
          : outcome === "manual rename"
            ? "My checklist"
            : "Pre-push checks",
      text: "Run the checks",
    });
  },
);
