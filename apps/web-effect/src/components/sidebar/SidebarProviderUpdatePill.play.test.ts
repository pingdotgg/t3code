import { ServerProvider } from "@t3tools/contracts";
import { Router } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { I18n } from "../../i18n/I18n.ts";
import { AppRoute } from "../../routes.ts";
import { SidebarProviderUpdatePill } from "./SidebarProviderUpdatePill.ts";

const CHECKED_AT = "2026-12-01T10:00:00.000Z";

const decodeProvider = Schema.decodeUnknownSync(ServerProvider);

const codex = (updateState: unknown) =>
  decodeProvider({
    instanceId: "codex",
    driver: "codex",
    enabled: true,
    installed: true,
    version: "0.180.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: CHECKED_AT,
    models: [],
    versionAdvisory: {
      status: "behind_latest",
      currentVersion: "0.180.0",
      latestVersion: "0.181.0",
      checkedAt: CHECKED_AT,
      updateCommand: null,
      canUpdate: true,
      message: null,
    },
    updateState,
  });

const Harness = Html.component({
  name: "ProviderPillHarness",
  props: Schema.Struct({ providers: Schema.Array(ServerProvider) }),
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: {},
  view: (h) =>
    I18n(h, {
      props: {},
      view: () => SidebarProviderUpdatePill(h, { props: { providers: h.props.providers } }),
    }),
});

it.effect("the sidebar shows a provider update running, then its failure until dismissed", () =>
  Effect.gen(function* () {
    const running = codex({
      status: "running",
      startedAt: CHECKED_AT,
      finishedAt: null,
      message: null,
      output: null,
    });
    const play = yield* HtmlPlay.make(Harness, { providers: [running] });
    yield* play.expect(Locator.text("Updating Codex")).toExist();

    play.root.setProps({
      providers: [
        codex({
          status: "failed",
          startedAt: CHECKED_AT,
          finishedAt: "2026-12-01T10:01:00.000Z",
          message: "npm exited with code 1",
          output: null,
        }),
      ],
    });
    yield* play.expect(Locator.text("Codex v0.181.0 update failed")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Dismiss provider update notice" }));
    yield* play.expect(Locator.text("Codex v0.181.0 update failed")).toBeAbsent();
  }).pipe(
    Effect.provide(
      Router.memory({ routes: AppRoute, url: "/" }).pipe(Layer.provideMerge(TestHost.layer())),
    ),
  ),
);
