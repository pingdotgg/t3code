import type { DesktopBridge } from "@t3tools/contracts/ipc";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import { DESKTOP_WINDOW } from "../testkit/FakeDesktop.ts";
import { makePlayApp } from "../testkit/PlayApp.ts";

// Sharing & access in the desktop app. Its own file: after another story in the same file the
// Clients section never shows Create link, a leak in module state this story does not own.

// The desktop app's own backend serves its page from loopback, which no other device can open.
const settingsDesktopApp = (url: string, desktop: Partial<DesktopBridge>) =>
  Layer.mergeAll(
    makePlayApp({
      url,
      desktop: { ...DESKTOP_WINDOW, ...desktop },
      primary: { origin: "http://127.0.0.1:3773" },
    }),
    TestGlobalEvents.layer,
  );

it.effect(
  "a pairing link with no QR code says to turn on Network access while it is off, as apps/web (#68009)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(HtmlLocator.role("button", { name: "Create link" }));
      yield* play.click(
        Locator.inside(
          Locator.attr("data-slot", "dialog-footer"),
          Locator.text("Create link", { exact: false }),
        ),
      );
      yield* play
        .expect(
          Locator.text(
            "Network access is off, so this link has no QR code. To pair over your local network, turn on Network access in Sharing & access. After T3 Code restarts, create a new link.",
            { exact: false },
          ),
        )
        .toExist();
    }).pipe(
      Effect.provide(
        settingsDesktopApp("/settings/access", {
          getServerExposureState: async () => ({
            mode: "local-only",
            endpointUrl: null,
            advertisedHost: null,
            tailscaleServeEnabled: false,
            tailscaleServePort: 443,
          }),
          getAdvertisedEndpoints: async () => [],
        }),
      ),
    ),
);
