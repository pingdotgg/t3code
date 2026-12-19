import { Component } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { I18n } from "../../i18n/I18n.ts";
import * as ComposerApiFixtures from "../../services/ComposerApi.test-fixtures.ts";
import * as DesktopHost from "../../services/DesktopHost.ts";
import * as UpdateEverything from "../../services/desktop/UpdateEverything.ts";
import * as UpdateFleet from "../../services/desktop/UpdateFleet.ts";
import * as LayersFixtures from "../../services/layers.test-fixtures.ts";
import * as ServerConfigFixtures from "../../services/ServerConfig.test-fixtures.ts";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import { Confirmations } from "../../ui/Confirmations.ts";
import { ImageLightbox } from "../../ui/ImageLightbox.ts";
import { Toast } from "../../ui/index.ts";
import { Composer, ComposerProps } from "../Composer.ts";
import { CLIENT_VERSION, ServerUpdateAction } from "../settings/connections/ServerUpdate.ts";

const KEY = "t3code:version-mismatch-dismissals:v1";
const STUDIO = EnvironmentId.make("studio");

const HostedComposer = Html.component({
  name: "HostedComposer",
  props: ComposerProps,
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
              Toast.ScopedOwner(h, {
                props: { scope: null },
                view: () => Composer(h, { props: h.props }),
              }),
            ],
          }),
      }),
  })
  .pipe(Component.provide([Confirmations.layer, ImageLightbox.layer]));

// A new thread's draft while load balancing picks its machine, as NewThreadView passes it.
const draftProps = {
  environmentId: memoryEnvironmentId,
  cwd: "/workspace/codething-mvp",
  isRunning: false,
  isSending: false,
  provider: ProviderInstanceId.make("codex"),
  model: "gpt-5",
  interactionMode: "default" as const,
  modelOptions: [],
  autoBalanceUpdateEnvironments: [STUDIO],
};

const behindFleet = (updated: Array<string>, selfUpdates = true) =>
  UpdateFleet.layerFor({
    machines: [
      {
        environmentId: STUDIO,
        label: "Studio",
        connected: true,
        canMaintain: true,
        hostedByThisApp: false,
        updateState: { status: "idle" },
        providerUpdates: [],
        serverConfig: ServerConfigFixtures.serverConfig({
          environment: {
            serverVersion: "0.0.1",
            capabilities: selfUpdates ? { serverSelfUpdate: "respawn" } : {},
          },
        }),
      },
    ],
    updateServer: (target) =>
      Effect.sync(() => {
        updated.push(`${target.environmentId} ${target.targetVersion}`);
        return { status: "updated" } as const;
      }),
  });

const withFleet = (
  updated: Array<string>,
  notices = ComposerApiFixtures.makeMemory({}),
  selfUpdates = true,
) =>
  Effect.provide(
    LayersFixtures.makeTestWith(
      { url: "/new" },
      Layer.mergeAll(
        notices,
        UpdateEverything.layerFor(behindFleet(updated, selfUpdates), DesktopHost.layerUnavailable),
        // The memory fixture has no clipboard; copying always works here.
        Layer.effect(
          SettingsAgentsApi.SettingsAgentsApi,
          Effect.map(Effect.service(SettingsAgentsApi.SettingsAgentsApi), (api) =>
            SettingsAgentsApi.SettingsAgentsApi.of({ ...api, copyText: () => Effect.void }),
          ),
        ),
      ),
    ),
  );

const freshStorage = Effect.acquireRelease(
  Effect.sync(() => window.localStorage.removeItem(KEY)),
  () => Effect.sync(() => window.localStorage.removeItem(KEY)),
);

const notice = Locator.text("Update available for 1 machine");

it.effect("a server behind this client is offered an update, which Update all runs", () => {
  const updated: Array<string> = [];
  return Effect.gen(function* () {
    yield* freshStorage;
    const play = yield* HtmlPlay.make(HostedComposer, draftProps);
    yield* play.expect(notice).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Update all" }));
    yield* play.expect(Locator.text("Studio updated")).toExist();
    assert.deepStrictEqual(updated, [`studio ${CLIENT_VERSION}`]);
    // Caught up, so there is nothing left to offer.
    yield* play.expect(notice).toBeAbsent();
  }).pipe(Effect.scoped, withFleet(updated));
});

it.effect("dismissing the notice is kept in apps/web's version-mismatch dismissals", () =>
  Effect.gen(function* () {
    yield* freshStorage;
    const play = yield* HtmlPlay.make(HostedComposer, draftProps);
    yield* play.click(HtmlLocator.role("button", { name: "Dismiss update notice" }));
    yield* play.expect(notice).toBeAbsent();
    assert.deepStrictEqual(JSON.parse(window.localStorage.getItem(KEY) ?? "null"), {
      keys: [`studio:${CLIENT_VERSION}:0.0.1`],
    });
  }).pipe(Effect.scoped, withFleet([])),
);

it.effect("a mismatch apps/web saw dismissed is not offered again", () =>
  Effect.gen(function* () {
    yield* freshStorage;
    window.localStorage.setItem(KEY, JSON.stringify({ keys: [`studio:${CLIENT_VERSION}:0.0.1`] }));
    const play = yield* HtmlPlay.make(HostedComposer, draftProps);
    yield* play.expect(Locator.attr("data-slot", "composer-banner")).toBeAbsent();
  }).pipe(Effect.scoped, withFleet([])),
);

it.effect("the update notice comes last among the machine's notices, as apps/web", () =>
  Effect.gen(function* () {
    yield* freshStorage;
    const play = yield* HtmlPlay.make(HostedComposer, draftProps);
    yield* play.expect(notice).toExist();
    yield* play
      .expect(
        Locator.and(
          Locator.attr("data-slot", "composer-banner-attachment"),
          Locator.className("items-end"),
        ),
      )
      .toHaveText(/is offline[\s\S]*Update available for 1 machine/);
  }).pipe(
    Effect.scoped,
    withFleet(
      [],
      ComposerApiFixtures.makeMemory({
        notices: Stream.make({
          connection: {
            environmentId: memoryEnvironmentId,
            label: "Local",
            phase: "offline",
            error: null,
            awaitingApproval: false,
            headline: null,
            canDisconnect: false,
          },
          serverUpdate: null,
        }).pipe(Stream.concat(Stream.never)),
      }),
    ),
  ),
);

const HostedAction = Html.component({
  name: "HostedServerUpdateAction",
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: {},
  view: (h) =>
    I18n(h, {
      props: {},
      view: () =>
        Toast.Provider(h, {
          children: [
            ServerUpdateAction(h, {
              props: {
                environmentId: STUDIO,
                label: "Studio",
                serverLabel: "Studio",
                appearance: "button",
              },
            }),
          ],
        }),
    }),
});

it.effect("an update notice's machine action names the machine by its own label, as apps/web", () =>
  Effect.gen(function* () {
    yield* freshStorage;
    const play = yield* HtmlPlay.make(HostedAction, {});
    yield* play.click(HtmlLocator.role("button", { name: "Copy relaunch command" }));
    yield* play.expect(Locator.text("Stop t3 on Studio, then relaunch")).toExist();
  }).pipe(Effect.scoped, withFleet([], ComposerApiFixtures.makeMemory({}), false)),
);

it.effect("the notice's manual machine is named by its own label in its toasts", () =>
  Effect.gen(function* () {
    yield* freshStorage;
    const play = yield* HtmlPlay.make(HostedComposer, draftProps);
    yield* play.click(
      HtmlLocator.role("button", { name: "Update available for 1 machine. View machines" }),
    );
    yield* play.click(HtmlLocator.role("button", { name: "Copy relaunch command" }));
    yield* play.expect(Locator.text("Stop t3 on Studio, then relaunch")).toExist();
  }).pipe(Effect.scoped, withFleet([], ComposerApiFixtures.makeMemory({}), false)),
);
