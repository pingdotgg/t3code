import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import { ImageLightbox } from "../src/ui/ImageLightbox.ts";
import { makePlayApp, PlayServers } from "../testkit/PlayApp.ts";

const STUDIO = EnvironmentId.make("studio");

/** The whole app on a settings page, with a second machine this browser saved. */
const settingsApp = (url: string) =>
  Layer.merge(
    makePlayApp({ url, saved: [{ environmentId: STUDIO, label: "Studio" }] }),
    ImageLightbox.layer,
  );

it.effect("a server setting saves on the machine the scope picker chose", () =>
  Effect.gen(function* () {
    const servers = yield* PlayServers;
    const studio = servers.get(STUDIO);
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const workflows = HtmlLocator.label("Workflows");
    yield* play.expect(workflows).toHaveAttribute("aria-checked", "false");
    yield* play.click(workflows);
    // The switch follows the setting the studio saved and streamed back.
    yield* play.expect(workflows).toHaveAttribute("aria-checked", "true");

    assert.deepStrictEqual(
      studio.settings.settingsWrites.map((write) => write.patch),
      [{ workflowsEnabled: true }],
    );
    assert.isTrue(studio.host.serverConfig.settings.workflowsEnabled);
    assert.lengthOf(servers.primary.settings.settingsWrites, 0);
    assert.isFalse(servers.primary.host.serverConfig.settings.workflowsEnabled);
  }).pipe(Effect.provide(settingsApp(`/settings/beta?machine=${STUDIO}`))),
);
