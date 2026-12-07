import { DEFAULT_CLIENT_SETTINGS, ProjectId, ThreadId } from "@t3tools/contracts";
import { Component } from "effect/ui";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import type { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { I18n } from "../../i18n/I18n.ts";
import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import { FitDetailsDensity } from "./details/detailsDensity.ts";
import { ThreadDetailsCard, UpdateItemSettings } from "./ThreadDetailsCard.ts";
import { StoredLastInvokedScripts } from "./lastInvokedScripts.ts";

const props = {
  threadId: ThreadId.make("thread-1"),
  environmentId: memoryEnvironmentId,
  cwd: "/repo",
  environmentLabel: "Local",
  scripts: [],
  belowFind: false,
  branch: "t3/feature",
  worktreePath: null,
};

const grips = (root: Locator.Node) =>
  HtmlLocator.queryAllByRole(root, "button", { name: /^Move /, hidden: true }).map((grip) =>
    HtmlLocator.nameOf(root, grip).slice("Move ".length),
  );

const REST = [
  "git",
  "repositories",
  "servers",
  "automations",
  "relationships",
  "tasks",
  "usage",
  "context",
  "machineLoad",
];

it.effect("draws blocks in the saved order and saves a dropped or arrow-key move", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(ThreadDetailsCard, props);
    s.shared(I18n, { locale: "en" })
      .shared(StoredLastInvokedScripts, {})
      .keepPending("vcs")
      .keepPending("access")
      .keepPending("config")
      .keepPending("remoteOpen")
      .keepPending("remoteEditors")
      .keepPending("relations")
      .keepPending("facts")
      .loaded("settings", {
        ...DEFAULT_CLIENT_SETTINGS,
        threadDetailsOrder: ["scripts", "environment", "openIn", "branch", ...REST],
      })
      .expectMount(FitDetailsDensity({ density: "full" }));
    assert.deepStrictEqual(grips(s.current.root).slice(0, 4), [
      "Project scripts",
      "Environment and worktree",
      "Open in editor",
      "Branch and pull request",
    ]);

    // Dropping Project scripts on Open in editor restores the default, which saves as [].
    s.drop(HtmlLocator.role("button", { name: "Move Open in editor" }), {
      data: { "application/x-t3-thread-details-block": "scripts" },
    })
      .expectExact(UpdateItemSettings.make({ patch: { threadDetailsOrder: [] } }))
      .resolve(UpdateItemSettings, Component.noop);

    s.keydown(HtmlLocator.role("button", { name: "Move Environment and worktree" }), "ArrowDown")
      .expectExact(
        UpdateItemSettings.make({
          patch: { threadDetailsOrder: ["scripts", "openIn", "environment", "branch", ...REST] },
        }),
      )
      .resolve(UpdateItemSettings, Component.noop);
  }),
);

it.effect(
  "offers Initialize Git for a plain folder only while its project tracks no repositories",
  () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ThreadDetailsCard, {
        ...props,
        threadId: null,
        projectId: ProjectId.make("project-1"),
      });
      s.shared(StoredLastInvokedScripts, {}).expectMount(FitDetailsDensity({ density: "full" }));
      s.shared(I18n, { locale: "en" })
        .keepPending("access")
        .keepPending("config")
        .keepPending("remoteOpen")
        .keepPending("remoteEditors")
        .keepPending("settings")
        .loaded("vcs", {
          isRepo: false,
          hasPrimaryRemote: false,
          isDefaultRef: false,
          refName: null,
          hasWorkingTreeChanges: false,
          workingTree: { files: [], insertions: 0, deletions: 0 },
          hasUpstream: false,
          aheadCount: 0,
          behindCount: 0,
          pr: null,
        })
        .loaded("tracksFolders", true)
        .expect(HtmlLocator.role("button", { name: "Initialize Git" }))
        .toBeAbsent();
      s.loaded("tracksFolders", false)
        .expect(HtmlLocator.role("button", { name: "Initialize Git" }))
        .toExist();
    }),
);

it.effect("draws the agent tasks block only when it is turned on and the agent has a list", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(ThreadDetailsCard, props);
    const tasksBlock = HtmlLocator.role("button", { name: "Move Agent tasks" });
    s.shared(I18n, { locale: "en" })
      .shared(StoredLastInvokedScripts, {})
      .keepPending("vcs")
      .keepPending("access")
      .keepPending("config")
      .keepPending("remoteOpen")
      .keepPending("remoteEditors")
      .keepPending("relations")
      .keepPending("facts")
      .loaded("settings", DEFAULT_CLIENT_SETTINGS)
      .expectMount(FitDetailsDensity({ density: "full" }))
      .expect(tasksBlock)
      .toBeAbsent();

    s.loaded("settings", { ...DEFAULT_CLIENT_SETTINGS, threadDetailsItems: { tasks: true } })
      .loaded("taskList", null)
      .expect(tasksBlock)
      .toBeAbsent()
      .loaded("taskList", {
        steps: [{ id: "1", text: "Write the fix", status: "running" }],
      })
      .expect(tasksBlock)
      .toExist();
  }),
);
