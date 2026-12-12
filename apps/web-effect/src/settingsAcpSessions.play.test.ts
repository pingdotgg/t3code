import { Component } from "effect/ui";
import { ProjectId, ProviderInstanceId } from "@t3tools/contracts";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { mFallback } from "gt-i18n";

import {
  AcpSessionsSettings,
  parseProviderHeaders,
} from "./components/settings/AgentsAcpSessions.ts";
import { LiveServerConfig } from "./queries/LiveServerConfig.ts";
import { I18n } from "./i18n/I18n.ts";
import * as Toast from "./ui/Toast.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";
import * as SettingsAgentsApi from "./services/SettingsAgentsApi.ts";
import * as SettingsAgentsApiFixtures from "./services/SettingsAgentsApi.test-fixtures.ts";

const Host = Html.component({
  name: "AcpSessionsHost",
  props: Schema.Struct({}),
  model: Schema.Null,
  message: Schema.Never,
})
  .make({
    init: () => null,
    update: ($) => $.model,
    view: (h) =>
      I18n(h, {
        props: {},
        view: () =>
          Toast.Provider(h, {
            children: [
              AcpSessionsSettings(h, {
                props: {
                  environmentId: null,
                  instanceId: ProviderInstanceId.make("acp_gemini"),
                  projects: [{ id: ProjectId.make("project-1"), title: "Repo" }],
                },
              }),
            ],
          }),
      }),
  })
  .pipe(Component.provide(LiveServerConfig.layer));

const testLayer = () => LayersFixtures.makeTestWith({}, SettingsAgentsApiFixtures.makeMemory());

it.effect("ACP sessions list on demand, import once and delete after a confirm", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Host, {});
    // apps/web reads nothing until asked: listing starts the agent.
    yield* play.expect(Locator.text("Fix the flaky test")).toBeAbsent();
    yield* play.click(HtmlLocator.role("button", { name: "List sessions" }));
    yield* play.expect(Locator.text("Fix the flaky test")).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Refresh" })).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Import" }));
    yield* play.expect(Locator.text("ACP session imported")).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Imported" })).toExist();
  }).pipe(Effect.provide(testLayer())),
);

it.effect("deleting a native session asks first and removes it", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Host, {});
    yield* play.click(HtmlLocator.role("button", { name: "List sessions" }));
    yield* play.click(HtmlLocator.role("button", { name: "Delete" }));
    yield* play
      .expect(Locator.text('Permanently delete native ACP session "Fix the flaky test"?'))
      .toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Confirm" }));
    yield* play.expect(Locator.text("Fix the flaky test")).toBeAbsent();
    const api = yield* SettingsAgentsApi.SettingsAgentsApi;
    const left = yield* api.listAcpSessions({
      instanceId: ProviderInstanceId.make("acp_gemini"),
      projectId: ProjectId.make("project-1"),
    });
    assert.strictEqual(left.sessions.length, 0);
  }).pipe(Effect.provide(testLayer())),
);

describe("parseProviderHeaders", () => {
  it("sends no headers for a blank field", () => {
    assert.deepStrictEqual(parseProviderHeaders(mFallback, "  "), {
      ok: true,
      headers: undefined,
    });
  });

  it("refuses values that aren't strings", () => {
    assert.deepStrictEqual(parseProviderHeaders(mFallback, '{"X-Retries":3}'), {
      ok: false,
      error: "Headers must be a JSON object with string values.",
    });
  });

  it("keeps a JSON object of strings", () => {
    assert.deepStrictEqual(parseProviderHeaders(mFallback, '{"Authorization":"Bearer x"}'), {
      ok: true,
      headers: { Authorization: "Bearer x" },
    });
  });
});
