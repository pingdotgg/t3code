import {
  connectableWrappedEnvironments,
  countWrappedUsage,
  deduplicateWrappedEnvironments,
  readsWrappedUsage,
  type WrappedSessionGrants,
  wrappedUsageSince,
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
import {
  AuthDiagnosticsReadScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
} from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { wrappedTitledThreads } from "@t3tools/client-runtime/state/wrapped-away";
import { resolveEnvironmentMachineKind, type ServerConfig } from "@t3tools/contracts/server";
import { wrappedMachines } from "@t3tools/shared/wrappedMachines";
import type { UsageSummary } from "@t3tools/contracts/usage";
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
import { GetWrappedUsage } from "../queries/wrapped/GetWrappedUsage.ts";
import { LiveServerConfig } from "../queries/LiveServerConfig.ts";
import { GetSessionGrants } from "../queries/settings/GetSessionGrants.ts";
import type { SessionGrantsResult } from "./settings/connections/connectionsData.ts";
import {
  SaveUsageAccess,
  UsageAccessDialog,
  usageAccessAnswers,
  usageAccessPromptKey,
} from "./usage/UsageAccess.ts";
import * as Environments from "../services/Environments.ts";
import { Button, LucideIcon, Toast } from "../ui/index.ts";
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
import {
  ArtPoint,
  awaySlide,
  LapPoint,
  longestThreadSlide,
  ThreadPoint,
  workdaySlide,
} from "./wrapped/wrappedArt.ts";
import { slideHeadline } from "./wrapped/wrappedCopy.ts";
import {
  agentsSlide,
  CityPoint,
  handoffsSlide,
  launchesSlide,
  machinesSlide,
  spendSlide,
  titleCitySlide,
} from "./wrapped/wrappedPointedArt.ts";
import {
  familiesSlide,
  hoursSlide,
  mainModelSlide,
  promptsPerDaySlide,
  rankingSlide,
  startSlide,
} from "./wrapped/wrappedSlideArt.ts";
import { StoredWrappedOpened } from "./wrapped/wrappedNotice.ts";

// Port of apps/web/src/components/wrapped/WrappedPage.tsx and WrappedStory.tsx: a start page that
// reads every machine's year, then the story, one slide at a time.

/** How long the start page waits for every machine before it starts without the slow ones. */
const PATIENCE = "5 seconds";
/** How long the start page waits for a first scan of every agent's history. */
const USAGE_PATIENCE = "8 seconds";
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
  /** A held Escape or Space in the story: claimed so it reaches nothing else, then dropped. */
  HeldKey: {},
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
  /** The usage wait for this many open questions is over. */
  ElapsedUsagePatience: { prompts: Schema.Number },
  ToggledAccess: { key: Schema.String, checked: Schema.Boolean },
  PressedAnswerAccess: { allow: Schema.Boolean },
  CompletedSaveAccess: { keys: Schema.Array(Schema.String), error: Schema.NullOr(Schema.String) },
  ClosedAccess: {},
  PointedArt: { point: ArtPoint },
  PointedThread: { point: ThreadPoint },
  PointedLap: { point: LapPoint },
  PointedRow: { point: Schema.NullOr(Schema.String) },
  PointedCity: { point: CityPoint },
  MeasuredRoom: { room: Schema.Number },
  ReadTitles: { titles: Schema.Record(Schema.String, Schema.String) },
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
  /** The numbers of open usage questions whose wait for every tool's spend is over. */
  usageWaited: Schema.Array(Schema.Number),
  /** Usage questions closed without an answer; a slower machine can still bring new ones. */
  dismissedPrompts: Schema.Array(Schema.String),
  /** Agents switched off in the usage question. */
  declined: Schema.Array(Schema.String),
  /** Where a pointer reads the slide's chart. */
  pointed: ArtPoint,
  /** The longest thread's day under a pointer. */
  threadPoint: ThreadPoint,
  /** The workday's thread under a pointer. */
  lapPoint: LapPoint,
  /** The row or band of the launches, handoffs or agents slide under a pointer. */
  rowPoint: Schema.NullOr(Schema.String),
  /** The handoffs' total has counted up, and stays put once a band was pointed at. */
  handoffCounted: Schema.Boolean,
  /** The title's tower under a pointer, or its record day. */
  cityPoint: CityPoint,
  /** The machines slide's room below its sentence, which only the browser knows. */
  machinesRoom: Schema.Number,
  /** Titles by thread id, for the slides that show one while a pointer is on it. */
  titles: Schema.Record(Schema.String, Schema.String),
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
  const sources: Array<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly connected: boolean;
    readonly history: WrappedHistory;
  }> = [];
  const statuses = environments.map((env): EnvironmentWrappedStatus => {
    const result = byId.get(env.environmentId);
    const status = ((): EnvironmentWrappedStatus["status"] => {
      // A saved year answers at once, also for a machine that is offline now.
      if (result?._tag === "Success") {
        ready.push(result.value);
        sources.push({
          environmentId: env.environmentId,
          label: env.label,
          connected: env.connected,
          history: result.value,
        });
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
  return { statuses, ready, sources, isPending, isLoading };
};

type Read<A, E = never> = ReadonlyArray<{
  readonly args: { readonly environmentId: EnvironmentId | null };
  readonly result: AsyncResult.AsyncResult<A, E>;
}>;

interface WrappedQueries {
  readonly histories: ReadonlyArray<HistoryResult>;
  readonly grants: Read<SessionGrantsResult>;
  readonly configs: Read<ServerConfig>;
  readonly usage: Read<UsageSummary, unknown>;
}

const successOf = <A, E>(reads: Read<A, E>, environmentId: EnvironmentId) => {
  const result = reads.find(({ args }) => args.environmentId === environmentId)?.result;
  return result?._tag === "Success" ? result.value : null;
};

const grantsOf = (queries: WrappedQueries, environmentId: EnvironmentId) => {
  const grants = successOf(queries.grants, environmentId);
  if (grants === null || grants.failed) return null;
  const has = (scope: string) => grants.authenticated && grants.scopes.includes(scope);
  return {
    canRead: has(AuthDiagnosticsReadScope) && has(AuthOrchestrationReadScope),
    canAnswer: has(AuthProvidersManageScope),
  } satisfies WrappedSessionGrants;
};

/** Adding up a year takes over 100 ms with many machines, so the last one is kept. */
let built: {
  readonly histories: ReadonlyArray<WrappedHistory>;
  readonly report: WrappedReport;
} | null = null;
const reportOf = (histories: ReadonlyArray<WrappedHistory>) => {
  if (
    built?.histories.length !== histories.length ||
    histories.some((history, index) => history !== built?.histories[index])
  ) {
    built = { histories, report: buildWrappedReport(histories, timeZone()) };
  }
  return built.report;
};

/** How many usage access answers a machine has, so an answer reads its usage again. */
const answeredOf = (config: ServerConfig | null) =>
  Object.values(config?.settings.providerInstances ?? {}).filter(
    (instance) => instance?.usageAccess !== undefined,
  ).length;

/** The machines whose usage the Spend and Machines slides compare with, and from when. */
const usageArgs = (
  environments: ReadonlyArray<WrappedEnvironment>,
  queries: Omit<WrappedQueries, "usage">,
  patience: boolean,
) => {
  const state = wrappedState(environments, queries.histories, patience);
  const report = state.isPending || state.ready.length === 0 ? null : reportOf(state.ready);
  const since = wrappedUsageSince(report, state.ready);
  if (since === null) return [];
  // A machine offline now answers with the usage this device saved of it.
  return state.sources.flatMap(({ environmentId, connected, history }) =>
    readsWrappedUsage(
      { environmentId, label: "", kind: "server", history, usage: null, hasUnreadAgents: false },
      grantsOf({ ...queries, usage: [] }, environmentId),
    )
      ? [
          {
            environmentId,
            connected,
            since,
            answered: answeredOf(successOf(queries.configs, environmentId)),
          },
        ]
      : [],
  );
};

/**
 * client-runtime's createWrappedViewAtom: each machine's year, then what every tool there spent,
 * waiting a while for a first scan and for answers to what may be read.
 */
const countedState = (
  environments: ReadonlyArray<WrappedEnvironment>,
  queries: WrappedQueries,
  model: { readonly patience: boolean; readonly usageWaited: ReadonlyArray<number> },
) => {
  const state = wrappedState(environments, queries.histories, model.patience);
  const report = state.isPending || state.ready.length === 0 ? null : reportOf(state.ready);
  const since = wrappedUsageSince(report, state.ready);
  const sources = state.sources.map(({ environmentId, label, history }) => ({
    environmentId,
    label,
    kind: resolveEnvironmentMachineKind(successOf(queries.configs, environmentId)),
    history,
    usage: null,
    hasUnreadAgents: false,
  }));
  const counted =
    since === null
      ? { sources, accessPrompts: [], counting: new Set<EnvironmentId>() }
      : countWrappedUsage(
          sources.map((source) => {
            const { environmentId } = source;
            const result = queries.usage.find(
              ({ args }) => args.environmentId === environmentId,
            )?.result;
            return {
              source,
              session: grantsOf(queries, environmentId),
              config: successOf(queries.configs, environmentId),
              usage:
                result === undefined
                  ? null
                  : {
                      summary: result._tag === "Success" ? result.value : null,
                      reading: result._tag === "Initial" || result.waiting,
                    },
            };
          }),
        );
  const { accessPrompts, counting } = counted;
  const isPending =
    state.isPending || (counting.size > 0 && !model.usageWaited.includes(accessPrompts.length));
  const machines = wrappedMachines(counted.sources);
  const statuses = state.statuses.map((env): EnvironmentWrappedStatus =>
    counting.has(env.environmentId) ? { ...env, status: "loading" } : env,
  );
  return {
    statuses,
    ready: state.ready,
    isPending,
    isLoading: statuses.some(({ status }) => status === "loading"),
    accessPrompts,
    counting: counting.size > 0,
    report: isPending || report === null ? null : { ...report, ...(machines ? { machines } : {}) },
  };
};

/** Titles of the story's threads one machine knows; none when it cannot say. */
class ReadThreadTitles extends Command.Service<ReadThreadTitles>()(
  "t3/WrappedView/ReadThreadTitles",
  {
    args: { environmentId: EnvironmentId, threadIds: Schema.Array(Schema.String) },
    success: Schema.Record(Schema.String, Schema.String),
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      return ({ environmentId, threadIds }) =>
        environments.rpc(environmentId).client.pipe(
          Effect.flatMap((client) =>
            client[ORCHESTRATION_V2_WS_METHODS.getThreadTitles]({
              threadIds: threadIds.map((threadId) => ThreadId.make(threadId)),
            }),
          ),
          Effect.orElseSucceed(() => ({})),
        );
    }),
  );
}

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
  queries: WrappedQueries,
) => {
  const state = countedState(props.environments, queries, model);
  const machines = deduplicateWrappedEnvironments(state.statuses);
  const addable = connectableWrappedEnvironments(
    state.statuses,
    (model.discovery?.machines ?? []).map((environment) => ({ environment })),
  );
  const isBusy =
    state.isPending ||
    model.connecting.length > 0 ||
    (machines.length === 0 && model.discovery?.refreshing === true);
  // Another computer can still bring enough.
  const isTooFew =
    model.tried && state.report !== null && state.report.prompts < WRAPPED_MIN_PROMPTS;
  const canStart = !isBusy && !isTooFew && state.report !== null;
  // A slower machine can bring its question after the first ones were answered or closed.
  const openPrompts = state.accessPrompts.filter(
    (prompt) => !model.dismissedPrompts.includes(usageAccessPromptKey(prompt)),
  );
  const canRetry = machines.some(({ status }) => status === "offline" || status === "failed");
  return { ...state, machines, addable, isBusy, isTooFew, canStart, canRetry, openPrompts };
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
        pointed: null,
        threadPoint: null,
        lapPoint: null,
        rowPoint: null,
        handoffCounted: false,
        cityPoint: null,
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
    grants: {
      queryMany: GetSessionGrants,
      args: ({ props }) =>
        props.environments.flatMap(({ environmentId, connected }) =>
          connected ? [{ environmentId }] : [],
        ),
      restore: false,
    },
    configs: {
      queryMany: LiveServerConfig,
      args: ({ props }) =>
        props.environments.flatMap(({ environmentId, connected }) =>
          connected ? [{ environmentId }] : [],
        ),
      restore: false,
    },
    usage: {
      queryMany: GetWrappedUsage,
      // The queries it reads open before it, but are not all there on its first read.
      args: ({ props, model, queries }) =>
        model.playing === null
          ? usageArgs(
              props.environments,
              {
                histories: queries.histories ?? [],
                grants: queries.grants ?? [],
                configs: queries.configs ?? [],
              },
              model.patience,
            )
          : [],
      restore: false,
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
    usageWaited: [],
    dismissedPrompts: [],
    declined: [],
    pointed: null,
    threadPoint: null,
    lapPoint: null,
    rowPoint: null,
    handoffCounted: false,
    cityPoint: null,
    machinesRoom: 0,
    titles: {},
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
      const { addable } = startState($.props, $.model, $.queries);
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
      const state = startState($.props, $.model, $.queries);
      // An open usage question has its own Enter.
      if (state.isBusy || state.report === null || state.openPrompts.length > 0) return $;
      const report = state.report;
      // The report has no titles, so nothing that is made from it can show one.
      const threadIds = wrappedTitledThreads(report);
      const named = state.statuses.flatMap(({ environmentId, status }) =>
        threadIds.length > 0 && (status === "ready" || status === "loading")
          ? [
              ReadThreadTitles.make({ environmentId, threadIds }).pipe(
                Command.map((titles) => WrappedMessage.ReadTitles({ titles })),
              ),
            ]
          : [],
      );
      return report.prompts < WRAPPED_MIN_PROMPTS
        ? $.evolve({ tried: true })
        : $.run(...named).evolve({
            playing: report,
            index: 0,
            run: $.model.run + 1,
            paused: $.model.reducedMotion,
            played: 0,
            playedFrom: null,
          });
    },
    PressedClose: ($) => $.emit(WrappedEvents.RequestedClose()),
    HeldKey: ($) => $,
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
    ElapsedUsagePatience: ($, { prompts }) =>
      $.evolve({ usageWaited: (waited) => [...waited, prompts] }),
    ToggledAccess: ($, { key, checked }) =>
      $.evolve({
        declined: (declined) =>
          checked ? declined.filter((each) => each !== key) : [...declined, key],
      }),
    PressedAnswerAccess: ($, { allow }) => {
      const { openPrompts } = startState($.props, $.model, $.queries);
      return $.run(
        SaveUsageAccess.make({
          answers: usageAccessAnswers(openPrompts, $.model.declined, allow),
        }).pipe(
          Command.map((error) =>
            WrappedMessage.CompletedSaveAccess({
              keys: openPrompts.map(usageAccessPromptKey),
              error,
            }),
          ),
        ),
      );
    },
    // A failed save says so and asks again; an answer closes the question.
    CompletedSaveAccess: ($, { keys, error }) =>
      error === null
        ? $.evolve({ dismissedPrompts: (dismissed) => [...dismissed, ...keys] })
        : $.send(
            Toast.Owner,
            Toast.add({
              id: "usage-access",
              variant: "error",
              title: messagesFor($.reads.i18n.locale)(msg("Could not save usage access")),
              description: error,
            }),
          ),
    PointedArt: ($, { point }) => $.evolve({ pointed: point }),
    PointedThread: ($, { point }) => $.evolve({ threadPoint: point }),
    PointedLap: ($, { point }) => $.evolve({ lapPoint: point }),
    PointedRow: ($, { point }) => $.evolve({ rowPoint: point, handoffCounted: true }),
    PointedCity: ($, { point }) => $.evolve({ cityPoint: point }),
    MeasuredRoom: ($, { room }) => $.evolve({ machinesRoom: room }),
    ReadTitles: ($, { titles }) => $.evolve({ titles: (known) => ({ ...known, ...titles }) }),
    ClosedAccess: ($) => {
      const { openPrompts } = startState($.props, $.model, $.queries);
      return $.evolve({
        dismissedPrompts: (dismissed) => [...dismissed, ...openPrompts.map(usageAccessPromptKey)],
      });
    },
    ElapsedSlide: ($) => {
      const next = stepTo($, $.model.index + 1);
      return next === null ? $ : $.evolve(next);
    },
  },
  subscriptions: ({ model, props, queries }) => {
    const playing = model.playing;
    // Enter starts only once every machine has been read; Start anyway is a button.
    const readingAny =
      playing === null && countedState(props.environments, queries, model).isLoading;
    const counting = playing === null ? countedState(props.environments, queries, model) : null;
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
      // A first scan of every agent's history can take minutes; the story starts without it.
      counting !== null &&
        counting.counting &&
        !model.usageWaited.includes(counting.accessPrompts.length) &&
        Subscription.make("wrapped-usage-patience", [counting.accessPrompts.length], ([prompts]) =>
          Stream.fromEffect(
            Effect.as(
              Effect.sleep(USAGE_PATIENCE),
              WrappedMessage.ElapsedUsagePatience({ prompts }),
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
          if (press.defaultPrevented || press.composing || press.modal) return undefined;
          if (press.meta || press.ctrl || press.alt || press.shift) return undefined;
          // As apps/web, a held key starts and closes nothing; in the story arrows still step.
          if (playing === null) {
            if (press.repeat) return undefined;
            if (press.key === "Escape") return WrappedMessage.PressedClose();
            return press.key === "Enter" && !press.editable && !readingAny
              ? WrappedMessage.PressedStart()
              : undefined;
          }
          if (press.key === "Escape") {
            return press.repeat ? WrappedMessage.HeldKey() : WrappedMessage.PressedClose();
          }
          if (press.key === "ArrowRight") return WrappedMessage.PressedStep({ delta: 1 });
          if (press.key === "ArrowLeft") return WrappedMessage.PressedStep({ delta: -1 });
          if (press.key !== " " || press.editable) return undefined;
          return press.repeat ? WrappedMessage.HeldKey() : WrappedMessage.PressedToggle();
        },
        { capture: true, preventDefault: true },
      ),
    ];
  },
  view: (h, model) => {
    const locale = h.reads.i18n.locale;
    const m = messagesFor(locale);
    if (model.playing !== null) return storyView(h, model, model.playing, h.props, m, locale);
    const start = startState(h.props, model, h.queries);
    const { machines, addable, isTooFew, canStart, canRetry, isBusy, openPrompts } = start;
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
    const accessDialog =
      openPrompts.length === 0
        ? null
        : UsageAccessDialog(h, {
            m,
            prompts: openPrompts,
            contexts: Object.fromEntries(
              h.queries.configs.flatMap(({ args, result }) =>
                result._tag === "Success"
                  ? [[args.environmentId, { providers: result.value.providers }]]
                  : [],
              ),
            ),
            declined: model.declined,
            saving: h.isRunning(SaveUsageAccess),
            onToggle: (key, checked) => WrappedMessage.ToggledAccess({ key, checked }),
            onAnswer: (allow) => WrappedMessage.PressedAnswerAccess({ allow }),
            onClose: () => WrappedMessage.ClosedAccess(),
          });
    return h.div
      .attr("data-wrapped", "start")
      .class("fixed inset-0 z-50 overflow-hidden px-[clamp(24px,4.4vw,88px)] font-sans")
      .onMount(InstallStartStyles())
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
        accessDialog,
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
const installStyles = (css: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const style = document.createElement("style");
      style.textContent = css;
      document.head.append(style);
      return style;
    }),
    (style) => Effect.sync(() => style.remove()),
  ).pipe(Effect.as(Component.noop));

// One mount per page: the start page and the story render on the same root element, so a shared
// mount would keep the start page's stylesheet and never install the story's.
const InstallStartStyles = Mount.make("InstallWrappedStartStyles", { args: {} }, () =>
  installStyles(START_CSS),
);
const InstallStoryStyles = Mount.make("InstallWrappedStoryStyles", { args: {} }, () =>
  installStyles(WRAPPED_CSS),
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
  const options = { report, vp, m, locale };
  const threadTitle = (threadId: string) => model.titles[threadId];
  const onRow = (point: string | null) => WrappedMessage.PointedRow({ point });
  const body = (() => {
    switch (id) {
      case "finale":
        return cardView(h, model, report, vp, frame, m, locale);
      case "title":
        return titleCitySlide(h, {
          ...options,
          point: model.cityPoint,
          onPoint: (point) => WrappedMessage.PointedCity({ point }),
        });
      case "start":
        return startSlide(h, options);
      case "families":
        return familiesSlide(h, options);
      case "mainModel":
        return mainModelSlide(h, options);
      case "spend":
        return spendSlide(h, options);
      case "machines":
        return machinesSlide(h, {
          ...options,
          room: model.machinesRoom,
          onRoom: (room) => WrappedMessage.MeasuredRoom({ room }),
        });
      case "launches":
        return launchesSlide(h, { ...options, point: model.rowPoint, onPoint: onRow });
      case "handoffs":
        return handoffsSlide(h, {
          ...options,
          point: model.rowPoint,
          counted: model.handoffCounted,
          onPoint: onRow,
        });
      case "hours":
        return hoursSlide(h, options);
      case "promptsPerDay":
        return promptsPerDaySlide(h, options);
      case "ranking":
        return rankingSlide(h, options);
      case "agents":
        return agentsSlide(h, { ...options, point: model.rowPoint, onPoint: onRow });
      case "away":
        return awaySlide(h, {
          ...options,
          title: slideHeadline(m, id, report, locale),
          point: model.pointed,
          threadTitle,
          onPoint: (point) => WrappedMessage.PointedArt({ point }),
        });
      case "workday":
        return workdaySlide(h, {
          ...options,
          point: model.lapPoint,
          threadTitle,
          onPoint: (point) => WrappedMessage.PointedLap({ point }),
        });
      case "longestThread":
        return longestThreadSlide(h, {
          ...options,
          title: slideHeadline(m, id, report, locale),
          point: model.threadPoint,
          threadTitle,
          onPoint: (point) => WrappedMessage.PointedThread({ point }),
        });
    }
  })();
  const hideTransport = id === "finale" && !finaleLayout(vp).bar;
  const curtain = model.curtain;
  return h.div
    .attr("data-wrapped", "story")
    .attr("lang", locale)
    .class("hz-root hg-root")
    .onMount(InstallStoryStyles())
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
          h.div.key(`slide:${model.run}`).class("hz-beat").children(body),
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
    ReadThreadTitles.layer,
    GetSessionGrants.layer,
    LiveServerConfig.layer,
    GetWrappedUsage.layer,
    SaveUsageAccess.layer,
  ]),
);
