import {
  ASSISTANT_CITATION_CONTEXT_LENGTH,
  ASSISTANT_CITATION_MAX_COMMENT_LENGTH,
  ASSISTANT_CITATION_MAX_ID_LENGTH,
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  type AssistantCitation,
} from "@t3tools/contracts/assistantCitations";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";

import {
  citationFromHash,
  citationPath,
  navigateToPath,
  popoutCitationLocations,
  registerPopoutRoute,
  threadPath,
} from "./citations.ts";

it("Go to source works for the longest Chinese, Japanese and Korean quotes, as apps/web (#51730)", () => {
  // Each CJK character percent-encodes to nine href characters before base64url.
  const cjk = (length: number) => "引".repeat(length);
  const longest: AssistantCitation = {
    version: 1,
    environmentId: EnvironmentId.make(cjk(ASSISTANT_CITATION_MAX_ID_LENGTH)),
    threadId: ThreadId.make(cjk(ASSISTANT_CITATION_MAX_ID_LENGTH)),
    messageId: MessageId.make(cjk(ASSISTANT_CITATION_MAX_ID_LENGTH)),
    text: cjk(ASSISTANT_CITATION_MAX_TEXT_LENGTH),
    comment: cjk(ASSISTANT_CITATION_MAX_COMMENT_LENGTH),
    start: 0,
    end: ASSISTANT_CITATION_MAX_TEXT_LENGTH,
    prefix: cjk(ASSISTANT_CITATION_CONTEXT_LENGTH),
    suffix: cjk(ASSISTANT_CITATION_CONTEXT_LENGTH),
  };
  const path = citationPath(longest);
  assert.deepStrictEqual(citationFromHash(path.slice(path.indexOf("#"))), longest);
});

it.effect(
  "a quote of a thread in its own window shows there and leaves the main window's URL alone, as apps/web (#51939)",
  () =>
    Effect.gen(function* () {
      const pushState = vi.fn();
      vi.stubGlobal("window", { location: { origin: "http://localhost" }, history: { pushState } });
      const reveal = vi.fn();
      const pathname = threadPath("env-1", "thread-1");
      const unregister = registerPopoutRoute(pathname, reveal);
      try {
        const reader = yield* popoutCitationLocations(pathname).pipe(
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        navigateToPath(`${pathname}#assistant-citation=abc`);
        assert.deepStrictEqual(yield* Fiber.join(reader), [
          { pathname, hash: "#assistant-citation=abc" },
        ]);
        assert.strictEqual(reveal.mock.calls.length, 1);
        assert.strictEqual(pushState.mock.calls.length, 0);
      } finally {
        unregister();
        vi.unstubAllGlobals();
      }
    }),
);
