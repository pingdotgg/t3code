import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  EnvironmentThreads,
  ThreadSyncError,
} from "@t3tools/client-runtime/state/threads";
import { ThreadId } from "@t3tools/contracts";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { projectThreadSnapshot } from "../../domain/thread/timeline.ts";
import { fileMessage, projection, threadId } from "../../domain/thread/timeline.test-fixtures.ts";
import * as LayersFixtures from "../../services/layers.test-fixtures.ts";
import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import * as ThreadApiFixtures from "../../services/ThreadApi.test-fixtures.ts";
import { Confirmations } from "../../ui/Confirmations.ts";
import { ImageLightbox } from "../../ui/ImageLightbox.ts";
import { Toast } from "../../ui/index.ts";
import { I18n } from "../../i18n/I18n.ts";
import { SideChatPane } from "./SideChatPane.ts";

// Names the attachment the pane last asked the right panel to open.
const Hosted = Html.component({
  name: "HostedSideChatPane",
  props: Schema.Struct({
    threadId: Schema.optional(ThreadId),
    poppedOut: Schema.optional(Schema.Boolean),
  }),
  model: Schema.String,
  message: Schema.String,
}).make({
  init: () => "",
  update: ($, opened) => opened,
  view: (h, opened) =>
    I18n(h, {
      props: {},
      view: () =>
        Toast.Provider(h, {
          children: [
            h.p.children(`opened:${opened}`),
            Toast.ScopedOwner(h, {
              props: { scope: null },
              view: () =>
                SideChatPane(h, {
                  props: {
                    threadId: h.props.threadId ?? threadId,
                    environmentId: memoryEnvironmentId,
                    cwd: "/repo",
                    theme: "dark",
                    poppedOut: h.props.poppedOut,
                  },
                  onEmit: (event) =>
                    event._tag === "RequestedOpenAttachment"
                      ? event.attachment.name
                      : event._tag === "RequestedPoppedOutThread"
                        ? `popout:${event.action}`
                        : event._tag === "CreatedFork"
                          ? `fork:${event.threadId}`
                          : undefined,
                }),
            }),
          ],
        }),
    }),
});

it.effect("a sent file pressed in a side chat opens in the right panel", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Hosted, {});
    const file = HtmlLocator.role("button", { name: "Preview notes.pdf" });
    yield* play.expect(file).toExist();
    yield* play.click(file);
    yield* play.expect(Locator.text("opened:notes.pdf")).toExist();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        { url: "/" },
        Layer.mergeAll(
          Confirmations.layer,
          ImageLightbox.layer,
          ThreadApiFixtures.makeMemory({
            snapshots: { [threadId]: projectThreadSnapshot(fileMessage) },
          }),
        ),
      ),
    ),
  ),
);

it.effect("a side chat open in its own window says so in the panel, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Hosted, { poppedOut: true });
    yield* play.expect(Locator.text("This thread is in its own window")).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Preview notes.pdf" })).toBeAbsent();
    yield* play.click(HtmlLocator.role("button", { name: "Show window" }));
    yield* play.expect(Locator.text("opened:popout:show")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Bring back here" }));
    yield* play.expect(Locator.text("opened:popout:bringBack")).toExist();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        { url: "/" },
        Layer.mergeAll(
          Confirmations.layer,
          ImageLightbox.layer,
          ThreadApiFixtures.makeMemory({
            snapshots: { [threadId]: projectThreadSnapshot(fileMessage) },
          }),
        ),
      ),
    ),
  ),
);

it.effect("an unlisted thread whose load failed says so instead of a blank pane, as apps/web", () =>
  Effect.gen(function* () {
    // An older thread the environment's list no longer names.
    const play = yield* HtmlPlay.make(Hosted, { threadId: ThreadId.make("older-1") });
    yield* play.expect(Locator.text("Could not load this thread")).toExist();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        { url: "/" },
        Layer.mergeAll(
          Confirmations.layer,
          ImageLightbox.layer,
          ThreadApiFixtures.makeMemory({ snapshots: {} }),
          Layer.succeed(
            EnvironmentThreads.EnvironmentThreads,
            EnvironmentThreads.EnvironmentThreads.of({
              changes: () =>
                Stream.make({
                  ...EMPTY_ENVIRONMENT_THREAD_STATE,
                  error: Option.some(new ThreadSyncError({ detail: "HTTP 500" })),
                }),
              loadEarlier: () => Effect.succeed({ _tag: "noop" as const }),
              reconcilePendingWork: () => Effect.void,
              saveLatestPage: () => Effect.void,
            }),
          ),
        ),
      ),
    ),
  ),
);

it.effect("a side chat forks from a response into a regular thread, as apps/web (#59996)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Hosted, {});
    const fork = HtmlLocator.role("button", { name: "Fork from this response" });
    yield* play.expect(fork).toExist();
    yield* play.click(fork);
    yield* play.expect(Locator.text(`opened:fork:fork-of-${threadId}`)).toExist();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        { url: "/" },
        Layer.mergeAll(
          Confirmations.layer,
          ImageLightbox.layer,
          ThreadApiFixtures.makeMemory({
            snapshots: {
              [threadId]: projectThreadSnapshot({
                ...projection,
                // Only the finished turn, so nothing runs while the fork is pressed.
                runs: projection.runs.filter((entry) => entry.status === "completed"),
                thread: {
                  ...projection.thread,
                  lineage: {
                    ...projection.thread.lineage,
                    parentThreadId: ThreadId.make("parent-thread"),
                    sideChat: true,
                  },
                },
              }),
            },
          }),
        ),
      ),
    ),
  ),
);
