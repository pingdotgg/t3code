import * as Component from "effect/ui/Component";
import * as Locator from "effect/ui/testing/Locator";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlScene from "effect/ui/html/testing/HtmlScene";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { type WorktreeSetupSnapshot } from "@t3tools/contracts/worktreeSetup";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { ObserveVisibleAnimation } from "../../lib/visibleAnimation.ts";
import { makePlayApp } from "../../../testkit/PlayApp.ts";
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
      environmentId: null,
      threadId,
      snapshot: snapshot("running", "running", ["resolving", "fetching", "linking"]),
      embedded: false,
    });
    // The running stage's shimmer runs only while it is on screen.
    s.expectMount(ObserveVisibleAnimation({}))
      .expect(Locator.text("linking", { exact: false }))
      .toExist()
      .click(button("Open terminal"))
      .emitted(WorktreeSetupCardEvents.RequestedOpenSetupTerminal({ terminalId: "setup-1" }))
      .click(button("Details"))
      .expect(Locator.text("pnpm install", { exact: false }))
      .toExist()
      .click(button("Cancel"))
      .expectExact(CancelWorktreeSetup.make({ threadId }))
      .resolve(CancelWorktreeSetup, Component.noop);
  }).pipe(Effect.provide(makePlayApp())),
);

it.effect(
  "while the server checks the project, the card names the project and offers no Cancel, as apps/web (#54929)",
  () =>
    Effect.gen(function* () {
      const checking = snapshot("running", "pending", []);
      const s = yield* HtmlScene.make(WorktreeSetupCard, {
        environmentId: null,
        threadId,
        snapshot: {
          ...checking,
          branch: null,
          baseRef: null,
          worktreePath: null,
          setupScript: null,
          stages: [stage("check-project", "running"), ...checking.stages],
        },
        embedded: false,
        projectRoot: "/work/demo",
      });
      s.expectMount(ObserveVisibleAnimation({}))
        .expect(button("Cancel"))
        .toBeAbsent()
        .click(button("Details"))
        .expect(Locator.text("/work/demo", { exact: false }))
        .toExist();
    }).pipe(Effect.provide(makePlayApp())),
);

it.effect("a failed setup script keeps its last output and drops Cancel", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(WorktreeSetupCard, {
      environmentId: null,
      threadId,
      snapshot: snapshot("done", "failed", ["ERR! missing package"]),
      embedded: false,
    });
    s.expect(Locator.text("ERR! missing package", { exact: false }))
      .toExist()
      .expect(button("Cancel"))
      .toBeAbsent()
      .expect(button("Open terminal"))
      .toExist();
  }).pipe(Effect.provide(makePlayApp())),
);

it.effect(
  "a folded failed setup shows its exit status and output in Details, as apps/web (#60807)",
  () =>
    Effect.gen(function* () {
      const failed = snapshot("done", "failed", ["ERR! missing package"]);
      const s = yield* HtmlScene.make(WorktreeSetupCard, {
        environmentId: null,
        threadId,
        snapshot: {
          ...failed,
          stages: failed.stages.map((entry) =>
            entry.id === "setup-script" ? { ...entry, detail: "exit 1" } : entry,
          ),
        },
        embedded: true,
      });
      s.click(button("Details"))
        .expect(Locator.text("exit 1", { exact: false }))
        .toExist()
        .expect(Locator.text("ERR! missing package", { exact: false }))
        .toExist();
    }).pipe(Effect.provide(makePlayApp())),
);
