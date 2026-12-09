import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ChromeExtensionBroker from "./ChromeExtensionBroker.ts";
import { releaseIfOwnChat, runEnded } from "./ChromeTabRelease.ts";

const shells: Record<string, { readonly title: string; readonly parent: string | null }> = {
  chat: { title: "Fix checkout bug", parent: null },
  helper: { title: "Check sizes", parent: "chat" },
};

const setup = Effect.gen(function* () {
  const released = yield* Ref.make<ReadonlyArray<string>>([]);
  const layer = Layer.mergeAll(
    Layer.mock(ChromeExtensionBroker.ChromeExtensionBroker)({
      releaseChat: (chat) => Ref.update(released, (all) => [...all, chat.id]),
    }),
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: (threadId) => {
        const shell = shells[threadId];
        return Effect.succeed(
          shell === undefined
            ? null
            : ({
                id: threadId,
                title: shell.title,
                lineage:
                  shell.parent === null
                    ? { relationshipToParent: null, parentThreadId: null }
                    : { relationshipToParent: "subagent", parentThreadId: shell.parent },
              } as never),
        );
      },
    }),
  );
  return {
    released,
    release: (threadId: string) => releaseIfOwnChat(threadId).pipe(Effect.provide(layer)),
  };
});

describe("ChromeTabRelease", () => {
  it("treats every finished run as ended, and waiting or running ones as still going", () => {
    for (const status of [
      "completed",
      "interrupted",
      "failed",
      "cancelled",
      "rolled_back",
    ] as const) {
      expect(runEnded(status)).toBe(true);
    }
    for (const status of ["preparing", "queued", "starting", "running", "waiting"] as const) {
      expect(runEnded(status)).toBe(false);
    }
  });

  it.effect("releases a chat's tabs when its own turn ends", () =>
    Effect.gen(function* () {
      const { released, release } = yield* setup;
      yield* release("chat");
      expect(yield* Ref.get(released)).toEqual(["chat"]);
    }),
  );

  it.effect("keeps the parent chat's tabs while a subagent's turn ends", () =>
    Effect.gen(function* () {
      const { released, release } = yield* setup;
      yield* release("helper");
      expect(yield* Ref.get(released)).toEqual([]);
    }),
  );
});
