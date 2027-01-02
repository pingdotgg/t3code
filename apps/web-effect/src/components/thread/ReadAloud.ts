import { readAloudButtonAction } from "@t3tools/client-runtime/read-aloud";
import { READ_ALOUD_SPEEDS, ReadAloudSettings } from "@t3tools/contracts/readAloud";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { msg, type M } from "gt-i18n";
import { ArrowDown, ArrowUp, Pause, Play, Square, Volume2 } from "lucide";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import type { ThreadRow } from "../../domain/thread/timeline.ts";
import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import {
  MarkdownHostPaths,
  MarkdownServerOrigin,
  threadLinkOrigins,
} from "../../lib/markdown/serverOrigin.ts";
import { LiveClientSettings } from "../../queries/LiveClientSettings.ts";
import { LiveReadAloudAway, LiveReadAloudState } from "../../queries/LiveReadAloud.ts";
import { ReadAloud, type ReadAloudController } from "../../services/ReadAloud.ts";
import * as SettingsCoreApi from "../../services/SettingsCoreApi.ts";
import { Badge, Button, LucideIcon, Select, Toast, Tooltip } from "../../ui/index.ts";
import { bannerRootClass } from "../composer/ComposerBanner.ts";

const settingsOf = (
  settings: AsyncResult.AsyncResult<{ readonly readAloud: ReadAloudSettings }, unknown>,
) => (AsyncResult.isSuccess(settings) ? settings.value.readAloud : null);

/** Shows `title` and the reading's error when reading message `id` failed. */
const readAloudErrorToast = (m: M, id: string, error: string) =>
  Toast.add({
    id: `read-aloud:${id}`,
    variant: "error",
    title: m(msg("Could not read aloud")),
    description: error,
  });

/** What reading message `id` ended in: its error, when reading it failed. */
const readingError = (controller: ReadAloudController, id: string) => {
  const state = controller.getSnapshot();
  return state.id === id && state.status === "error" ? (state.error ?? null) : null;
};

/**
 * apps/web's warm-up while replies are on screen: loading the environment's local model before
 * the first click hides its startup.
 */
const WarmReadAloud = Mount.make(
  "WarmReadAloud",
  { args: { settings: ReadAloudSettings } },
  (_node: HTMLElement, initial, changes) =>
    Effect.gen(function* () {
      const readAloud = yield* ReadAloud;
      yield* readAloud.warm(initial.settings);
      yield* Stream.runForEach(changes, ({ settings }) => readAloud.warm(settings)).pipe(
        Effect.forkScoped,
      );
      return Component.noop;
    }),
);

const ReadAloudButtonMessage = UiSchema.TaggedEnum({
  PressedReadAloud: {},
  FinishedReadAloud: { error: Schema.NullOr(Schema.String) },
});

class ToggleReadAloud extends Command.Service<ToggleReadAloud>()("t3/readAloud/ToggleReadAloud", {
  args: {
    id: Schema.String,
    text: Schema.String,
    settings: ReadAloudSettings,
    /** The reply's host's `windowsDrivePaths` capability, which decides what reads as a file. */
    windowsDrivePaths: Schema.optional(Schema.Boolean),
    /** The reply's server, whose thread links are read as the thread's title. */
    serverOrigin: Schema.optional(Schema.String),
  },
  success: ReadAloudButtonMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { controller } = yield* ReadAloud;
      return ({ id, text, settings, windowsDrivePaths, serverOrigin }) =>
        Effect.promise(() =>
          controller.toggle(id, text, settings, {
            windowsDrivePaths,
            appOrigins: threadLinkOrigins(serverOrigin),
          }),
        ).pipe(
          Effect.map(() =>
            ReadAloudButtonMessage.FinishedReadAloud({ error: readingError(controller, id) }),
          ),
        );
    }),
  );
}

/**
 * apps/web's ReadAloudButton beside a finished reply's Copy: reads it, resumes it, or stops it.
 * The player above the composer shows what is being read; this only marks which reply.
 */
export const ReadAloudButton = Html.component({
  name: "ReadAloudButton",
  props: Schema.Struct({ id: Schema.String, text: Schema.String }),
  model: Schema.Null,
  message: ReadAloudButtonMessage,
  // The thread's host, whose `windowsDrivePaths` decides which prose paths read as file chips.
  reads: {
    i18n: I18n,
    hostPaths: { provider: MarkdownHostPaths, optional: true },
    serverOrigin: { provider: MarkdownServerOrigin, optional: true },
  },
  queries: {
    settings: { query: LiveClientSettings, args: () => ({}) },
    state: { query: LiveReadAloudState, args: () => ({}) },
  },
  restore: false,
})
  .make({
    init: () => null,
    update: {
      PressedReadAloud: ($) => {
        const settings = settingsOf($.queries.settings);
        return settings === null
          ? $
          : $.run(
              ToggleReadAloud.make({
                id: $.props.id,
                text: $.props.text,
                settings,
                windowsDrivePaths: $.reads.hostPaths?.windowsDrivePaths ?? undefined,
                serverOrigin: $.reads.serverOrigin ?? undefined,
              }),
            );
      },
      FinishedReadAloud: ($, { error }) =>
        error === null
          ? $
          : $.send(
              Toast.Owner,
              readAloudErrorToast(messagesFor($.reads.i18n.locale), $.props.id, error),
            ),
    },
    view: (h) => {
      const m = messagesFor(h.reads.i18n.locale);
      const settings = settingsOf(h.queries.settings);
      if (settings === null || settings.provider === "off") return h.span.class("contents");
      const state = AsyncResult.isSuccess(h.queries.state)
        ? h.queries.state.value
        : { id: null, status: "idle" as const };
      const { id } = h.props;
      const action = readAloudButtonAction(state, id);
      const reading = action !== "read";
      const label =
        action === "stop" || action === "cancel"
          ? m(msg("Stop reading"))
          : action === "resume"
            ? m(msg("Resume reading"))
            : m(msg("Read aloud"));
      return h.span
        .class("contents")
        .onMount(WarmReadAloud({ settings }))
        .children(
          Tooltip.Trigger(h, {
            key: "read-aloud",
            label:
              action === "cancel"
                ? m(msg("Cancel speech generation"))
                : state.id === id && state.error
                  ? state.error
                  : label,
            render: (trigger) =>
              Button(h, {
                element: trigger(h.button),
                size: "icon-xs",
                // The player above the composer shows what is being read; this only marks which reply.
                variant: reading ? "ghost" : "ghost-muted",
                onPress: ReadAloudButtonMessage.PressedReadAloud(),
              })
                .attr("aria-label", label)
                .attr("aria-pressed", reading ? "true" : "false")
                .children(LucideIcon(h, Volume2, { size: 12 })),
          }),
        );
    },
  })
  .pipe(
    Component.provide([LiveClientSettings.layer, LiveReadAloudState.layer, ToggleReadAloud.layer]),
  );

/**
 * apps/web's highlight root: the element that renders a reply's markdown while it may be read.
 * While it is, hovering marks the word a click reads from, and a click there reads from it.
 * Reports the reading's error when a click's jump failed.
 */
export const ReadAloudRoot = Mount.makeStream(
  "ReadAloudRoot",
  { args: { id: Schema.String, markdown: Schema.String } },
  (node: HTMLElement, initial, changes) =>
    Stream.unwrap(
      Effect.map(Effect.service(ReadAloud), ({ controller, highlight }) =>
        Stream.callback<string>((queue) =>
          Effect.gen(function* () {
            let args = initial;
            const onMove = (event: MouseEvent) => highlight.hover(args.id, event);
            const onLeave = () => highlight.clearHover(args.id);
            const onClick = (event: MouseEvent) => {
              const { id } = args;
              const reading = highlight.jumpOnClick(id, args.markdown, event);
              if (reading)
                void reading.then(() => {
                  const error = readingError(controller, id);
                  if (error !== null) Queue.offerUnsafe(queue, error);
                });
            };
            let unregister = highlight.root(args.id, node);
            yield* Effect.acquireRelease(
              Effect.sync(() => {
                node.addEventListener("mousemove", onMove);
                node.addEventListener("mouseleave", onLeave);
                node.addEventListener("click", onClick);
              }),
              () =>
                Effect.sync(() => {
                  node.removeEventListener("mousemove", onMove);
                  node.removeEventListener("mouseleave", onLeave);
                  node.removeEventListener("click", onClick);
                  unregister();
                }),
            );
            yield* Stream.runForEach(changes, (next) =>
              Effect.sync(() => {
                if (next.id !== args.id) {
                  unregister();
                  unregister = highlight.root(next.id, node);
                }
                args = next;
              }),
            ).pipe(Effect.forkScoped);
          }),
        ),
      ),
    ),
);

/** Toasts a failed read-aloud jump for a component that hosts a `ReadAloudRoot`. */
export const readAloudJumpFailed = (m: M, id: string, error: string) =>
  readAloudErrorToast(m, id, error);

const WAVEFORM_BARS = 24;

/**
 * apps/web's VoiceWaveform for the reply being read: the mount draws the bars itself, so the
 * levels never pass through a Model.
 */
const ReadAloudWaveform = Mount.make(
  "ReadAloudWaveform",
  { args: { paused: Schema.Boolean } },
  (node: HTMLElement, initial, changes) =>
    Effect.gen(function* () {
      const readAloud = yield* ReadAloud;
      if (typeof document === "undefined") return Component.noop;
      const reduced =
        typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
      const bars = Array.from({ length: WAVEFORM_BARS }, () => {
        const bar = document.createElement("span");
        bar.className =
          "h-full w-0.5 shrink-0 origin-center rounded-full bg-foreground opacity-35 transition-[transform,opacity] duration-100 ease-out motion-reduce:transition-none";
        bar.style.transform = `scaleY(${reduced ? 0.4 : 0.2})`;
        return bar;
      });
      node.replaceChildren(...bars);
      const levels = Array.from({ length: WAVEFORM_BARS }, () => 0);
      let paused = initial.paused;
      const draw = (level: number) => {
        levels.copyWithin(0, 1);
        levels[WAVEFORM_BARS - 1] = paused ? 0 : level;
        bars.forEach((bar, index) => {
          const value = levels[index] ?? 0;
          bar.style.opacity = String(0.3 + value * 0.55);
          bar.style.transform = `scaleY(${reduced ? 0.4 : Math.max(0.2, value)})`;
        });
      };
      yield* Stream.runForEach(changes, (next) =>
        Effect.sync(() => {
          paused = next.paused;
        }),
      ).pipe(Effect.forkScoped);
      yield* Stream.runForEach(readAloud.level, (level) => Effect.sync(() => draw(level))).pipe(
        Effect.forkScoped,
      );
      return Component.noop;
    }),
);

/**
 * Pauses reading when a video or audio on the page starts. Media events do not bubble, so only a
 * capture listener hears every one; the read-aloud audio is never in the document.
 */
const PauseReadAloudForMedia = Mount.make(
  "PauseReadAloudForMedia",
  { args: {} },
  (node: HTMLElement) =>
    Effect.gen(function* () {
      const { controller } = yield* ReadAloud;
      const pause = () => controller.pause();
      // The page whose media it hears is the one the bar is drawn in, such as a thread pop-out.
      const page = node.ownerDocument;
      yield* Effect.acquireRelease(
        Effect.sync(() => page.addEventListener("play", pause, true)),
        () => Effect.sync(() => page.removeEventListener("play", pause, true)),
      );
      return Component.noop;
    }),
);

const ReadAloudBarMessage = UiSchema.TaggedEnum({
  PressedPauseOrResume: {},
  PressedStop: {},
  PressedJumpToCurrent: {},
  RequestedOpenSpeed: {},
  RequestedCloseSpeed: {},
  PickedSpeed: { speed: Schema.Number },
});

const PlayerAction = Schema.Literals(["toggle-pause", "stop", "return"]);

/** The player's own buttons: pause or resume, stop, and back to the word being read. */
class ControlReading extends Command.Service<ControlReading>()("t3/readAloud/ControlReading", {
  args: { action: PlayerAction },
  success: Component.Noop,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { controller, highlight } = yield* ReadAloud;
      return ({ action }) =>
        Effect.gen(function* () {
          if (action === "stop") controller.stop();
          else if (action === "return") highlight.returnToReading();
          else if (controller.getSnapshot().status === "paused")
            yield* Effect.promise(() => controller.resume());
          else controller.pause();
          return Component.noop;
        });
    }),
  );
}

/** Saves the speed and reads on at it. */
class ChangeReadingSpeed extends Command.Service<ChangeReadingSpeed>()(
  "t3/readAloud/ChangeReadingSpeed",
  { args: { settings: ReadAloudSettings }, success: Component.Noop },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { controller } = yield* ReadAloud;
      const api = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ settings }) =>
        Effect.gen(function* () {
          yield* api.updateClientSettings({ readAloud: settings });
          const reading = controller.setSpeed(settings.speed);
          if (reading) yield* Effect.promise(() => reading);
          return Component.noop;
        });
    }),
  );
}

/** apps/web's ReadAloudBar: tucked above the composer while a reply is read. */
export const ReadAloudBar = Html.component({
  name: "ReadAloudBar",
  props: Schema.Struct({}),
  model: Schema.Struct({ speedOpen: Schema.Boolean }),
  message: ReadAloudBarMessage,
  reads: { i18n: I18n },
  queries: {
    settings: { query: LiveClientSettings, args: () => ({}) },
    state: { query: LiveReadAloudState, args: () => ({}) },
    away: { query: LiveReadAloudAway, args: () => ({}) },
  },
  restore: false,
})
  .make({
    init: () => ({ speedOpen: false }),
    update: {
      PressedPauseOrResume: ($) => $.run(ControlReading.make({ action: "toggle-pause" })),
      PressedStop: ($) => $.run(ControlReading.make({ action: "stop" })),
      PressedJumpToCurrent: ($) => $.run(ControlReading.make({ action: "return" })),
      RequestedOpenSpeed: ($) => $.set({ speedOpen: true }),
      RequestedCloseSpeed: ($) => $.set({ speedOpen: false }),
      PickedSpeed: ($, { speed }) => {
        const settings = settingsOf($.queries.settings);
        const step = $.set({ speedOpen: false });
        return settings === null
          ? step
          : step.run(ChangeReadingSpeed.make({ settings: { ...settings, speed } }));
      },
    },
    view: (h, model) => {
      const state = AsyncResult.isSuccess(h.queries.state) ? h.queries.state.value : null;
      const settings = settingsOf(h.queries.settings);
      const shown =
        state !== null &&
        (state.status === "loading" || state.status === "playing" || state.status === "paused");
      if (!shown || settings === null) return h.div.class("contents");
      const m = messagesFor(h.reads.i18n.locale);
      const away = AsyncResult.isSuccess(h.queries.away) ? h.queries.away.value : null;
      const paused = state.status === "paused";
      const toggle = paused ? m(msg("Resume reading")) : m(msg("Pause reading"));
      const speedFormat = new Intl.NumberFormat(h.reads.i18n.locale);
      const speeds = READ_ALOUD_SPEEDS.map((speed) => ({
        value: String(speed),
        label: `${speedFormat.format(speed)}×`,
      }));
      const barButton = (
        key: string,
        label: string,
        icon: typeof Play,
        onPress: typeof ReadAloudBarMessage.Type,
      ) =>
        Tooltip.Trigger(h, {
          key,
          label,
          render: (trigger) =>
            Button(h, { element: trigger(h.button), size: "icon-xs", variant: "ghost", onPress })
              .attr("aria-label", label)
              .children(
                h.span
                  .class("contents [&_svg]:fill-current")
                  .children(LucideIcon(h, icon, { size: 12 })),
              ),
        });
      return h.div
        .attr("data-slot", "composer-banner")
        .attr("data-composer-banner-surface", "attached")
        .attr("data-composer-banner-width", "fill")
        .attr("data-variant", "default")
        .attr("role", "toolbar")
        .attr("aria-label", m(msg("Read aloud")))
        .class(bannerRootClass("default", "comfortable"))
        .onMount(PauseReadAloudForMedia({}))
        .children(
          h.div
            .attr("data-composer-banner-row", "true")
            .class("flex w-full min-w-0 items-center gap-1 ps-1 text-xs/4")
            .children(
              h.span
                .attr("data-slot", "composer-banner-content")
                .class("flex min-w-0 flex-1 items-center gap-1.5")
                .children(
                  barButton(
                    "toggle",
                    toggle,
                    paused ? Play : Pause,
                    ReadAloudBarMessage.PressedPauseOrResume(),
                  ),
                  h.span
                    .class("min-w-0 truncate py-1 font-medium")
                    .children(
                      state.status === "loading"
                        ? m(msg("Preparing to read"))
                        : paused
                          ? m(msg("Paused"))
                          : m(msg("Reading aloud")),
                    ),
                ),
              h.span
                .attr("data-slot", "composer-banner-actions")
                .class("flex flex-nowrap items-center justify-end gap-1")
                .children(
                  away !== null &&
                    Badge(h, { variant: "info", size: "control" }).children(
                      h.button
                        .attr("type", "button")
                        .class("inline-flex cursor-pointer items-center gap-1")
                        .on("click", ReadAloudBarMessage.PressedJumpToCurrent())
                        .children(
                          LucideIcon(h, away === "above" ? ArrowUp : ArrowDown, { size: 12 }),
                          m(msg("Jump to current")),
                        ),
                    ),
                  h.div
                    .attr("aria-hidden", "true")
                    .class("flex h-4 w-12 min-w-0 items-center justify-end gap-0.5 overflow-hidden")
                    .onMount(ReadAloudWaveform({ paused })),
                  // As wide as the widest speed, so picking one never moves the waveform.
                  h.div.class("flex w-18 justify-end").children(
                    Select.Root(h, {
                      key: "read-aloud-speed",
                      props: {
                        open: model.speedOpen,
                        items: speeds,
                        value: String(settings.speed),
                      },
                      onEmit: Select.events(h, {
                        onOpen: () => ReadAloudBarMessage.RequestedOpenSpeed(),
                        onClose: () => ReadAloudBarMessage.RequestedCloseSpeed(),
                        onPick: (value) =>
                          ReadAloudBarMessage.PickedSpeed({ speed: Number(value) }),
                      }),
                      view: (select) =>
                        h.div.class("contents").children(
                          Select.Trigger(h, select, {
                            size: "compact",
                            width: "w-auto",
                            variant: "ghost",
                          }).attr("aria-label", m(msg("Read-aloud speed"))),
                          Select.Content(h, select, {
                            children: speeds.map((option) =>
                              Select.Item(h, select, option).key(option.value),
                            ),
                          }),
                        ),
                    }),
                  ),
                  barButton(
                    "stop",
                    m(msg("Stop reading")),
                    Square,
                    ReadAloudBarMessage.PressedStop(),
                  ),
                ),
            ),
        );
    },
  })
  .pipe(
    Component.provide([
      LiveClientSettings.layer,
      LiveReadAloudState.layer,
      LiveReadAloudAway.layer,
      ControlReading.layer,
      ChangeReadingSpeed.layer,
    ]),
  );

/**
 * apps/web's MessagesTimeline read-aloud hooks for one thread's timeline: lends the highlight a
 * way back to a reply virtualization dropped, reporting that reply's message id, and stops
 * reading the thread's replies when the timeline goes.
 */
export const FollowReadAloudTimeline = Mount.makeStream(
  "FollowReadAloudTimeline",
  { args: { threadKey: Schema.String } },
  (_node: HTMLElement, { threadKey }) =>
    Stream.unwrap(
      Effect.map(Effect.service(ReadAloud), ({ controller, highlight }) =>
        Stream.callback<string>((queue) =>
          Effect.gen(function* () {
            const prefix = `${threadKey}:`;
            yield* Effect.acquireRelease(
              Effect.sync(() =>
                highlight.setRevealer((id) => {
                  if (!id.startsWith(prefix)) return false;
                  Queue.offerUnsafe(queue, id.slice(prefix.length));
                  return true;
                }),
              ),
              (unregister) =>
                Effect.sync(() => {
                  unregister();
                  // Speech follows the displayed thread rather than its virtualized rows, and a
                  // reply still waiting for its words must not start once the thread is gone.
                  controller.stopMatching((id) => id.startsWith(prefix));
                }),
            );
          }),
        ),
      ),
    ),
);

/** The id a reply is read aloud under: its thread's, then its own. */
export const readAloudId = (threadKey: string, messageId: string) => `${threadKey}:${messageId}`;

const readableCache = new WeakMap<ReadonlyArray<ThreadRow>, Record<string, string>>();

/**
 * The thread's finished replies by message id, which "Read from here" can read: read aloud reads
 * only finished replies, as the reply's own button does.
 */
export const readableReplies = (rows: ReadonlyArray<ThreadRow>) => {
  let readable = readableCache.get(rows);
  if (readable === undefined) {
    readable = {};
    for (const row of rows) {
      if (row._tag === "AssistantMessage" && !row.streaming && row.text.trim())
        readable[row.messageId] = row.text;
    }
    readableCache.set(rows, readable);
  }
  return readable;
};
