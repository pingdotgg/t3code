import { ProviderDriverKind, RunId, ThreadId, TurnItemId } from "@t3tools/contracts";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { BackgroundWork } from "../../domain/thread/backgroundWork.ts";
import type { RunStop } from "../../domain/thread/threadNow.ts";
import { I18n } from "../../i18n/I18n.ts";
import * as ThreadApi from "../../services/ThreadApi.ts";
import * as ThreadApiFixtures from "../../services/ThreadApi.test-fixtures.ts";
import * as LayersFixtures from "../../services/layers.test-fixtures.ts";
import { Toast } from "../../ui/index.ts";
import { ThreadNow } from "./ThreadNow.ts";

const environmentId = LayersFixtures.PRIMARY_MEMORY_ENVIRONMENT.environmentId;
const threadId = ThreadId.make("thread-1");
const itemId = TurnItemId.make("bash-1");
const runId = RunId.make("run-1");

const Hosted = Html.component({
  name: "HostedThreadNow",
  props: Schema.Struct({ canForceStop: Schema.Boolean }),
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    I18n(h, {
      props: {},
      view: () =>
        Toast.Provider(h, {
          children: [
            ThreadNow(h, {
              props: {
                environmentId,
                threadId,
                runIsLive: false,
                working: false,
                canOperate: true,
                driver: ProviderDriverKind.make("codex"),
                canForceStop: h.props.canForceStop,
                streamsOutput: true,
                appearance: "dark",
                childInputs: [],
                awaitingUser: false,
              },
            }),
          ],
        }),
    }),
});

const work: BackgroundWork = [
  {
    task: { taskId: "shell-1", kind: "command", description: "Audit", itemId },
    line: null,
    detail: {
      command: "python3 audit.py -j 6",
      commandItemId: itemId,
      threadId,
      running: true,
      status: "running",
      startedAtMs: 1_000,
      activity: null,
      updatedAtMs: 0,
      remoteChild: null,
      subagent: null,
    },
  },
];

const threadApi = (overrides: Partial<ThreadApi.ThreadApi["Service"]>) =>
  Layer.effect(
    ThreadApi.ThreadApi,
    Effect.gen(function* () {
      const memory = yield* ThreadApi.ThreadApi;
      return { ...memory, ...overrides } satisfies ThreadApi.ThreadApi["Service"];
    }),
  ).pipe(Layer.provide(ThreadApiFixtures.makeMemory()));

const button = (name: string) => HtmlLocator.role("button", { name });

it.effect("Details streams a running command's output under its command", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Hosted, { canForceStop: true });
    yield* play.expect(Locator.text("Running · Audit")).toExist();
    yield* play.click(button("Details"));
    // apps/web shows the work inline under the line, not in a dialog.
    yield* play.expect(HtmlLocator.role("region", { name: "Background work" })).toExist();
    yield* play.expect(button("Hide")).toHaveAttributes({ "aria-expanded": "true" });
    // The command reads as words whether or not the grammar has loaded.
    yield* play.expect(Locator.text("audit.py")).toExist();
    yield* play
      .expect(HtmlLocator.role("region", { name: "Output" }))
      .toHaveText("Earlier output not showncollecting 6 modules");
    yield* play.click(button("Hide"));
    yield* play.expect(HtmlLocator.role("region", { name: "Background work" })).toBeAbsent();
    yield* play.expect(button("Details")).toHaveAttributes({ "aria-expanded": "false" });
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        { url: "/" },
        threadApi({
          backgroundWork: () => Stream.concat(Stream.make(work), Stream.never),
          runStop: () => Stream.concat(Stream.make(null), Stream.never),
          goal: () => Stream.concat(Stream.make(null), Stream.never),
          commandOutput: () =>
            Stream.concat(
              Stream.make({ text: "collecting 6 modules\n", truncated: true, running: true }),
              Stream.never,
            ),
        }),
      ),
    ),
  ),
);

it.effect("a Stop goes from Stopping to unanswered, and Force stop says what it did", () =>
  Effect.gen(function* () {
    const stops = yield* SubscriptionRef.make<RunStop | null>(null);
    const forced = yield* Ref.make<ReadonlyArray<string>>([]);
    const play = yield* HtmlPlay.make(Hosted, { canForceStop: true }).pipe(
      Effect.provide(
        threadApi({
          backgroundWork: () => Stream.concat(Stream.make(work), Stream.never),
          runStop: () => SubscriptionRef.changes(stops),
          goal: () => Stream.concat(Stream.make(null), Stream.never),
          forceStop: ({ runId: stopped }) =>
            Ref.update(forced, (all) => [...all, stopped]).pipe(
              Effect.as({ outcome: "releasing" as const, sharedWithThreadIds: [] }),
            ),
        }),
      ),
    );
    yield* play.expect(Locator.text("Running · Audit")).toExist();

    const requestedAt = "2026-12-04T00:00:00.000Z";
    const stopping: RunStop = { state: "stopping", runId, requestedAt, background: false };
    yield* SubscriptionRef.set(stops, stopping);
    yield* play.expect(Locator.text("Stopping")).toExist();
    // The Stop in progress shows in the work line's place.
    yield* play.expect(Locator.text("Running · Audit")).toBeAbsent();
    yield* play.expect(button("Force stop")).toBeAbsent();

    const unresponsive: RunStop = { ...stopping, state: "unresponsive" };
    yield* SubscriptionRef.set(stops, unresponsive);
    yield* play.expect(HtmlLocator.role("alert")).toExist();
    yield* play.expect(Locator.text("Agent not responding to Stop")).toExist();
    // Unanswered, the Stop needs the user, and the work line comes back below it.
    yield* play.expect(Locator.text("Running · Audit")).toExist();
    yield* play.click(button("Force stop"));
    assert.deepStrictEqual(yield* Ref.get(forced), [runId]);
    yield* play.expect(Locator.text("Turn stopped; the agent is still shutting down")).toExist();
  }).pipe(Effect.provide(LayersFixtures.makeTestWith({ url: "/" }, Layer.empty))),
);

it.effect("the goal's objective opens in a popover named for it", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Hosted, { canForceStop: true }).pipe(
      Effect.provide(
        threadApi({
          backgroundWork: () => Stream.concat(Stream.make([]), Stream.never),
          runStop: () => Stream.concat(Stream.make(null), Stream.never),
          goal: () =>
            Stream.concat(
              Stream.make({ objective: "Ship the release", status: "paused" as const }),
              Stream.never,
            ),
        }),
      ),
    );
    yield* play.click(button("Goal paused"));
    yield* play
      .expect(HtmlLocator.role("dialog", { name: "Goal objective" }))
      .toHaveText("Ship the release");
  }).pipe(Effect.provide(LayersFixtures.makeTestWith({ url: "/" }, Layer.empty))),
);
