import { Component } from "effect/ui";
import { Locator } from "effect/ui/testing";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { ThreadId, type WorktreeSetupSnapshot } from "@t3tools/contracts";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { ObserveVisibleAnimation } from "../../lib/visibleAnimation.ts";
import * as ThreadApiFixtures from "../../services/ThreadApi.test-fixtures.ts";
import {
  CancelWorktreeSetup,
  WorktreeSetupCard,
  WorktreeSetupCardEvents,
} from "./WorktreeSetupCard.ts";

const threadId = ThreadId.make("thread-setup");

const stage = (
  id: WorktreeSetupSnapshot["stages"][number]["id"],
  status: WorktreeSetupSnapshot["stages"][number]["status"],
  tail: ReadonlyArray<string> = [],
) => ({
  id,
  status,
  startedAt: status === "pending" ? null : "2026-12-01T10:00:00.000Z",
  endedAt: status === "running" || status === "pending" ? null : "2026-12-01T10:00:03.000Z",
  percent: null,
  detail: null,
  tail,
});

const snapshot = (
  phase: WorktreeSetupSnapshot["phase"],
  script: WorktreeSetupSnapshot["stages"][number]["status"],
  tail: ReadonlyArray<string>,
): WorktreeSetupSnapshot => ({
  threadId,
  phase,
  startedAt: "2026-12-01T10:00:00.000Z",
  endedAt: phase === "running" ? null : "2026-12-01T10:00:05.000Z",
  branch: "t3code/setup-demo",
  baseRef: "main",
  worktreePath: "/work/demo-worktree",
  setupScript: { name: "Install deps", command: "pnpm install", terminalId: "setup-1" },
  stages: [
    stage("fetch", "done"),
    stage("checkout", "done"),
    stage("setup-script", script, tail),
    stage("agent", "pending"),
  ],
  error: null,
  sequence: 3,
});

const button = (name: string) => HtmlLocator.role("button", { name });

it.effect("a running setup shows its script's output and offers Cancel and Open terminal", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(WorktreeSetupCard, {
      threadId,
      snapshot: snapshot("running", "running", ["resolving", "fetching", "linking"]),
      embedded: false,
    });
    // The running stage's shimmer runs only while it is on screen.
    s.expectMount(ObserveVisibleAnimation({}))
      .expect(Locator.text("linking"))
      .toExist()
      .click(button("Open terminal"))
      .emitted(WorktreeSetupCardEvents.RequestedOpenSetupTerminal({ terminalId: "setup-1" }))
      .click(button("Details"))
      .expect(Locator.text("pnpm install"))
      .toExist()
      .click(button("Cancel"))
      .expectExact(CancelWorktreeSetup.make({ threadId }))
      .resolve(CancelWorktreeSetup, Component.noop);
  }).pipe(Effect.provide(ThreadApiFixtures.layerMemory)),
);

it.effect("a failed setup script keeps its last output and drops Cancel", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(WorktreeSetupCard, {
      threadId,
      snapshot: snapshot("done", "failed", ["ERR! missing package"]),
      embedded: false,
    });
    s.expect(Locator.text("ERR! missing package"))
      .toExist()
      .expect(button("Cancel"))
      .toBeAbsent()
      .expect(button("Open terminal"))
      .toExist();
  }).pipe(Effect.provide(ThreadApiFixtures.layerMemory)),
);

it.effect("once the agent has started, a finished setup folds to one summary row", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(WorktreeSetupCard, {
      threadId,
      snapshot: snapshot("done", "failed", ["ERR! missing package"]),
      embedded: true,
    });
    s.expect(Locator.text("Worktree ready, setup script failed"))
      .toExist()
      .expect(Locator.text("Install deps"))
      .toBeAbsent();
  }).pipe(Effect.provide(ThreadApiFixtures.layerMemory)),
);
