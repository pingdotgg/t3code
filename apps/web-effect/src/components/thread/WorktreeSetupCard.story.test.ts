import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { type WorktreeSetupSnapshot } from "@t3tools/contracts/worktreeSetup";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Component from "effect/ui/Component";
import * as Story from "effect/ui/testing/Story";

import {
  CancelWorktreeSetup,
  WorktreeSetupCard,
  WorktreeSetupCardEvents,
  WorktreeSetupCardMessage,
} from "./WorktreeSetupCard.ts";

const threadId = ThreadId.make("thread-1");
const running: WorktreeSetupSnapshot = {
  threadId,
  phase: "running",
  startedAt: "2026-12-01T10:00:00.000Z",
  endedAt: null,
  branch: "t3code/fix-it",
  baseRef: "main",
  worktreePath: "/worktrees/fix-it",
  setupScript: { name: "Install", command: "pnpm install", terminalId: "setup-1" },
  stages: [],
  error: null,
  sequence: 3,
};

describe("WorktreeSetupCard", () => {
  it.effect("cancels the setup it shows and opens its script's terminal", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(WorktreeSetupCard, {
        environmentId: null,
        threadId,
        snapshot: running,
        embedded: false,
      });
      s.send(WorktreeSetupCardMessage.PressedCancel()).expectExact(
        CancelWorktreeSetup.make({ threadId }),
      );
      s.resolve(CancelWorktreeSetup, Component.noop);

      s.send(WorktreeSetupCardMessage.PressedOpenTerminal({ terminalId: "setup-1" })).emitted(
        WorktreeSetupCardEvents.RequestedOpenSetupTerminal({ terminalId: "setup-1" }),
      );

      s.send(WorktreeSetupCardMessage.ToggledDetails());
      assert.isTrue(s.model.detailsOpen);
    }),
  );
});
