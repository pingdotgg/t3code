import { textDirection } from "@t3tools/shared/textDirection";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { hostReportsMoveBlockers } from "@t3tools/client-runtime/state/peerLinks";
import {
  type HostPressureDismissals,
  canHideHostPressureUntilClear,
  hideHostPressure,
  hostPressureExplanation,
  hostPressureSummary,
  hostPressureTitle,
  shownHostPressureKinds,
  type ShownHostPressure,
} from "@t3tools/client-runtime/host-pressure-dismissals";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  HOST_PRESSURE_KINDS,
  type HostPressure,
  type HostPressureAgent,
  type HostPressureKind,
  hostPressureRanking,
} from "@t3tools/contracts/resourceTelemetry";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";
import {
  CalendarClock,
  CircleCheck,
  Clock as ClockIcon,
  type IconNode,
  TriangleAlert,
} from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as Environments from "../../services/Environments.ts";
import * as EnvironmentServices from "../../services/EnvironmentServices.ts";
import * as ServerConfig from "../../services/ServerConfig.ts";
import * as T3Rpc from "../../services/T3Rpc.ts";
import {
  Button,
  InlineButton,
  LucideIcon,
  PlainButton,
  Popover,
  Toast,
  Tooltip,
} from "../../ui/index.ts";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  HostPressureEntry,
  hostPressureAgentUsage,
  StoredHostPressureDismissals,
} from "./hostPressure.ts";
import { formatBytes } from "../settings/DataFormat.ts";
import { AppClock } from "../../lib/appClock.ts";

// apps/web's SidebarHostPressureWarning: one footer notice for every machine where work stalls,
// with each problem explained, the heaviest agents, and hides this device remembers.

/**
 * Each connected environment's host pressure, from its server config. A disconnected machine's
 * last sample is stale, not a current warning, so it leaves the list.
 */
export const environmentHostPressures = Stream.unwrap(
  Effect.gen(function* () {
    const environments = yield* Environments.Environments;
    return environments.entries.pipe(
      Stream.map((entries) =>
        entries
          .filter((entry) => entry.phase === "connected")
          .map((entry) => ({ environmentId: entry.environmentId, label: entry.label })),
      ),
      Stream.changesWith(
        (a, b) =>
          a.length === b.length &&
          a.every(
            (entry, i) =>
              entry.environmentId === b[i]!.environmentId && entry.label === b[i]!.label,
          ),
      ),
      Stream.switchMap((connected) =>
        connected.length === 0
          ? Stream.succeed<ReadonlyArray<HostPressureEntry>>([])
          : Stream.mergeAll(
              connected.map(({ environmentId, label }) =>
                Stream.unwrap(
                  Effect.map(ServerConfig.ServerConfig, (service) => service.config),
                ).pipe(
                  EnvironmentServices.streamInEnvironment(environmentId),
                  // client-runtime keeps an unchanged pressure's reference.
                  Stream.map((config) => ({
                    pressure: config.hostPressure,
                    canForceStop: config.environment.capabilities.threadForceStop === true,
                    reportsMoveBlockers: hostReportsMoveBlockers(config),
                  })),
                  Stream.changesWith(
                    (a, b) =>
                      a.pressure === b.pressure &&
                      a.canForceStop === b.canForceStop &&
                      a.reportsMoveBlockers === b.reportsMoveBlockers,
                  ),
                  Stream.map((next) => ({ environmentId, label, ...next })),
                  Stream.catchCause(() => Stream.empty),
                ),
              ),
              { concurrency: "unbounded" },
            ).pipe(
              Stream.mapAccum(
                () => new Map<EnvironmentId, HostPressureEntry>(),
                (byId, { environmentId, label, pressure, canForceStop, reportsMoveBlockers }) => {
                  const next = new Map(byId);
                  if (pressure === undefined) next.delete(environmentId);
                  else
                    next.set(environmentId, {
                      environmentId,
                      label,
                      pressure,
                      canForceStop,
                      reportsMoveBlockers,
                    });
                  return [next, [connected.flatMap(({ environmentId: id }) => next.get(id) ?? [])]];
                },
              ),
            ),
      ),
      Stream.changesWith(
        (a, b) =>
          a.length === b.length &&
          a.every(
            (entry, i) =>
              entry.environmentId === b[i]!.environmentId &&
              entry.label === b[i]!.label &&
              entry.pressure === b[i]!.pressure &&
              entry.canForceStop === b[i]!.canForceStop &&
              entry.reportsMoveBlockers === b[i]!.reportsMoveBlockers,
          ),
      ),
    );
  }),
).pipe(Stream.catchCause(() => Stream.empty));

const HostPressureHide = Schema.Literals(["untilClear", "hour", "tomorrow"]);

const WarningMessage = UiSchema.TaggedEnum({
  RequestedOpen: {},
  RequestedClose: {},
  PressedHide: { choice: HostPressureHide },
  /** The click time, not the minute tick, so an hour is a full hour. */
  ReadHideTime: { choice: HostPressureHide, nowMs: Schema.Number },
  PressedAgent: { thread: ScopedThreadRef },
  PressedMove: { thread: ScopedThreadRef },
  PressedForceStop: { thread: ScopedThreadRef },
  CompletedForceStop: {
    /** A toast to show: what Force stop did, or why it failed; null when there is nothing to say. */
    toast: Schema.NullOr(
      Schema.Struct({
        variant: Schema.Literals(["error", "info"]),
        title: Schema.String,
        description: Schema.optional(Schema.String),
      }),
    ),
  },
});
type WarningMessage = typeof WarningMessage.Type;
type H = Html.H<WarningMessage>;

export const SidebarHostPressureWarningEvents = UiSchema.TaggedEnum({
  SelectedThread: { thread: ScopedThreadRef },
  RequestedMove: { thread: ScopedThreadRef },
});

class ReadHideTime extends Command.Service<ReadHideTime>()("sidebar/ReadHostPressureHideTime", {
  args: { choice: HostPressureHide },
  success: WarningMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ choice }) =>
      Effect.map(Clock.currentTimeMillis, (nowMs) =>
        WarningMessage.ReadHideTime({ choice, nowMs }),
      ),
    ),
  );
}

/** Force stop for an agent hogging the machine, as apps/web's useForceStopThread words it. */
class ForceStopAgent extends Command.Service<ForceStopAgent>()("sidebar/ForceStopAgent", {
  args: { thread: ScopedThreadRef, locale: Schema.String },
  success: WarningMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.context<T3Rpc.T3Rpc | EnvironmentServices.EnvironmentServices>(),
      (context) =>
        ({ thread, locale }) => {
          const m = messagesFor(locale);
          return Effect.gen(function* () {
            const rpc = yield* T3Rpc.T3Rpc;
            const client = yield* rpc.client;
            return yield* client[ORCHESTRATION_V2_WS_METHODS.forceStopThread]({
              threadId: thread.threadId,
            });
          }).pipe(
            EnvironmentServices.inEnvironment(thread.environmentId),
            Effect.provideContext(context),
            Effect.match({
              onFailure: (error) =>
                WarningMessage.CompletedForceStop({
                  toast: {
                    variant: "error",
                    title: m(msg("Could not force stop the agent")),
                    description: thrownErrorMessage(error, m) ?? undefined,
                  },
                }),
              onSuccess: (result) => {
                const others = result.sharedWithThreadIds.length;
                return WarningMessage.CompletedForceStop({
                  toast:
                    result.outcome === "releasing"
                      ? {
                          variant: "info",
                          title: m(msg("Turn stopped; the agent is still shutting down")),
                        }
                      : result.outcome === "shared"
                        ? {
                            variant: "info",
                            title: m(msg("Turn stopped; the agent process kept running")),
                            description: m(
                              msg`${plural(
                                { others },
                                {
                                  "=0": "It is shared with other working threads. Stop those to free it.",
                                  one: part`It is shared with ${{ others }} working thread. Stop that thread to free it.`,
                                  other: part`It is shared with ${{ others }} working threads. Stop those to free it.`,
                                },
                              )}`,
                            ),
                          }
                        : null,
                });
              },
            }),
          );
        },
    ),
  );
}

interface Strained extends HostPressureEntry, ShownHostPressure {}

/** Only severe pressure earns a warning: a machine that is merely busy is working as intended. */
export function strainedEnvironments(
  entries: ReadonlyArray<HostPressureEntry>,
  dismissals: HostPressureDismissals,
  now: number,
): ReadonlyArray<Strained> {
  return entries.flatMap((entry) => {
    const kinds = shownHostPressureKinds(dismissals, entry, now);
    return kinds.length > 0 ? [{ ...entry, kinds }] : [];
  });
}

// A timed hide ends on the clock tick it is due.
const nowOf = (iso: string) => Date.parse(iso);

export const SidebarHostPressureWarning = Html.component({
  name: "SidebarHostPressureWarning",
  props: Schema.Struct({
    entries: Schema.Array(HostPressureEntry),
    /** Titles of the heaviest agents' threads, by `threadKey`. */
    threadTitles: Schema.Record(Schema.String, Schema.String),
    /** The heaviest agents' threads this session may move to another machine now, by `threadKey`. */
    movableThreads: Schema.optional(Schema.Array(Schema.String)),
  }),
  model: Schema.Struct({
    open: Schema.Boolean,
    /** The thread whose agent is being force stopped, by `threadKey`. */
    stopping: Schema.NullOr(Schema.String),
  }),
  message: WarningMessage,
  events: SidebarHostPressureWarningEvents,
  reads: { i18n: I18n, now: AppClock, dismissals: StoredHostPressureDismissals },
})
  .make({
    init: () => ({ open: false, stopping: null }),
    update: {
      RequestedOpen: ($) => $.evolve({ open: true }),
      RequestedClose: ($) => $.evolve({ open: false }),
      PressedHide: ($, { choice }) => $.run(ReadHideTime.make({ choice })),
      ReadHideTime: ($, { choice, nowMs }) => {
        const strained = strainedEnvironments(
          $.props.entries,
          $.reads.dismissals,
          nowOf($.reads.now),
        );
        return $.evolve({ open: false }).run(
          StoredHostPressureDismissals.set(
            hideHostPressure($.reads.dismissals, strained, choice, nowMs),
          ),
        );
      },
      PressedAgent: ($, { thread }) =>
        $.evolve({ open: false }).emit(SidebarHostPressureWarningEvents.SelectedThread({ thread })),
      PressedMove: ($, { thread }) =>
        $.evolve({ open: false }).emit(SidebarHostPressureWarningEvents.RequestedMove({ thread })),
      PressedForceStop: ($, { thread }) =>
        $.model.stopping !== null
          ? $.model
          : $.evolve({ stopping: threadKey(thread) }).run(
              ForceStopAgent.make({ thread, locale: $.reads.i18n.locale }),
            ),
      CompletedForceStop: ($, { toast }) => {
        const next = $.evolve({ stopping: null });
        return toast === null
          ? next
          : next.send(Toast.Owner, Toast.add({ id: "host-pressure-force-stop", ...toast }));
      },
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const strained = strainedEnvironments(
        h.props.entries,
        h.reads.dismissals,
        nowOf(h.reads.now),
      );
      // A box-less element, so the footer's row does not count it.
      if (strained.length === 0) return h.div.class("contents");
      const only = strained.length === 1 ? strained[0]! : null;
      // One icon in the footer's utility row, so warnings never shift the thread list above.
      const fullTitle = m(
        only === null
          ? hostPressureSummary(strained)
          : hostPressureTitle(only.kinds[0]!, only.label),
      );
      const canHideUntilClear = canHideHostPressureUntilClear(strained);
      const rows: AgentRows = {
        titles: h.props.threadTitles,
        movable: h.props.movableThreads ?? [],
        stopping: model.stopping,
      };
      const hideChoice = (
        choice: "untilClear" | "hour" | "tomorrow",
        icon: IconNode,
        label: string,
      ) =>
        Button(h, {
          variant: "ghost",
          size: "compact",
          onPress: WarningMessage.PressedHide({ choice }),
        }).children(LucideIcon(h, icon, { size: 14 }), h.span.class("me-auto").children(label));
      return Popover.Root(h, {
        key: "host-pressure",
        props: { open: model.open, side: "top", align: "end" },
        onEmit: Popover.events(h, {
          onOpen: () => (model.open ? undefined : WarningMessage.RequestedOpen()),
          onClose: () => WarningMessage.RequestedClose(),
        }),
        view: (popover) => {
          // Built here, not in the tooltip's `render`: the tooltip redraws its trigger on hover
          // with the parts it last got, and a stale `popover.trigger` numbers a new trigger id
          // and reads the popover closed, so the first open anchored to nothing at the origin.
          const icon = PlainButton(h, { element: popover.trigger({ element: h.button }) })
            .attr("aria-label", fullTitle)
            .attr("data-host-pressure", strained.map((entry) => entry.environmentId).join(" "))
            .class(
              "relative inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-[var(--control-radius)] text-warning-foreground ring-ring transition-colors hover:bg-sidebar-row-hover focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset",
            )
            .children(LucideIcon(h, TriangleAlert, { size: 16 }));
          // The update button after it keeps the far end; this sits beside it.
          return h.div.class("ms-auto shrink-0 [&+*]:ml-0").children(
            Tooltip.Trigger(h, {
              key: "host-pressure-tip",
              label: fullTitle,
              side: "top",
              render: (trigger) => trigger(icon),
            }),
            Popover.Content(h, popover, {
              padding: "none",
              popupClass: "w-max max-w-[min(28rem,calc(100vw-2rem))] px-3 py-2",
              children: [
                only === null
                  ? machinesDetails(h, m, popover, strained, rows)
                  : h.div.children(
                      kindExplanations(h, m, popover, only.kinds, only.pressure, only.label),
                      agentList(h, m, only, rows),
                    ),
                h.div
                  .attr("role", "group")
                  .attr("aria-labelledby", "host-pressure-dismiss")
                  .class("mt-3 border-t border-border/60 pt-2")
                  .children(
                    h.p
                      .attr("id", "host-pressure-dismiss")
                      .class("text-xs text-muted-foreground")
                      .children(m(msg("Dismiss notice"))),
                    h.div
                      .class("-mx-2 mt-1 flex flex-col")
                      .children(
                        canHideUntilClear &&
                          hideChoice("untilClear", CircleCheck, m(msg("Until it clears"))),
                        hideChoice("hour", ClockIcon, m(msg("For 1 hour"))),
                        hideChoice("tomorrow", CalendarClock, m(msg("Until tomorrow"))),
                      ),
                  ),
              ],
            }),
          );
        },
      });
    },
  })
  .pipe(Component.provide([ReadHideTime.layer, ForceStopAgent.layer]));

type PopoverParts = Popover.PopoverParts;

interface AgentRows {
  readonly titles: Readonly<Record<string, string>>;
  readonly movable: ReadonlyArray<string>;
  readonly stopping: string | null;
}

function kindExplanations(
  h: H,
  m: M,
  popover: Pick<PopoverParts, "title">,
  kinds: ReadonlyArray<HostPressureKind>,
  pressure: HostPressure | null,
  machineName: string | null,
) {
  return kinds.map((kind, index) =>
    h.div
      .key(kind)
      .class(index === 0 ? "" : "mt-3")
      .children(
        Popover.Title(h, popover).children(m(hostPressureTitle(kind, machineName))),
        h.p
          .class("mt-1 max-w-64 text-2xs text-muted-foreground")
          .children(m(hostPressureExplanation(kind, pressure, formatBytes))),
      ),
  );
}

/** Each problem is explained once; each machine then lists its own problems and agents. */
function machinesDetails(
  h: H,
  m: M,
  popover: Pick<PopoverParts, "title">,
  strained: ReadonlyArray<Strained>,
  rows: AgentRows,
) {
  const kinds = HOST_PRESSURE_KINDS.filter((kind) =>
    strained.some((entry) => entry.kinds.includes(kind)),
  );
  return h.div.children(
    kindExplanations(h, m, popover, kinds, null, null),
    strained.map((entry) =>
      h.section
        .key(entry.environmentId)
        .class("mt-3 border-t border-border/60 pt-2")
        .children(
          h.p.attr("dir", "auto").class("truncate text-xs font-medium").children(entry.label),
          kinds.length > 1 &&
            h.p
              .class("mt-0.5 text-2xs text-muted-foreground")
              .children(entry.kinds.map((kind) => m(hostPressureTitle(kind, null))).join(" · ")),
          entry.kinds.includes("memory") &&
            entry.pressure.macOSMemory &&
            h.p
              .class("mt-1 text-2xs text-muted-foreground")
              .children(m(hostPressureExplanation("memory", entry.pressure, formatBytes))),
          agentList(h, m, entry, rows),
        ),
    ),
  );
}

function agentList(h: H, m: M, entry: HostPressureEntry, rows: AgentRows) {
  if (entry.pressure.heaviestAgents.length === 0) return null;
  const rankedBy = hostPressureRanking(entry.pressure);
  return h.ul
    .class("mt-2 flex flex-col gap-1")
    .children(
      entry.pressure.heaviestAgents.map((agent, index) =>
        agentRow(h, m, entry, agent, rankedBy, rows, index),
      ),
    );
}

function agentRow(
  h: H,
  m: M,
  entry: HostPressureEntry,
  agent: HostPressureAgent,
  rankedBy: "memory" | "cpu",
  rows: AgentRows,
  index: number,
) {
  const thread =
    agent.threadId === null
      ? null
      : { environmentId: entry.environmentId, threadId: agent.threadId };
  const key = thread === null ? null : threadKey(thread);
  const stopping = key !== null && rows.stopping === key;
  const name =
    (key === null ? undefined : rows.titles[key]) ??
    (thread === null ? m(msg`${{ agent: agent.agent }} (shared)`) : agent.agent);
  return h.li
    .key(agent.threadId ?? `${agent.agent}:${index}`)
    .class("flex min-w-0 flex-wrap items-center justify-end gap-x-2 gap-y-0.5 text-xs")
    .children(
      h.span
        .attr("dir", thread === null ? "auto" : undefined)
        .class("min-w-18 flex-1 truncate")
        .children(
          thread === null
            ? name
            : InlineButton(h, { onPress: WarningMessage.PressedAgent({ thread }) }).children(
                // A thread's title often opens with an English term, so most of its words decide.
                h.span.attr("dir", textDirection(name)).class("truncate").children(name),
              ),
        ),
      h.span
        .class("shrink-0 text-muted-foreground tabular-nums")
        .children(hostPressureAgentUsage(m, agent, rankedBy)),
      thread !== null &&
        entry.reportsMoveBlockers &&
        rows.movable.includes(key!) &&
        InlineButton(h, {
          tone: "muted",
          onPress: WarningMessage.PressedMove({ thread }),
        }).children(m(msg("Move"))),
      thread !== null &&
        entry.canForceStop &&
        InlineButton(h, {
          tone: "muted",
          disabled: stopping,
          onPress: WarningMessage.PressedForceStop({ thread }),
        }).children(stopping ? m(msg("Force stopping...")) : m(msg("Force stop"))),
    );
}

/**
 * The heaviest agents' threads that can move now, by `threadKey`: apps/web's canMoveThreadsAtom
 * (`movingEnvironments`) and client-runtime threadCanMoveNow.
 */
export function hostPressureMovableThreads(
  entries: ReadonlyArray<HostPressureEntry>,
  threads: ReadonlyArray<{
    readonly ref: ScopedThreadRef;
    readonly canMoveNow?: boolean | undefined;
  }>,
  movingEnvironments: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const wanted = new Set(
    entries.flatMap((entry) =>
      !entry.reportsMoveBlockers || !movingEnvironments.includes(entry.environmentId)
        ? []
        : entry.pressure.heaviestAgents.flatMap((agent) =>
            agent.threadId === null
              ? []
              : [threadKey({ environmentId: entry.environmentId, threadId: agent.threadId })],
          ),
    ),
  );
  if (wanted.size === 0) return [];
  return threads.flatMap((thread) => {
    const key = threadKey(thread.ref);
    return thread.canMoveNow === true && wanted.has(key) ? [key] : [];
  });
}

/** The heaviest agents' thread titles the sidebar knows, for the notice's agent rows. */
export function hostPressureThreadTitles(
  entries: ReadonlyArray<HostPressureEntry>,
  threads: ReadonlyArray<{ readonly ref: ScopedThreadRef; readonly title: string }>,
): Record<string, string> {
  const wanted = new Set(
    entries.flatMap((entry) =>
      entry.pressure.heaviestAgents.flatMap((agent) =>
        agent.threadId === null
          ? []
          : [threadKey({ environmentId: entry.environmentId, threadId: agent.threadId })],
      ),
    ),
  );
  if (wanted.size === 0) return {};
  return Object.fromEntries(
    threads.flatMap((thread) => {
      const key = threadKey(thread.ref);
      return wanted.has(key) ? [[key, thread.title]] : [];
    }),
  );
}
