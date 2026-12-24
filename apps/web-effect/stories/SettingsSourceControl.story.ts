import { IssueTrackerKind } from "@t3tools/contracts/issue";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import { scopeProjectKey } from "../src/components/settings/CoreScopeSentence.ts";
import type { ProjectItem } from "../src/model.ts";
import { makePlayApp, PlayServers, PRIMARY_ENVIRONMENT_ID } from "../testkit/PlayApp.ts";

const projectKey = scopeProjectKey({
  environmentId: PRIMARY_ENVIRONMENT_ID,
  id: ProjectId.make("proj-1"),
  workspaceRoot: "/workspace/codething-mvp",
} as ProjectItem);

const LINEAR = IssueTrackerKind.make("linear");
const sourceControlApp = (url: string) =>
  Layer.mergeAll(
    makePlayApp({
      url,
      primary: {
        issues: {
          trackers: {
            trackers: [
              {
                tracker: LINEAR,
                displayName: "Linear",
                host: "linear.app",
                scopeNoun: "team",
                credential: { label: "Personal API key", helpUrl: null },
                connected: false,
                account: null,
                detail: null,
                scopes: [],
              },
            ],
            bindings: {},
          },
          credentials: {
            linear: {
              account: "dev@example.com",
              scopes: [{ key: "ENG", name: "Engineering" }],
            },
          },
        },
      },
    }),
    TestGlobalEvents.layer,
  );

it.effect("a GitHub token saves, and a Linear key connects and binds a project to a team", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(HtmlLocator.role("button", { name: "Toggle GitHub details" }));
    yield* play.type(HtmlLocator.label("GitHub token"), "ghp_secret");
    yield* play.click(HtmlLocator.role("button", { name: "Save" }));
    yield* play.expect(Locator.text("Saved for github.com.")).toExist();

    // A tracker key commits like a draft field.
    yield* play.click(HtmlLocator.role("button", { name: "Toggle Linear details" }));
    yield* play.change(HtmlLocator.label("Personal API key"), "lin_api_key");
    yield* play
      .expect(
        Locator.text(
          "Connected as dev@example.com · no projects linked yet. Link one to a Linear team to list its issues.",
        ),
      )
      .toExist();
    const picker = HtmlLocator.role("button", { name: "Linear team for codething-mvp" });
    yield* play.expect(picker).toHaveText("Not bound");
    yield* play.click(picker);
    yield* play.click(HtmlLocator.role("menuitemcheckbox", { name: "Engineering (ENG)" }));
    yield* play.expect(Locator.text("Connected as dev@example.com · 1 project linked")).toExist();
    yield* play.expect(picker).toHaveText("Engineering");
  }).pipe(Effect.provide(sourceControlApp("/settings/source-control"))),
);

it.effect(
  "source control shows its account, turns off offering GitHub, opens a writer model, and saves a project's auto pull as its override",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      const host = (yield* PlayServers).primary.host;
      yield* play.click(
        HtmlLocator.role("button", { name: "Toggle source control account visibility" }),
      );
      yield* play.expect(Locator.text("octocat")).toExist();
      const offer = (checked: boolean) =>
        HtmlLocator.role("switch", {
          name: "Offer GitHub when adding or publishing a project",
          checked,
        });
      yield* play.click(offer(true));
      yield* play.expect(offer(false)).toExist();

      yield* play.click(HtmlLocator.role("button", { name: "Advanced" }));
      yield* play.click(
        HtmlLocator.role("switch", { name: "Use a separate source control writer model" }),
      );
      yield* play
        .expect(HtmlLocator.role("button", { name: "Source control writer model" }))
        .toExist();

      yield* router.push(
        AppRoute.SettingsSection({
          params: { section: "source-control" },
          search: { project: projectKey },
        }),
      );
      yield* play.click(HtmlLocator.role("switch", { name: "Default automatic pull" }));
      const settings = host.serverConfig.settings;
      assert.isFalse(settings.defaultAutoPull);
      assert.isTrue(settings.projectSettingsOverrides[ProjectId.make("proj-1")]?.defaultAutoPull);
    }).pipe(Effect.provide(sourceControlApp("/settings/source-control"))),
);
