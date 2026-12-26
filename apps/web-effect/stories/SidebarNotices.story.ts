import { ThreadId } from "@t3tools/contracts/baseSchemas";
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
import { CODEX_ENCODED, provider, replay } from "../testkit/FakeServer.ts";
import { makePlayApp, PlayServers } from "../testkit/PlayApp.ts";

const CHECKED_AT = "2026-01-01T00:00:00.000Z";

/** Codex behind its latest release, with an update in the state given. */
const codexUpdating = (updateState: unknown) =>
  provider({
    ...CODEX_ENCODED,
    version: "0.180.0",
    versionAdvisory: {
      status: "behind_latest",
      currentVersion: "0.180.0",
      latestVersion: "0.181.0",
      checkedAt: CHECKED_AT,
      updateCommand: null,
      canUpdate: true,
      message: null,
    },
    updateState: updateState as never,
  });

const noticesApp = Layer.mergeAll(
  makePlayApp({
    url: "/",
    primary: {
      serverConfig: {
        providers: [
          replay,
          codexUpdating({
            status: "running",
            startedAt: CHECKED_AT,
            finishedAt: null,
            message: null,
            output: null,
          }),
        ],
      },
    },
  }),
  TestGlobalEvents.layer,
);

it.effect(
  "the sidebar shows a provider update running, then its failure until dismissed, and a machine's memory pressure with its details",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const { primary } = yield* PlayServers;
      yield* play.expect(Locator.text("Updating Codex", { exact: false })).toExist();

      primary.host.pushServerConfig({
        version: 1,
        type: "providerStatuses",
        payload: {
          providers: [
            replay,
            codexUpdating({
              status: "failed",
              startedAt: CHECKED_AT,
              finishedAt: "2026-01-01T00:01:00.000Z",
              message: "npm exited with code 1",
              output: null,
            }),
          ],
        },
      });
      yield* play.expect(Locator.text("Codex v0.181.0 update failed", { exact: false })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Dismiss provider update notice" }));
      yield* play
        .expect(Locator.text("Codex v0.181.0 update failed", { exact: false }))
        .toBeAbsent();

      primary.host.pushServerConfig({
        version: 1,
        type: "hostPressureUpdated",
        payload: {
          memory: "severe",
          cpu: "none",
          io: "none",
          disk: "none",
          diskFreeBytes: null,
          heaviestAgents: [
            {
              threadId: ThreadId.make("thread-heavy"),
              agent: "codex",
              memoryBytes: 6 * 1024 ** 3,
              cpuCores: null,
            },
          ],
          severeSince: { memory: 1 },
        },
      });
      const pill = HtmlLocator.role("button", { name: "Local is low on memory" });
      yield* play.expect(pill).toHaveAttribute("aria-expanded", "false");
      // Hovering first opens the pill's tooltip, which draws the pill again before the press:
      // the details still open against the pill on the first press.
      yield* play.fire(pill, "pointerenter", { pointerType: "mouse", clientX: 10, clientY: 10 });
      yield* play.fire(pill, "focus", {});
      yield* play.click(pill);
      yield* play.expect(HtmlLocator.role("button", { name: "Until it clears" })).toExist();
      yield* play.expect(pill).toHaveAttribute("aria-expanded", "true");
      yield* play.expect(pill).toHaveAttribute("aria-controls", /./);
    }).pipe(Effect.provide(noticesApp)),
);
