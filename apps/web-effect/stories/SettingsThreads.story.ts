import { DEFAULT_SERVER_SETTINGS, ProjectId, ProviderInstanceId } from "@t3tools/contracts";
import { Router } from "effect/ui";
import { HtmlLocator, HtmlPlay, TestGlobalEvents } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import { scopeProjectKey } from "../src/components/settings/CoreScopeSentence.ts";
import type { ProjectItem } from "../src/model.ts";
import { codex, provider } from "../testkit/fixtures/ServerData.ts";
import { makePlayApp, PlayServers, PRIMARY_ENVIRONMENT_ID } from "../testkit/PlayApp.ts";

const settingsApp = (url: string) => Layer.mergeAll(makePlayApp({ url }), TestGlobalEvents.layer);

it.effect(
  "the Threads page saves its switches, fields, model and snooze options on the server",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const host = (yield* PlayServers).primary.host;
      yield* play.expect(Locator.text("Auto-settle merged threads")).toExist();
      yield* play.click(HtmlLocator.role("switch", { name: "Resume after usage limits" }));
      yield* play
        .expect(HtmlLocator.role("switch", { name: "Resume after usage limits", checked: true }))
        .toExist();
      yield* play.click(HtmlLocator.role("switch", { name: "Auto-settle inactive threads" }));
      yield* play.expect(Locator.text("Days of inactivity before auto-settle")).toBeAbsent();
      yield* play.change(HtmlLocator.label("Add project base directory"), "~/code");
      yield* play.click(HtmlLocator.role("button", { name: "Remove snooze option 1" }));
      yield* play.click(HtmlLocator.role("button", { name: "Reset snooze options to default" }));

      const settings = host.serverConfig.settings;
      assert.isTrue(settings.autoResumeLimitedThreads);
      assert.isNull(settings.sidebarAutoSettleAfterDays);
      assert.strictEqual(settings.addProjectBaseDirectory, "~/code");
      assert.deepStrictEqual(settings.snoozePresets, DEFAULT_SERVER_SETTINGS.snoozePresets);
    }).pipe(Effect.provide(settingsApp("/settings/threads"))),
);

it.effect("a second quick toggle stays on while the first one's save answers", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const settings = (yield* PlayServers).primary.settings;
    const resume = (checked: boolean) =>
      HtmlLocator.role("switch", { name: "Resume after usage limits", checked });
    const autoSettle = (checked: boolean) =>
      HtmlLocator.role("switch", { name: "Auto-settle inactive threads", checked });
    yield* play.expect(resume(false)).toExist();
    yield* play.expect(autoSettle(true)).toExist();
    settings.holdWrites();
    yield* play.click(resume(false));
    yield* play.click(autoSettle(true));
    for (let write = 0; write < 2; write++) {
      yield* settings.releaseWrite;
      yield* play.expect(resume(true)).toExist();
      yield* play.expect(autoSettle(false)).toExist();
    }
  }).pipe(Effect.provide(settingsApp("/settings/threads"))),
);

const claude = provider({
  instanceId: "claude",
  displayName: "Claude",
  models: [{ slug: "claude-haiku", name: "Claude Haiku", isCustom: false, capabilities: null }],
});
const projectKey = scopeProjectKey({
  environmentId: PRIMARY_ENVIRONMENT_ID,
  id: ProjectId.make("proj-1"),
  workspaceRoot: "/workspace/codething-mvp",
} as ProjectItem);

it.effect("text generation for a project skips a provider the project turned off (#46632)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const picker = HtmlLocator.role("button", { name: "Claude Haiku" });
    yield* play.expect(picker).toExist();
    yield* play.click(picker);
    yield* play.expect(HtmlLocator.role("option", { name: "Claude Haiku, Claude" })).toExist();
    yield* play.expect(HtmlLocator.role("option", { name: /, Codex$/ })).toBeAbsent();
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        makePlayApp({
          url: `/settings/threads?project=${encodeURIComponent(projectKey)}`,
          primary: {
            serverConfig: {
              providers: [codex, claude],
              settings: {
                ...DEFAULT_SERVER_SETTINGS,
                textGenerationModelSelection: {
                  instanceId: ProviderInstanceId.make("codex"),
                  model: "gpt-5",
                },
                projectSettingsOverrides: {
                  [ProjectId.make("proj-1")]: {
                    providerInstances: { [ProviderInstanceId.make("codex")]: { enabled: false } },
                  },
                },
              },
            },
          },
        }),
        TestGlobalEvents.layer,
      ),
    ),
  ),
);
