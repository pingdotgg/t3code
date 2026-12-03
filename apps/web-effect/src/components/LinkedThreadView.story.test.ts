import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Component } from "effect/ui";
import { Story } from "effect/ui/testing";

import {
  LinkedThreadView,
  LinkedThreadViewMessage,
  RetryLinkedThread,
} from "./LinkedThreadView.ts";

const props = {
  viaEnvironmentId: EnvironmentId.make("via"),
  viaLabel: "Studio",
  linkedEnvironmentId: EnvironmentId.make("linked"),
  threadId: ThreadId.make("thread-1"),
  theme: "dark" as const,
};

describe("LinkedThreadView", () => {
  it.effect("reads the stopped thread again on Try again", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(LinkedThreadView, props);
      s.keepPending("names").loaded("thread", { detail: null, working: false, error: "gone" });

      s.send(LinkedThreadViewMessage.PressedRetry()).expectExact(RetryLinkedThread);
      assert.deepStrictEqual(s.pending[0]?.command.args, {
        environmentId: props.viaEnvironmentId,
        linkedEnvironmentId: props.linkedEnvironmentId,
        threadId: props.threadId,
      });
      s.resolve(RetryLinkedThread, Component.noop);
    }),
  );
});
