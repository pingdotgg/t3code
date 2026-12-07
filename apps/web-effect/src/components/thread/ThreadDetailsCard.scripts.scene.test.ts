import { DEFAULT_CLIENT_SETTINGS, ProjectId, ThreadId } from "@t3tools/contracts";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { assert, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { AtomRegistry } from "effect/reactivity";

import { memoryStorage } from "../../domain/composer/appsWebDrafts.test-fixtures.ts";
import { I18n } from "../../i18n/I18n.ts";
import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import { FitDetailsDensity } from "./details/detailsDensity.ts";
import { StoredLastInvokedScripts } from "./lastInvokedScripts.ts";
import {
  ThreadDetailsIssuesExpanded,
  ThreadDetailsPullRequestsExpanded,
} from "./threadDetailsExpanded.ts";
import { ThreadDetailsCard } from "./ThreadDetailsCard.ts";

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

it.effect("the project's last run script is read from and saved to apps/web's key", () =>
  Effect.gen(function* () {
    // What apps/web's useLocalStorage writes after running Test.
    const { storage, values } = memoryStorage({ [KEY]: JSON.stringify({ "project-1": "test" }) });
    vi.stubGlobal("window", { localStorage: storage });
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
    const registry = AtomRegistry.make();
    assert.deepStrictEqual(registry.get(StoredLastInvokedScripts.atom), { "project-1": "test" });
    registry.set(StoredLastInvokedScripts.atom, { "project-1": "dev" });
    assert.deepStrictEqual(JSON.parse(values.get(KEY) ?? "null"), { "project-1": "dev" });
  }),
);

it.effect("the scripts row leads with the script the project ran last", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(ThreadDetailsCard, props);
    s.shared(I18n, { locale: "en" })
      .shared(StoredLastInvokedScripts, { "project-1": "test" })
      .shared(ThreadDetailsPullRequestsExpanded, false)
      .shared(ThreadDetailsIssuesExpanded, false)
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
  }),
);
