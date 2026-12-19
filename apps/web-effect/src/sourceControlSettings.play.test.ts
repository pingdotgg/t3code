import { ProjectId, ProviderInstanceId } from "@t3tools/contracts";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { scopeProjectKey } from "./components/settings/CoreScopeSentence.ts";
import { SettingsSectionProps } from "./components/settings/SettingsSectionProps.ts";
import { SourceControlSettings } from "./components/settings/SourceControlSettings.ts";
import { underI18n } from "./i18n/I18n.test-fixtures.ts";
import * as SettingsCoreApi from "./services/SettingsCoreApi.ts";
import * as SettingsAgentsApiFixtures from "./services/SettingsAgentsApi.test-fixtures.ts";
import { memoryEnvironmentId } from "./services/T3Server.test-fixtures.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";

const project = {
  id: ProjectId.make("project-1"),
  environmentId: memoryEnvironmentId,
  title: "codething",
  workspaceRoot: "/repo",
  defaultProvider: ProviderInstanceId.make("codex"),
  defaultModel: "gpt-5",
};

const props: SettingsSectionProps = {
  serverSummary: { cwd: "/repo", environmentId: memoryEnvironmentId, providers: [] },
  projects: [project],
  environmentId: null,
};

const testLayer = () => LayersFixtures.makeTestWith({}, SettingsAgentsApiFixtures.makeMemory());

it.effect("source control: a token saves, a tracker key commits, scopes pick by menu", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(SourceControlSettings), props);

    yield* play.click(HtmlLocator.role("button", { name: "Toggle GitHub details" }));
    yield* play.type(HtmlLocator.label("GitHub token"), "ghp_secret");
    yield* play.click(HtmlLocator.role("button", { name: "Save" }));
    yield* play.expect(Locator.text("Saved for github.com.")).toExist();

    // apps/web's SecretInput: no Save button, the key commits like a draft field.
    yield* play.click(HtmlLocator.role("button", { name: "Toggle Linear details" }));
    yield* play.change(HtmlLocator.label("Personal API key"), "lin_api_key");
    yield* play
      .expect(
        Locator.text(
          "Connected as dev@example.com · no projects linked yet. Link one to a Linear team to list its issues.",
        ),
      )
      .toExist();

    const picker = HtmlLocator.role("button", { name: "Linear team for codething" });
    yield* play.expect(picker).toHaveText("Not bound");
    yield* play.click(picker);
    yield* play.click(HtmlLocator.role("menuitemcheckbox", { name: "Engineering (ENG)" }));
    yield* play.expect(Locator.text("Connected as dev@example.com · 1 project linked")).toExist();
    yield* play.expect(picker).toHaveText("Engineering");
  }).pipe(Effect.provide(testLayer())),
);

it.effect("source control: with a project picked, repository defaults save as its override", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(SourceControlSettings), {
      ...props,
      projectScope: scopeProjectKey(project),
    });

    yield* play
      .expect(
        Locator.text(
          "Keeps this project's default branch current when the checkout has no local changes or commits.",
        ),
      )
      .toExist();
    yield* play.click(HtmlLocator.role("switch", { name: "Default automatic pull" }));

    const settings = yield* Effect.flatMap(SettingsCoreApi.SettingsCoreApi, (core) =>
      core.serverState.pipe(
        Stream.runHead,
        Effect.map((state) => Option.getOrThrow(state).settings),
      ),
    );
    assert.isFalse(settings.defaultAutoPull);
    assert.isTrue(settings.projectSettingsOverrides[project.id]?.defaultAutoPull);
  }).pipe(Effect.provide(testLayer())),
);

it.effect("source control: a separate writer model opens the model and effort pickers", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(SourceControlSettings), props);

    yield* play.click(HtmlLocator.role("button", { name: "Advanced" }));
    yield* play.click(
      HtmlLocator.role("switch", { name: "Use a separate source control writer model" }),
    );
    yield* play
      .expect(HtmlLocator.role("button", { name: "Source control writer model" }))
      .toExist();
  }).pipe(Effect.provide(testLayer())),
);
