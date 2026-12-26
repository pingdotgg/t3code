import {
  connectableWrappedEnvironments,
  deduplicateWrappedEnvironments,
  type EnvironmentWrappedStatus,
  T3_WORDMARK_PATH,
  T3_WORDMARK_VIEW_BOX,
} from "@t3tools/client-runtime/state/wrapped";
import { type CardFrame, fit, measure } from "@t3tools/client-runtime/state/wrapped-scene";
import { buildShareCard } from "@t3tools/client-runtime/state/wrapped-share-card";
import {
  ENDING,
  LOOKS,
  type SlideLook,
  slidesOf,
} from "@t3tools/client-runtime/state/wrapped-slides";
import {
  captionSize,
  clamp,
  finaleLayout,
  metrics,
  MIN_GRID_WIDTH,
  type Vp,
} from "@t3tools/client-runtime/state/wrapped-stage";
import { WRAPPED_CSS } from "@t3tools/client-runtime/state/wrapped-styles";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WrappedHistory } from "@t3tools/contracts/wrapped";
import {
  buildWrappedReport,
  WRAPPED_MIN_PROMPTS,
  type WrappedReport,
} from "@t3tools/shared/wrappedReport";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as HtmlSubscription from "effect/ui/html/HtmlSubscription";
import { msg } from "gt-i18n";
import { ChevronLeft, ChevronRight, Copy, Download, Pause, Play, RotateCw } from "lucide";

import { I18n } from "../i18n/I18n.ts";
import { messagesFor } from "../i18n/messages.ts";
import {
  GetWrappedHistory,
  type WrappedHistoryError,
} from "../queries/wrapped/GetWrappedHistory.ts";
import * as Environments from "../services/Environments.ts";
import { Button, LucideIcon } from "../ui/index.ts";
import {
  ConnectDiscovery,
  ConnectRelayEnvironment,
  connectDiscoverySubscription,
  refreshDiscoveryOnMount,
} from "./cloud/cloudConnectionCommands.ts";
import { RefreshRelayDiscovery } from "./cloud/t3ConnectCommands.ts";
import { isElectron } from "../lib/desktop.ts";
import {
  CardAction,
  CopyShareCard,
  SaveShareCard,
  sceneSvg,
  shareCopy,
} from "./wrapped/wrappedCard.ts";
import { slideHeadline, titleSlide } from "./wrapped/wrappedCopy.ts";
import { StoredWrappedOpened } from "./wrapped/wrappedNotice.ts";

// Port of apps/web/src/components/wrapped/WrappedPage.tsx and WrappedStory.tsx: a start page that
// reads every machine's year, then the story, one slide at a time.

/** How long the start page waits for every machine before it starts without the slow ones. */
const PATIENCE = "5 seconds";
/** The length of styles' hg-curtain wipe. */
const CURTAIN = "480 millis";
/** How long Copied or Saved shows on the card's button. */
const NOTE_TIME = "1800 millis";

export const WrappedEnvironment = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  connected: Schema.Boolean,
  /** A manual retry or first connection; a background backoff counts as offline. */
  connecting: Schema.Boolean,
});
export type WrappedEnvironment = typeof WrappedEnvironment.Type;

export const WrappedProps = Schema.Struct({
  environments: Schema.Array(WrappedEnvironment),
  /** A build with T3 Connect, whose account's machines the start page offers to add. */
  connect: Schema.optional(Schema.Boolean),
  /** The app's theme, which the share card's frame starts in. */
  appearance: Schema.optional(Schema.Literals(["dark", "light"])),
});

export const WrappedEvents = UiSchema.TaggedEnum({
  RequestedClose: {},
  RequestedConnectDevices: {},
});

export const WrappedMessage = UiSchema.TaggedEnum({
  ElapsedPatience: {},
  PressedStart: {},
  PressedClose: {},
  PressedConnectDevices: {},
  PressedStep: { delta: Schema.Number },
  PressedToggle: {},
  ElapsedSlide: {},
  /** The slide's timer started or resumed at `at`. */
  PlayedFrom: { at: Schema.Number },
  /** Pause was pressed at `at`. */
  PausedAt: { at: Schema.Number },
  ReceivedDiscovery: { discovery: ConnectDiscovery },
  PressedConnect: { environmentId: EnvironmentId, label: Schema.String },
  PressedConnectAll: {},
  CompletedConnect: { environmentId: EnvironmentId },
  PressedReconnect: {},
  /** The page showed, which marks Wrapped opened as apps/web's route does on entering. */
  Showed: {},
  MeasuredCanvas: { w: Schema.Number, h: Schema.Number },
  EndedCurtain: { run: Schema.Number },
  PressedFrame: { frame: Schema.Literals(["dark", "light"]) },
  PressedCard: { action: CardAction },
  CompletedCard: { action: CardAction, ok: Schema.Boolean },
  ElapsedCardNote: { run: Schema.Number },
  PressedCanvas: { x: Schema.Number, y: Schema.Number },
  ReleasedCanvas: { x: Schema.Number, y: Schema.Number },
  CancelledSwipe: {},
  ChangedReducedMotion: { reduced: Schema.Boolean },
  ChangedNarrow: { narrow: Schema.Boolean },
});

const ReportSchema = Schema.declare(
  (input: unknown): input is WrappedReport => typeof input === "object" && input !== null,
);

const WrappedModel = Schema.Struct({
  patience: Schema.Boolean,
  /** Start was pressed, and the report had too few prompts for a story. */
  tried: Schema.Boolean,
  /** The story keeps the report it started with; nothing follows the machines while it plays. */
  playing: Schema.NullOr(ReportSchema),
  index: Schema.Number,
  /** Counts slide changes, so the same slide shown again restarts its timer. */
  run: Schema.Number,
  paused: Schema.Boolean,
  /** How long the slide had played before its timer last started, so Play resumes mid-slide. */
  played: Schema.Number,
  /** When the slide's timer last started; null while paused. */
  playedFrom: Schema.NullOr(Schema.Number),
  /** The account's T3 Connect machines; null until discovery answers. */
  discovery: Schema.NullOr(ConnectDiscovery),
  /** T3 Connect machines being added. */
  connecting: Schema.Array(EnvironmentId),
  /** Reconnect reads a machine whose read failed again: its count is part of the read's args. */
  retries: Schema.Record(Schema.String, Schema.Number),
  /** The story's measured size; null until it is measured. */
  size: Schema.NullOr(Schema.Struct({ w: Schema.Number, h: Schema.Number })),
  /** The slide just left, wiping off in the direction of travel. */
  curtain: Schema.NullOr(
    Schema.Struct({
      from: Schema.Number,
      dir: Schema.Literals(["next", "prev"]),
      run: Schema.Number,
    }),
  ),
  /** The share card's frame once picked; the app's theme until then. */
  frame: Schema.NullOr(Schema.Literals(["dark", "light"])),
  /** What the last copy or save of the card did, shown on its button for a moment. */
  note: Schema.NullOr(Schema.Struct({ action: CardAction, ok: Schema.Boolean })),
  noteRun: Schema.Number,
  cardBusy: Schema.Boolean,
  /** Where a press on the story started, for a swipe between slides. */
  swipe: Schema.NullOr(Schema.Struct({ x: Schema.Number, y: Schema.Number })),
  /** The system asks for reduced motion: the story starts paused, with no curtain. */
  reducedMotion: Schema.Boolean,
  /** Below Tailwind's `sm`, where the start page lists the machines above its buttons. */
  narrow: Schema.Boolean,
});
type WrappedModel = typeof WrappedModel.Type;

type HistoryResult = {
  readonly args: {
    readonly environmentId: EnvironmentId;
    readonly connected: boolean;
    readonly attempt: number;
  };
  readonly result: AsyncResult.AsyncResult<WrappedHistory, WrappedHistoryError>;
};

/** client-runtime's createWrappedViewAtom, read from this page's queries. */
const wrappedState = (
  environments: ReadonlyArray<WrappedEnvironment>,
  histories: ReadonlyArray<HistoryResult>,
  patience: boolean,
) => {
  const byId = new Map(histories.map(({ args, result }) => [args.environmentId, result]));
  const ready: Array<WrappedHistory> = [];
  const statuses = environments.map((env): EnvironmentWrappedStatus => {
    const result = byId.get(env.environmentId);
    const status = ((): EnvironmentWrappedStatus["status"] => {
      // A saved year answers at once, also for a machine that is offline now.
      if (result?._tag === "Success") {
        ready.push(result.value);
        return "ready";
      }
      if (!env.connected || result === undefined) return env.connecting ? "loading" : "offline";
      if (result._tag === "Initial" || result.waiting) return "loading";
      return Option.match(AsyncResult.error(result), {
        onNone: () => "failed" as const,
        onSome: (error) => (error.reason === "offline" ? "failed" : error.reason),
      });
    })();
    return { environmentId: env.environmentId, label: env.label, status };
  });
  const isLoading = statuses.some(({ status }) => status === "loading");
  const isPending = isLoading && (ready.length === 0 || !patience);
  return { statuses, ready, isPending, isLoading };
};

class RetryEnvironments extends Command.Service<RetryEnvironments>()(
  "t3/WrappedView/RetryEnvironments",
  { args: { environmentIds: Schema.Array(EnvironmentId) }, success: Component.Noop },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      return ({ environmentIds }) =>
        Effect.forEach(environmentIds, (id) => environments.retry(id), { discard: true }).pipe(
          Effect.as(Component.noop),
        );
    }),
  );
}

/** apps/web's start page: which machines it lists, offers to add, and what it can do now. */
const startState = (
  props: { readonly environments: ReadonlyArray<WrappedEnvironment> },
  model: WrappedModel,
  histories: ReadonlyArray<HistoryResult>,
) => {
  const state = wrappedState(props.environments, histories, model.patience);
  const machines = deduplicateWrappedEnvironments(state.statuses);
  const addable = connectableWrappedEnvironments(
    state.statuses,
    (model.discovery?.machines ?? []).map((environment) => ({ environment })),
  );
  const isBusy =
    state.isPending ||
    model.connecting.length > 0 ||
    (machines.length === 0 && model.discovery?.refreshing === true);
  const report =
    model.tried && !state.isPending && state.ready.length > 0
      ? buildWrappedReport(state.ready, timeZone())
      : null;
  // Another computer can still bring enough.
  const isTooFew = report !== null && report.prompts < WRAPPED_MIN_PROMPTS;
  const canStart = !isBusy && !isTooFew && state.ready.length > 0;
  const canRetry = machines.some(({ status }) => status === "offline" || status === "failed");
  return { ...state, machines, addable, isBusy, isTooFew, canStart, canRetry };
};

const ReadPauseTime = Command.make("t3/WrappedView/ReadPauseTime", { args: {} }, () =>
  Effect.map(Clock.currentTimeMillis, (at) => WrappedMessage.PausedAt({ at })),
);

const timeZone = () => new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

const lookOf = (report: WrappedReport, index: number): SlideLook => {
  const id = slidesOf(report)[index] ?? "finale";
  return id === "finale" ? ENDING : LOOKS[id];
};

const stepTo = ($: { readonly model: WrappedModel }, index: number) => {
  const { playing } = $.model;
  if (playing === null) return null;
  const next = Math.max(0, Math.min(index, slidesOf(playing).length - 1));
  return next === $.model.index
    ? null
    : {
        index: next,
        run: $.model.run + 1,
        played: 0,
        playedFrom: null,
        curtain: $.model.reducedMotion
          ? null
          : {
              from: $.model.index,
              dir: next > $.model.index ? ("next" as const) : ("prev" as const),
              run: $.model.run,
            },
      };
};

/** apps/web's swipe: a mostly sideways move past 44 px. */
const swipeStep = (from: { readonly x: number; readonly y: number }, x: number, y: number) => {
  const dx = x - from.x;
  return Math.abs(dx) > 44 && Math.abs(dx) > Math.abs(y - from.y) * 1.3 ? (dx < 0 ? 1 : -1) : 0;
};

const WrappedViewBase = Html.component({
  name: "WrappedView",
  props: WrappedProps,
  model: WrappedModel,
  message: WrappedMessage,
  events: WrappedEvents,
  reads: { i18n: I18n, opened: StoredWrappedOpened },
  queries: {
    histories: {
      queryMany: GetWrappedHistory,
      args: ({ props, model }) =>
        props.environments.map(({ environmentId, connected }) => ({
          environmentId,
          connected,
          attempt: model.retries[environmentId] ?? 0,
        })),
    },
  },
  restore: false,
}).make({
  init: () => ({
    patience: false,
    tried: false,
    playing: null,
    index: 0,
    run: 1,
    paused: false,
    played: 0,
    playedFrom: null,
    discovery: null,
    connecting: [],
    retries: {},
    size: null,
    curtain: null,
    frame: null,
    note: null,
    noteRun: 0,
    cardBusy: false,
    swipe: null,
    reducedMotion: false,
    narrow: false,
  }),
  update: {
    ReceivedDiscovery: ($, { discovery }) => $.evolve({ discovery }),
    PressedConnect: ($, { environmentId, label }) =>
      $.model.connecting.includes(environmentId)
        ? $
        : $.evolve({ connecting: (ids) => [...ids, environmentId] }).run(
            ConnectRelayEnvironment.make({ environmentId, label }).pipe(
              Command.map(() => WrappedMessage.CompletedConnect({ environmentId })),
            ),
          ),
    PressedConnectAll: ($) => {
      const { addable } = startState($.props, $.model, $.queries.histories);
      return $.evolve({ connecting: addable.map(({ environmentId }) => environmentId) }).run(
        ...addable.map(({ environmentId, label }) =>
          ConnectRelayEnvironment.make({ environmentId, label }).pipe(
            Command.map(() => WrappedMessage.CompletedConnect({ environmentId })),
          ),
        ),
      );
    },
    CompletedConnect: ($, { environmentId }) =>
      $.evolve({ connecting: (ids) => ids.filter((id) => id !== environmentId) }),
    PressedReconnect: ($) => {
      const { statuses } = wrappedState($.props.environments, $.queries.histories, true);
      const retried = statuses.filter(({ status }) => status === "offline" || status === "failed");
      const failed = retried.filter(({ status }) => status === "failed");
      return $.evolve({
        retries: (counts) => ({
          ...counts,
          ...Object.fromEntries(
            failed.map(({ environmentId }) => [environmentId, (counts[environmentId] ?? 0) + 1]),
          ),
        }),
      }).run(
        RetryEnvironments.make({
          environmentIds: retried.map(({ environmentId }) => environmentId),
        }),
      );
    },
    ElapsedPatience: ($) => $.evolve({ patience: true }),
    PressedStart: ($) => {
      const state = startState($.props, $.model, $.queries.histories);
      if (state.isBusy || state.ready.length === 0) return $;
      const report = buildWrappedReport(state.ready, timeZone());
      return report.prompts < WRAPPED_MIN_PROMPTS
        ? $.evolve({ tried: true })
        : $.evolve({
            playing: report,
            index: 0,
            run: $.model.run + 1,
            paused: $.model.reducedMotion,
            played: 0,
            playedFrom: null,
          });
    },
    PressedClose: ($) => $.emit(WrappedEvents.RequestedClose()),
    PressedConnectDevices: ($) => $.emit(WrappedEvents.RequestedConnectDevices()),
    PressedStep: ($, { delta }) => {
      if ($.model.playing !== null && $.model.index === 0 && delta < 0) {
        return $.emit(WrappedEvents.RequestedClose());
      }
      const next = stepTo($, $.model.index + delta);
      return next === null ? $ : $.evolve(next);
    },
    PressedToggle: ($) => {
      const { playing } = $.model;
      if (playing === null) return $;
      if ($.model.index === slidesOf(playing).length - 1) {
        const first = stepTo($, 0);
        return first === null ? $ : $.evolve({ ...first, paused: false });
      }
      return $.model.paused
        ? $.evolve({ paused: false })
        : $.evolve({ paused: true }).run(ReadPauseTime.make({}));
    },
    PlayedFrom: ($, { at }) => $.evolve({ playedFrom: at }),
    PausedAt: ($, { at }) =>
      $.model.playedFrom === null
        ? $
        : $.evolve({ played: $.model.played + at - $.model.playedFrom, playedFrom: null }),
    Showed: ($) => ($.reads.opened ? $ : $.run(StoredWrappedOpened.set(true))),
    MeasuredCanvas: ($, size) => $.evolve({ size }),
    EndedCurtain: ($, { run }) => ($.model.curtain?.run === run ? $.evolve({ curtain: null }) : $),
    PressedFrame: ($, { frame }) => $.evolve({ frame }),
    PressedCard: ($, { action }) => {
      const { playing, size } = $.model;
      if (playing === null || $.model.cardBusy) return $;
      const vp = size ?? DEFAULT_SIZE;
      const m = messagesFor($.reads.i18n.locale);
      const args = {
        report: playing,
        layout: vp.w < vp.h ? ("port" as const) : ("land" as const),
        frame: $.model.frame ?? $.props.appearance ?? "dark",
        copy: shareCopy(m, playing, $.reads.i18n.locale),
      };
      const done = (ok: boolean) => WrappedMessage.CompletedCard({ action, ok });
      return $.evolve({ cardBusy: true }).run(
        (action === "save" ? SaveShareCard : CopyShareCard).make(args).pipe(Command.map(done)),
      );
    },
    CompletedCard: ($, note) => $.evolve({ cardBusy: false, note, noteRun: $.model.noteRun + 1 }),
    ElapsedCardNote: ($, { run }) => (run === $.model.noteRun ? $.evolve({ note: null }) : $),
    PressedCanvas: ($, swipe) => $.evolve({ swipe }),
    CancelledSwipe: ($) => ($.model.swipe === null ? $ : $.evolve({ swipe: null })),
    ReleasedCanvas: ($, { x, y }) => {
      const from = $.model.swipe;
      if (from === null) return $;
      const next = stepTo($, $.model.index + swipeStep(from, x, y));
      return next === null ? $.evolve({ swipe: null }) : $.evolve({ ...next, swipe: null });
    },
    ChangedReducedMotion: ($, { reduced }) => $.evolve({ reducedMotion: reduced }),
    ChangedNarrow: ($, { narrow }) => $.evolve({ narrow }),
    ElapsedSlide: ($) => {
      const next = stepTo($, $.model.index + 1);
      return next === null ? $ : $.evolve(next);
    },
  },
  subscriptions: ({ model, props, queries }) => {
    const playing = model.playing;
    // Enter starts only once every machine has been read; Start anyway is a button.
    const readingAny =
      playing === null && wrappedState(props.environments, queries.histories, true).isLoading;
    const last = playing === null ? 0 : slidesOf(playing).length - 1;
    return [
      Subscription.make("wrapped-showed", Stream.make(WrappedMessage.Showed())),
      HtmlSubscription.onMediaQuery("(prefers-reduced-motion: reduce)", (reduced) =>
        WrappedMessage.ChangedReducedMotion({ reduced }),
      ),
      playing === null &&
        HtmlSubscription.onMediaQuery("(max-width: 639px)", (narrow) =>
          WrappedMessage.ChangedNarrow({ narrow }),
        ),
      // apps/web looks for the account's machines once, on opening.
      playing === null &&
        props.connect === true &&
        connectDiscoverySubscription("wrapped-discovery", (discovery) =>
          WrappedMessage.ReceivedDiscovery({ discovery }),
        ),
      playing === null &&
        props.connect === true &&
        refreshDiscoveryOnMount("wrapped-discover-on-mount"),
      !model.patience &&
        Subscription.make(
          "wrapped-patience",
          Stream.fromEffect(Effect.as(Effect.sleep(PATIENCE), WrappedMessage.ElapsedPatience())),
        ),
      // Each slide plays for its look's time, then the next one shows.
      playing !== null &&
        !model.paused &&
        model.index < last &&
        Subscription.make(
          "wrapped-slide",
          [model.run, model.played, lookOf(playing, model.index).dur],
          ([, played, dur]) =>
            Stream.concat(
              Stream.fromEffect(
                Effect.map(Clock.currentTimeMillis, (at) => WrappedMessage.PlayedFrom({ at })),
              ),
              Stream.fromEffect(
                Effect.as(Effect.sleep(Math.max(0, dur - played)), WrappedMessage.ElapsedSlide()),
              ),
            ),
        ),
      model.curtain !== null &&
        Subscription.make("wrapped-curtain", [model.curtain.run], ([run]) =>
          Stream.fromEffect(Effect.as(Effect.sleep(CURTAIN), WrappedMessage.EndedCurtain({ run }))),
        ),
      model.note !== null &&
        Subscription.make("wrapped-card-note", [model.noteRun], ([run]) =>
          Stream.fromEffect(
            Effect.as(Effect.sleep(NOTE_TIME), WrappedMessage.ElapsedCardNote({ run })),
          ),
        ),
      HtmlSubscription.onDocument(
        "keydown",
        (press) => {
          if (press.meta || press.ctrl || press.alt || press.modal || press.defaultPrevented) {
            return undefined;
          }
          if (press.key === "Escape") return WrappedMessage.PressedClose();
          if (playing === null) {
            return press.key === "Enter" && !press.editable && !readingAny
              ? WrappedMessage.PressedStart()
              : undefined;
          }
          if (press.key === "ArrowRight") return WrappedMessage.PressedStep({ delta: 1 });
          if (press.key === "ArrowLeft") return WrappedMessage.PressedStep({ delta: -1 });
          return press.key === " " && !press.editable ? WrappedMessage.PressedToggle() : undefined;
        },
        { capture: true, preventDefault: true },
      ),
    ];
  },
  view: (h, model) => {
    const locale = h.reads.i18n.locale;
    const m = messagesFor(locale);
    if (model.playing !== null) return storyView(h, model, model.playing, h.props, m, locale);
    const start = startState(h.props, model, h.queries.histories);
    const { machines, addable, isTooFew, canStart, canRetry, isBusy } = start;
    const note = (status: EnvironmentWrappedStatus["status"]) => {
      switch (status) {
        case "ready":
          return null;
        case "loading":
          return m(msg("reading…"));
        case "offline":
          return m(msg("offline"));
        case "outdated":
          return m(msg("update T3 Code there"));
        case "denied":
          return m(msg("no access to its history"));
        case "failed":
          return m(msg("could not be read"));
      }
    };
    const machineList = [
      ...machines.map((env) => {
        const shown = note(env.status);
        return h.p
          .key(env.environmentId)
          .class(
            shown === null ? "font-semibold leading-snug" : "font-semibold leading-snug opacity-65",
          )
          .children(shown === null ? env.label : `${env.label} · ${shown}`);
      }),
      ...addable.map((env) => {
        const adding = model.connecting.includes(env.environmentId);
        return h.p
          .key(`add:${env.environmentId}`)
          .class("flex items-center gap-2 sm:justify-end")
          .children(
            env.label,
            Button(h, {
              size: "sm",
              variant: "secondary",
              disabled: adding,
              onPress: WrappedMessage.PressedConnect({
                environmentId: env.environmentId,
                label: env.label,
              }),
            }).children(adding ? m(msg("Connecting…")) : m(msg("Connect"))),
          );
      }),
    ];
    return h.div
      .attr("data-wrapped", "start")
      .class("fixed inset-0 z-50 overflow-hidden px-[clamp(24px,4.4vw,88px)] font-sans")
      .onMount(InstallStyles({ css: START_CSS }))
      .style({
        background: ENDING.bg,
        color: ENDING.ink,
        "--contrast-foreground": ENDING.ink,
        "--contrast-accent": "rgba(28,16,54,.1)",
        "--primary": ENDING.accent,
        "--contrast-primary-foreground": "#FFFFFF",
        "--primary-foreground": "#FFFFFF",
      })
      .children(
        h.h1
          .class(
            isElectron
              ? "-ml-[0.03em] max-w-[11em] pt-[clamp(54px,8vh,92px)] text-[clamp(40px,min(8.2vw,15vh),150px)] leading-none font-bold tracking-[-0.05em] text-balance"
              : "-ml-[0.03em] max-w-[11em] pt-[clamp(34px,7vh,80px)] text-[clamp(40px,min(8.2vw,15vh),150px)] leading-none font-bold tracking-[-0.05em] text-balance",
          )
          .children(isTooFew ? m(msg("Not enough prompts.")) : m(msg("Your year in T3 Code."))),
        h.div
          .class(
            "absolute inset-x-0 bottom-[32vh] flex items-end justify-between gap-8 overflow-hidden px-[inherit]",
          )
          .children(
            wordmark(h, "wr-mark"),
            model.narrow
              ? null
              : h.div
                  .class("max-h-[36vh] overflow-y-auto pb-5 text-right")
                  .children(...machineList),
          ),
        h.div
          .class(
            "absolute inset-x-0 top-[68vh] bottom-0 overflow-hidden border-t-[3px] border-[#3B1A9E] bg-[#C6B1FA] px-[inherit]",
          )
          .children(
            h.div
              .class(
                "mask-[linear-gradient(rgb(0_0_0/0.42),transparent_44%)] sm:mask-[linear-gradient(rgb(0_0_0/0.42),transparent_72%)]",
              )
              .children(wordmark(h, "wr-mirror")),
          ),
        h.div
          .class(
            "absolute inset-x-0 bottom-0 flex flex-col gap-4 px-[inherit] pb-[clamp(20px,4vh,44px)]",
          )
          .children(
            model.narrow
              ? h.div.class("max-h-[24vh] overflow-y-auto").children(...machineList)
              : null,
            h.div
              .class("flex flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-end")
              .children(
                h.div.class("flex justify-between gap-2 max-sm:-mx-3.5").children(
                  Button(h, {
                    size: "lg",
                    variant: "ghost",
                    onPress: WrappedMessage.PressedClose(),
                  }).children(m(msg("Back"))),
                  canRetry &&
                    (canStart || isTooFew) &&
                    Button(h, {
                      size: "lg",
                      variant: "ghost",
                      onPress: WrappedMessage.PressedReconnect(),
                    }).children(m(msg("Reconnect"))),
                  Button(h, {
                    size: "lg",
                    variant: "ghost",
                    onPress: WrappedMessage.PressedConnectDevices(),
                  }).children(m(msg("Connect devices"))),
                ),
                ...(isTooFew
                  ? []
                  : canRetry && !canStart && !isBusy
                    ? [
                        Button(h, {
                          size: "lg",
                          onPress: WrappedMessage.PressedReconnect(),
                        }).children(m(msg("Reconnect"))),
                      ]
                    : machines.length === 0 && addable.length > 0
                      ? [
                          Button(h, {
                            size: "lg",
                            disabled: model.connecting.length > 0,
                            onPress: WrappedMessage.PressedConnectAll(),
                          }).children(m(msg("Connect all"))),
                        ]
                      : [
                          // A slow machine is still being read: Start waits for it, Start anyway does not.
                          canStart &&
                            start.isLoading &&
                            Button(h, {
                              size: "lg",
                              variant: "ghost",
                              onPress: WrappedMessage.PressedStart(),
                            }).children(m(msg("Start anyway"))),
                          Button(h, {
                            size: "lg",
                            disabled: !canStart || start.isLoading,
                            onPress: WrappedMessage.PressedStart(),
                          }).children(
                            isBusy || start.isLoading
                              ? m(msg("Reading your year…"))
                              : m(msg("Start")),
                          ),
                        ]),
              ),
          ),
      );
  },
});

const DEFAULT_SIZE = { w: 1280, h: 800 };

const START_CSS = `
.wr-mark{animation:wrMark 720ms cubic-bezier(.22,1,.36,1) both}
.wr-mirror{animation:wrMirror 720ms cubic-bezier(.22,1,.36,1) both}
@keyframes wrMark{from{transform:translate3d(0,100%,0)}to{transform:translate3d(0,0,0)}}
@keyframes wrMirror{from{transform:translate3d(0,-100%,0) scaleY(-1)}to{transform:translate3d(0,0,0) scaleY(-1)}}
@media (prefers-reduced-motion:reduce){.wr-mark,.wr-mirror{animation-duration:1ms}}
`;

/** The start page's T3, standing on the water, and its reflection in it. */
const wordmark = <Msg>(h: Html.H<Msg>, motion: "wr-mark" | "wr-mirror") =>
  h.svg
    .attr("viewBox", T3_WORDMARK_VIEW_BOX)
    .attr("preserveAspectRatio", "xMinYMax meet")
    .attr("aria-hidden", "true")
    .attr("data-wrapped-mark", motion === "wr-mark" ? "mark" : "reflection")
    .class(
      `${motion} block h-[clamp(132px,33vh,420px)] w-auto max-w-full fill-current text-[#3B1A9E]`,
    )
    .children(h.path.attr("d", T3_WORDMARK_PATH));

/** apps/web's WrappedStory slideVars: each slide's palette, and the shared Button's tokens. */
const slideVars = (look: SlideLook, vp: Vp) => ({
  "--hz-m": `${look.id === "finale" && vp.portrait ? finaleLayout(vp).edge : vp.m}px`,
  "--hg-bg": look.bg,
  "--hg-ink": look.ink,
  "--hg-dim": look.dim,
  "--hg-accent": look.accent,
  "--hg-chrome": look.dark ? "#F5F6F8" : "#111318",
  "--background": "var(--hg-bg)",
  "--secondary": "color-mix(in srgb,var(--hg-bg) 84%,var(--hg-chrome))",
  "--contrast-secondary-foreground": "var(--hg-chrome)",
  "--contrast-ring": "var(--hg-chrome)",
  "--control-radius": "10px",
});

/** The story's own stylesheet, shared with apps/web, while the story shows. */
const InstallStyles = Mount.make(
  "InstallWrappedStyles",
  { args: { css: Schema.String } },
  (_node, { css }) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const style = document.createElement("style");
        style.textContent = css;
        document.head.append(style);
        return style;
      }),
      (style) => Effect.sync(() => style.remove()),
    ).pipe(Effect.as(Component.noop)),
);

/** The story's canvas size, which every slide and the card lay out from. */
export const MeasureWrappedCanvas = Mount.makeStream(
  "MeasureWrappedCanvas",
  { args: {} },
  (node: HTMLElement) =>
    Stream.callback<{ readonly w: number; readonly h: number }>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const read = () =>
            Queue.offerUnsafe(queue, { w: node.clientWidth, h: node.clientHeight });
          read();
          if (typeof ResizeObserver === "undefined") return () => {};
          const observer = new ResizeObserver(read);
          observer.observe(node);
          return () => observer.disconnect();
        }),
        (cleanup) => Effect.sync(cleanup),
      ),
    ),
);

const cardView = (
  h: Html.H<typeof WrappedMessage.Type>,
  model: WrappedModel,
  report: WrappedReport,
  vp: Vp,
  frame: CardFrame,
  m: ReturnType<typeof messagesFor>,
  locale: string,
) => {
  const { w, portrait } = vp;
  const { bar, cw, ch, cx, cy, edge, ctlBottom } = finaleLayout(vp);
  const caption = m(msg("See you next year."));
  const scene = buildShareCard(
    report,
    portrait ? "port" : "land",
    frame,
    shareCopy(m, report, locale),
  );
  const gridEdge = portrait ? Math.min(edge, (w - MIN_GRID_WIDTH) / 2) : cx;
  const saveLabel = bar ? m(msg("Save PNG")) : m(msg("Save"));
  const copyLabel = bar ? m(msg("Copy Image")) : m(msg("Copy"));
  // On a narrow phone, long words leave icons alone.
  const widest = Math.max(
    ...[m(msg("Close")), copyLabel, saveLabel].map((label) => 42 + measure(label, 13, 500, 0)),
  );
  const iconsOnly = !bar && widest * 3 + 16 > w - 2 * gridEdge;
  const size = bar ? "lg" : "xl";
  const said = (action: CardAction, label: string) =>
    model.note?.action === action
      ? model.note.ok
        ? action === "copy"
          ? m(msg("Copied"))
          : m(msg("Saved"))
        : m(msg("Failed"))
      : iconsOnly
        ? null
        : label;
  const noSwipe = WrappedMessage.CancelledSwipe();
  const close = Button(h, { variant: "secondary", size, onPress: WrappedMessage.PressedClose() })
    .key("close")
    .children(m(msg("Close")));
  const frames = h.div
    .key("frames")
    .class("hz-themes")
    .attr("role", "group")
    .attr("aria-label", m(msg("Card frame")))
    .children(
      ...(
        [
          ["dark", "#0B0D12", m(msg("Dark"))],
          ["light", "#F4F2EC", m(msg("Light"))],
        ] as const
      ).map(([id, swatch, label]) =>
        h.button
          .key(id)
          .attr("type", "button")
          .attr("aria-label", label)
          .attr("aria-pressed", frame === id ? "true" : "false")
          .on("click", WrappedMessage.PressedFrame({ frame: id }))
          .children(h.span.class("hz-swatch").style({ background: swatch }), bar ? label : null),
      ),
    );
  const copy = Button(h, {
    variant: "secondary",
    size,
    onPress: WrappedMessage.PressedCard({ action: "copy" }),
  })
    .key("copy")
    .attr("aria-label", m(msg("Copy Image")))
    .children(LucideIcon(h, Copy, { size: 16 }), said("copy", copyLabel));
  const save = Button(h, {
    variant: "secondary",
    size,
    onPress: WrappedMessage.PressedCard({ action: "save" }),
  })
    .key("save")
    .attr("aria-label", saveLabel)
    .children(LucideIcon(h, Download, { size: 16 }), said("save", saveLabel));
  return h.div.class("hz-stage").children(
    h.h2
      .class("hz-abs")
      .style({
        left: `${cx}px`,
        width: `${cw}px`,
        top: `${cy - captionSize(vp) * 1.1 - Math.round(clamp(10, vp.h * 0.018, 18))}px`,
        margin: "0",
        fontSize: `${fit(caption, captionSize(vp), 700, -0.05, cw)}px`,
        fontWeight: "700",
        lineHeight: "1.1",
        letterSpacing: "-0.05em",
        whiteSpace: "nowrap",
      })
      .children(
        h.span
          .class("hz-mask")
          .children(h.span.class("hz-up").style({ "--d": "260ms" }).children(caption)),
      ),
    h.div
      .class("hz-card-wrap")
      .style({ left: `${cx}px`, top: `${cy}px` })
      .children(
        h.div
          .class("hz-card")
          .style({ width: `${cw}px`, height: `${ch}px`, borderRadius: "24px" })
          .children(
            sceneSvg(h, scene, m(msg`T3 Code Wrapped ${{ year: String(report.year) }} share card`)),
          ),
      ),
    ...(bar
      ? [
          h.div
            .key("left")
            .class("hz-ctl-row hz-fade")
            .style({ left: `${edge}px`, bottom: `${ctlBottom}px`, "--d": "620ms" })
            .on("pointerdown", noSwipe)
            .children(close, frames),
          h.div
            .key("right")
            .class("hz-ctl-row hz-fade")
            .style({ right: `${edge}px`, bottom: `${ctlBottom}px`, "--d": "700ms" })
            .on("pointerdown", noSwipe)
            .children(copy, save),
        ]
      : [
          h.div
            .key("grid")
            .class("hz-ctl-grid hz-fade")
            .style({
              left: `${gridEdge}px`,
              right: `${gridEdge}px`,
              top: `${cy + ch + 10}px`,
              "--d": "620ms",
            })
            .on("pointerdown", noSwipe)
            .children(
              h.div.class("hz-ctl-actions").children(close, copy, save),
              Button(h, {
                variant: "secondary",
                size,
                onPress: WrappedMessage.PressedStep({ delta: -1 }),
              })
                .attr("aria-label", m(msg("Previous")))
                .children(
                  LucideIcon(h, ChevronLeft, { size: 16 }),
                  iconsOnly ? null : m(msg("Back")),
                ),
              frames,
              Button(h, { variant: "secondary", size, onPress: WrappedMessage.PressedToggle() })
                .attr("aria-label", m(msg("Replay")))
                .children(
                  iconsOnly ? null : m(msg("Replay")),
                  LucideIcon(h, RotateCw, { size: 16 }),
                ),
            ),
        ]),
  );
};

const storyView = (
  h: Html.H<typeof WrappedMessage.Type>,
  model: WrappedModel,
  report: WrappedReport,
  props: { readonly appearance?: CardFrame | undefined },
  m: ReturnType<typeof messagesFor>,
  locale: string,
) => {
  const slides = slidesOf(report);
  const id = slides[model.index] ?? "finale";
  const look = lookOf(report, model.index);
  const last = slides.length - 1;
  const size = model.size ?? DEFAULT_SIZE;
  const vp = metrics(size.w, size.h, isElectron);
  const frame = model.frame ?? props.appearance ?? "dark";
  const body =
    id === "finale"
      ? [cardView(h, model, report, vp, frame, m, locale)]
      : id === "title"
        ? (() => {
            const title = titleSlide(m, report, locale);
            return [
              h.h2
                .class("text-[clamp(40px,8vw,140px)] leading-none font-bold tracking-[-0.05em]")
                .style({ color: look.accent })
                .children(title.name),
              h.p.class("mt-6 max-w-[32em] text-[clamp(18px,2vw,28px)]").children(title.line),
            ];
          })()
        : [
            h.h2
              .class(
                "max-w-[14em] text-[clamp(32px,6vw,96px)] leading-none font-bold tracking-[-0.05em] text-balance",
              )
              .children(slideHeadline(m, id, report, locale)),
          ];
  const hideTransport = id === "finale" && !finaleLayout(vp).bar;
  const curtain = model.curtain;
  return h.div
    .attr("data-wrapped", "story")
    .attr("lang", locale)
    .class("hz-root hg-root")
    .onMount(InstallStyles({ css: WRAPPED_CSS }))
    .children(
      h.div
        .class("hz-canvas")
        .attr("data-slide", id)
        .attr("data-tone", look.dark ? "dark" : "light")
        .style(slideVars(look, vp))
        .onMount(
          MeasureWrappedCanvas({}).pipe(
            Mount.map(({ w, h }) => WrappedMessage.MeasuredCanvas({ w, h })),
          ),
        )
        .on("pointerdown", ({ x, y }) => WrappedMessage.PressedCanvas({ x, y }))
        .on("pointerup", ({ x, y }) => WrappedMessage.ReleasedCanvas({ x, y }))
        .on("pointercancel", WrappedMessage.CancelledSwipe())
        .children(
          h.div
            .key(`slide:${model.run}`)
            .class("hz-beat")
            .children(
              id === "finale"
                ? body
                : h.div
                    .class("absolute inset-x-[var(--hz-m)]")
                    .style({ top: `${vp.top}px` })
                    .children(...body),
            ),
          h.div.class("hg-chrome").children(
            hideTransport
              ? null
              : h.div
                  .class("hz-transport [--control-radius:999px]")
                  .on("pointerdown", WrappedMessage.CancelledSwipe())
                  .children(
                    Button(h, {
                      size: "xl",
                      variant: "secondary",
                      onPress: WrappedMessage.PressedStep({ delta: -1 }),
                    }).children(LucideIcon(h, ChevronLeft, { size: 16 }), m(msg("Back"))),
                    model.index !== last &&
                      Button(h, {
                        size: "xl",
                        variant: "secondary",
                        onPress: WrappedMessage.PressedToggle(),
                      })
                        .attr("aria-pressed", model.paused ? "true" : "false")
                        .children(
                          h.span
                            .class("absolute inset-0 overflow-hidden rounded-[inherit]")
                            .children(
                              // The slide's time, as a fill that runs once and holds while paused.
                              h.span
                                .key(`progress:${model.run}`)
                                .attr("data-wrapped-progress", model.paused ? "held" : "running")
                                .class(model.paused ? "hz-pill-prog run hold" : "hz-pill-prog run")
                                .style({ background: look.accent, "--dur": `${look.dur}ms` }),
                            ),
                          LucideIcon(h, model.paused ? Play : Pause, { size: 16 }),
                          model.paused ? m(msg("Play")) : m(msg("Pause")),
                        ),
                    model.index === last
                      ? Button(h, {
                          size: "xl",
                          variant: "secondary",
                          onPress: WrappedMessage.PressedToggle(),
                        }).children(m(msg("Replay")), LucideIcon(h, RotateCw, { size: 16 }))
                      : Button(h, {
                          size: "xl",
                          variant: "secondary",
                          onPress: WrappedMessage.PressedStep({ delta: 1 }),
                        }).children(m(msg("Next")), LucideIcon(h, ChevronRight, { size: 16 })),
                  ),
          ),
          curtain === null
            ? null
            : h.div
                .key(`curtain:${curtain.run}`)
                .attr("aria-hidden", "true")
                .attr("data-wrapped-curtain", curtain.dir)
                .class(`hg-curtain ${curtain.dir}`)
                .style(slideVars(lookOf(report, curtain.from), vp))
                .children(h.div.class("hg-curtain-inner")),
        ),
    );
};

export const WrappedView = WrappedViewBase.pipe(
  Component.provide([
    GetWrappedHistory.layer,
    ConnectRelayEnvironment.layer,
    RefreshRelayDiscovery.layer,
    RetryEnvironments.layer,
  ]),
);
