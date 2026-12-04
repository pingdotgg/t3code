import { assert, describe, it } from "@effect/vitest";

import { CHAT_THREAD_TAG, withoutChatThreadTag } from "./chatMode.ts";

describe("withoutChatThreadTag", () => {
  it("omits tags when input is undefined or contains only t3:chat", () => {
    for (const input of [undefined, [CHAT_THREAD_TAG], [CHAT_THREAD_TAG, CHAT_THREAD_TAG]]) {
      const result = withoutChatThreadTag(input);
      assert.deepEqual(result, {});
      assert.isFalse(Object.hasOwn(result, "tags"));
    }
  });

  it("removes t3:chat while preserving non-Chat tags in order", () => {
    assert.deepEqual(withoutChatThreadTag([CHAT_THREAD_TAG, "ops"]), { tags: ["ops"] });
    assert.deepEqual(withoutChatThreadTag(["a", CHAT_THREAD_TAG, "b", CHAT_THREAD_TAG]), {
      tags: ["a", "b"],
    });
  });

  it("returns tags unchanged when t3:chat is absent", () => {
    const empty: ReadonlyArray<string> = [];
    const custom: ReadonlyArray<string> = ["ops", "urgent"];

    const emptyResult = withoutChatThreadTag(empty);
    assert.strictEqual(emptyResult.tags, empty);
    assert.isTrue(Object.hasOwn(emptyResult, "tags"));

    const customResult = withoutChatThreadTag(custom);
    assert.strictEqual(customResult.tags, custom);
  });
});
