import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import { EnvironmentId, ProjectId, RepositoryIdentity } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { DEFAULT_PROJECT_GROUPING, historyProjectKeyOf } from "../../lib/projectGroups.ts";
import type { ProjectItem } from "../../model.ts";
import {
  appsWebHistoryFor,
  ImportAppsWebHistory,
  recordVisit,
  withAppsWebHistory,
} from "./browserHistory.ts";

// As apps/web's browserHistoryStore keeps it (its IndexedDB record, or this localStorage file).
const history = {
  byProjectKey: {
    "github.com/acme/app": [
      { url: "http://localhost:5173/", lastVisitedAt: 100, title: "Dashboard" },
      { url: "http://user:secret@localhost:5173/settings", lastVisitedAt: 300 },
      { url: "not a url", lastVisitedAt: 50 },
      { url: "http://localhost:5173/", lastVisitedAt: 20 },
    ],
    "github.com/acme/other": [{ url: "http://localhost:3000/", lastVisitedAt: 900 }],
  },
  projectKeyByThreadKey: { "env-1:thread-1": "github.com/acme/app" },
};

const identity = Schema.decodeSync(RepositoryIdentity)({
  canonicalKey: "github.com/acme/app",
  locator: { source: "git-remote", remoteName: "origin", remoteUrl: "git@github.com:acme/app.git" },
});

describe("apps/web's browser history", () => {
  it("gives the thread's project's visits, newest first, one per page, without credentials", () => {
    assert.deepStrictEqual(appsWebHistoryFor([history], "thread-1"), [
      { url: "http://localhost:5173/settings", lastVisitedAt: 300 },
      { url: "http://localhost:5173/", lastVisitedAt: 100, title: "Dashboard" },
    ]);
    // A thread apps/web never registered has no project to read.
    assert.deepStrictEqual(appsWebHistoryFor([history], "thread-2"), []);
  });

  it("is kept by project group, so every project of the group finds it", () => {
    const project = (environment: string, root: string): ProjectItem => ({
      id: ProjectId.make("p"),
      environmentId: EnvironmentId.make(environment),
      title: "app",
      workspaceRoot: root,
      repositoryIdentity: identity,
      defaultProvider: null,
      defaultModel: null,
    });
    const keys = [project("laptop", "/repo/app"), project("build-box", "/srv/app")].map((row) =>
      historyProjectKeyOf(row, DEFAULT_PROJECT_GROUPING),
    );
    assert.deepStrictEqual(keys, ["github.com/acme/app", "github.com/acme/app"]);
    // A thread apps/web never registered still finds its group's history.
    assert.lengthOf(appsWebHistoryFor([history], "thread-2", keys[0]!), 2);
  });

  it("joins this app's own visits, the newest of each page kept", () => {
    assert.deepStrictEqual(
      withAppsWebHistory(
        [{ url: "http://localhost:5173/", lastVisitedAt: 500 }],
        appsWebHistoryFor([history], "thread-1"),
      ),
      [
        { url: "http://localhost:5173/", lastVisitedAt: 500 },
        { url: "http://localhost:5173/settings", lastVisitedAt: 300 },
      ],
    );
  });

  it.effect("is read on a history's first use here, and not once this app keeps its own", () =>
    Effect.gen(function* () {
      const values = new Map([
        ["t3code:browser-history:v1", JSON.stringify({ state: history, version: 1 })],
      ]);
      vi.stubGlobal("window", {
        localStorage: { getItem: (key: string) => values.get(key) ?? null },
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
      const imported = yield* ImportAppsWebHistory.make({
        key: "project:project-1",
        threadId: "thread-1",
        projectKey: null,
      }).effect;
      assert.lengthOf(imported, 2);
      values.set("t3code.effect.browserHistory:project:project-1", "[]");
      const again = yield* ImportAppsWebHistory.make({
        key: "project:project-1",
        threadId: "thread-1",
        projectKey: null,
      }).effect;
      assert.deepStrictEqual(again, []);
    }).pipe(Effect.scoped),
  );

  it("keeps a page opened at [::] or 127.0.0.1 as the same visit as localhost, as apps/web (#51752)", () => {
    const first = recordVisit([], "http://localhost:5173/app", 100);
    const wildcard = recordVisit(first, "http://[::]:5173/app", 200);
    assert.deepStrictEqual(wildcard, [{ url: "http://localhost:5173/app", lastVisitedAt: 200 }]);
    const loopback = recordVisit(wildcard, "http://127.0.0.1:5173/app", 300);
    assert.deepStrictEqual(loopback, [{ url: "http://localhost:5173/app", lastVisitedAt: 300 }]);
    // A LAN address is another page.
    assert.lengthOf(recordVisit(loopback, "http://192.168.1.5:5173/app", 400), 2);
  });
});
