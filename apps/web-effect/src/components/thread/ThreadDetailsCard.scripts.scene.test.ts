import { DEFAULT_CLIENT_SETTINGS, ProjectId, ThreadId } from "@t3tools/contracts";
import { Component } from "effect/ui";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { assert, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { memoryStorage } from "../../domain/composer/appsWebDrafts.test-fixtures.ts";
import { I18n } from "../../i18n/I18n.ts";
import { PersistStoredValue } from "../../lib/storage.ts";
import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import { FitDetailsDensity } from "./details/detailsDensity.ts";
import { ThreadDetailsCard, ThreadDetailsCardEvents } from "./ThreadDetailsCard.ts";

const KEY = "t3code:last-invoked-script-by-project";

const props = {
  threadId: ThreadId.make("thread-1"),
  environmentId: memoryEnvironmentId,
  projectId: ProjectId.make("project-1"),
  cwd: "/repo",
  environmentLabel: "Local",
  scripts: [
    { id: "dev", name: "Dev", command: "vp run dev" },
    { id: "test", name: "Test", command: "vp test" },
  ],
  belowFind: false,
  branch: "t3/feature",
  worktreePath: null,
};

it.effect("the scripts row leads with the script the project ran last, in either app", () =>
  Effect.gen(function* () {
    // What apps/web's useLocalStorage writes after running Test.
    const { storage } = memoryStorage({ [KEY]: JSON.stringify({ "project-1": "test" }) });
    vi.stubGlobal("window", { localStorage: storage });
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));

    const s = yield* HtmlScene.make(ThreadDetailsCard, props);
    s.shared(I18n, { locale: "en" })
      .keepPending("vcs")
      .keepPending("access")
      .keepPending("config")
      .keepPending("remoteOpen")
      .keepPending("remoteEditors")
      .keepPending("relations")
      .keepPending("facts")
      .keepPending("tracksFolders")
      .loaded("settings", DEFAULT_CLIENT_SETTINGS)
      .expectMount(FitDetailsDensity({ density: "full" }));
    const run = (name: string) =>
      HtmlLocator.queryAllByRole(s.current.root, "button", { name, hidden: true }).length;
    assert.strictEqual(run("Run Test"), 1);
    assert.strictEqual(run("Run Dev"), 0);

    // Running it writes the key back in apps/web's shape.
    s.click(HtmlLocator.role("button", { name: "Run Test", hidden: true }))
      .expectExact(PersistStoredValue.make({ key: KEY, value: '{"project-1":"test"}' }))
      .emitted(ThreadDetailsCardEvents.RequestedRunScript({ command: "vp test" }))
      .resolve(PersistStoredValue, Component.noop);
  }),
);
