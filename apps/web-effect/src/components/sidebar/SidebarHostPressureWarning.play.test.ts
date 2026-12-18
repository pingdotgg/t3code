import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { HtmlLocator, HtmlPlay, TestGlobalEvents } from "effect/ui/html/testing";
import { TestHost } from "effect/ui/testing";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { AtomRegistry } from "effect/reactivity";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { I18n } from "../../i18n/I18n.ts";
import * as EnvironmentServices from "../../services/EnvironmentServices.ts";
import * as T3RpcFixtures from "../../services/T3Rpc.test-fixtures.ts";
import { Toast } from "../../ui/index.ts";
import { SidebarHostPressureWarning } from "./SidebarHostPressureWarning.ts";

const environmentId = EnvironmentId.make("env-strained");

const HostMsg = UiSchema.TaggedEnum({ SelectedThread: {} });

const Host = Html.component({ name: "Host", model: Schema.Null, message: HostMsg }).make({
  init: () => null,
  update: { SelectedThread: ($) => $.model },
  view: (h) =>
    I18n(h, {
      props: {},
      view: () =>
        Toast.Provider(h, {
          children: [
            SidebarHostPressureWarning(h, {
              key: "warning",
              props: {
                entries: [
                  {
                    environmentId,
                    label: "Build box",
                    canForceStop: false,
                    reportsMoveBlockers: false,
                    pressure: {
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
                  },
                ],
                threadTitles: {},
              },
              onEmit: () => HostMsg.SelectedThread(),
            }),
          ],
        }),
    }),
});

// Force stop is off here, so its services are never reached.
const testLayer = Layer.mergeAll(
  TestGlobalEvents.layer,
  AtomRegistry.layer,
  T3RpcFixtures.layerUnavailable,
  Layer.mock(EnvironmentServices.EnvironmentServices, {
    get: () =>
      Layer.effectContext<EnvironmentServices.EnvironmentServiceSet, never, never>(
        Effect.die("no other environment"),
      ),
  }),
).pipe(Layer.provideMerge(TestHost.layer()));

// The popup is placed against the trigger that reported opening it, so the pill has to be drawn
// from the open popover's parts from the first press on.
it.effect("opens its details anchored to the pill on the first press", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Host, {});
    const pill = HtmlLocator.role("button", { name: "Build box is low on memory" });

    yield* play.expect(pill).toHaveAttribute("aria-expanded", "false");
    // Hovering first opens the pill's tooltip, which draws the pill again before the press.
    yield* play.fire(pill, "pointerenter", { pointerType: "mouse", clientX: 10, clientY: 10 });
    yield* play.fire(pill, "focus", {});
    yield* play.click(pill);
    yield* play.expect(HtmlLocator.role("button", { name: "Until it clears" })).toExist();
    yield* play.expect(pill).toHaveAttribute("aria-expanded", "true");
    yield* play.expect(pill).toHaveAttribute("aria-controls", /./);
    // apps/web: one icon in the footer row, its name only in the label, and no inline dismiss.
    yield* play.expect(pill).toHaveText("");
    yield* play.expect(HtmlLocator.role("group", { name: "Dismiss notice" })).toExist();
  }).pipe(Effect.provide(testLayer)),
);
