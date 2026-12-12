import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  type HostPressureDismissals,
  canHideHostPressureUntilClear,
  hideHostPressure,
  shownHostPressureKinds,
  type ShownHostPressure,
} from "@t3tools/client-runtime/host-pressure-dismissals";
import {
  EnvironmentId,
  HOST_PRESSURE_KINDS,
  ORCHESTRATION_V2_WS_METHODS,
  type HostPressure,
  type HostPressureAgent,
  type HostPressureKind,
  ScopedThreadRef,
  hostPressureRanking,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";
import { TriangleAlert, X } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as Environments from "../../services/Environments.ts";
import * as EnvironmentServices from "../../services/EnvironmentServices.ts";
import * as ServerConfig from "../../services/ServerConfig.ts";
import * as T3Rpc from "../../services/T3Rpc.ts";
import { Button, InlineButton, LucideIcon, Popover, Toast, Tooltip } from "../../ui/index.ts";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  HostPressureEntry,
  hostPressureAgentUsage,
  kindExplanation,
  kindTitle,
  machinesTitle,
  startsTitleGroup,
  StoredHostPressureDismissals,
} from "./hostPressure.ts";
import { SidebarClock } from "./sidebarClock.ts";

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
                  })),
                  Stream.changesWith(
                    (a, b) => a.pressure === b.pressure && a.canForceStop === b.canForceStop,
                  ),
                  Stream.map((next) => ({ environmentId, label, ...next })),
                  Stream.catchCause(() => Stream.empty),
                ),
              ),
              { concurrency: "unbounded" },
            ).pipe(
              Stream.mapAccum(
                () => new Map<EnvironmentId, HostPressureEntry>(),
                (byId, { environmentId, label, pressure, canForceStop }) => {
                  const next = new Map(byId);
                  if (pressure === undefined) next.delete(environmentId);
                  else next.set(environmentId, { environmentId, label, pressure, canForceStop });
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
              entry.canForceStop === b[i]!.canForceStop,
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
  }),
  model: Schema.Struct({
    open: Schema.Boolean,
    /** The thread whose agent is being force stopped, by `threadKey`. */
    stopping: Schema.NullOr(Schema.String),
  }),
  message: WarningMessage,
  events: SidebarHostPressureWarningEvents,
  reads: { i18n: I18n, now: SidebarClock, dismissals: StoredHostPressureDismissals },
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
      // A box-less element, so the footer's gap does not count it.
      if (strained.length === 0) return h.div.class("contents");
      const only = strained.length === 1 ? strained[0]! : null;
      // One notice however many machines are strained, so the sidebar never fills with warnings.
      const pillTitle =
        only === null ? machinesTitle(m, strained) : kindTitle(m, only.kinds[0]!, only.label);
      const canHideUntilClear = canHideHostPressureUntilClear(strained);
      const rows: AgentRows = { titles: h.props.threadTitles, stopping: model.stopping };
      return Popover.Root(h, {
        key: "host-pressure",
        props: { open: model.open, side: "top", align: "start" },
        onEmit: Popover.events(h, {
          onOpen: () => (model.open ? undefined : WarningMessage.RequestedOpen()),
          onClose: () => WarningMessage.RequestedClose(),
        }),
        view: (popover) => {
          // Built here, not in the tooltip's `render`: the tooltip redraws its trigger on hover
          // with the parts it last got, and a stale `popover.trigger` numbers a new trigger id
          // and reads the popover closed, so the first open anchored to nothing at the origin.
          const pill = Button(h, {
            variant: "warning-outline",
            size: "compact",
            align: "start",
            element: popover.trigger({ element: h.button }),
          })
            .attr("data-host-pressure", strained.map((entry) => entry.environmentId).join(" "))
            .class("w-full")
            .children(
              LucideIcon(h, TriangleAlert, { size: 14 }),
              h.span.class("mr-5 min-w-0 truncate").children(pillTitle),
            );
          return h.div
            .class("group/host-pressure relative mx-(--sidebar-row-content-inset) shrink-0")
            .children(
              Tooltip.Trigger(h, {
                key: "host-pressure-tip",
                label: pillTitle,
                side: "top",
                align: "start",
                render: (trigger) => trigger(pill),
              }),
              // Same default as mobile's swipe; the popover still offers every duration.
              h.span
                .class(
                  "absolute inset-y-0 right-1 flex items-center opacity-0 transition-opacity focus-within:opacity-100 group-hover/host-pressure:opacity-100 pointer-coarse:opacity-100",
                )
                .children(
                  Button(h, {
                    variant: "ghost-warning",
                    size: "icon-tiny",
                    onPress: WarningMessage.PressedHide({
                      choice: canHideUntilClear ? "untilClear" : "hour",
                    }),
                  })
                    .attr("aria-label", m(msg("Dismiss notice")))
                    .children(LucideIcon(h, X, { size: 12 })),
                ),
              Popover.Content(h, popover, {
                padding: "none",
                popupClass: "w-max max-w-[calc(100vw-2rem)] px-3 py-2",
                children: [
                  only === null
                    ? machinesDetails(h, m, popover, strained, rows)
                    : h.div.children(
                        kindExplanations(h, m, popover, only.kinds, only.pressure, only.label),
                        agentList(h, m, only, rows),
                      ),
                  h.div
                    .class(
                      "mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border/60 pt-2 text-xs",
                    )
                    .children(
                      h.span.class("text-muted-foreground").children(m(msg("Dismiss notice"))),
                      canHideUntilClear &&
                        InlineButton(h, {
                          onPress: WarningMessage.PressedHide({ choice: "untilClear" }),
                        }).children(m(msg("Until it clears"))),
                      InlineButton(h, {
                        onPress: WarningMessage.PressedHide({ choice: "hour" }),
                      }).children(m(msg("For 1 hour"))),
                      InlineButton(h, {
                        onPress: WarningMessage.PressedHide({ choice: "tomorrow" }),
                      }).children(m(msg("Until tomorrow"))),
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
        startsTitleGroup(kinds, index) &&
          Popover.Title(h, popover).children(kindTitle(m, kind, machineName)),
        h.p
          .class("mt-1 max-w-64 text-2xs text-muted-foreground")
          .children(kindExplanation(m, kind, pressure)),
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
          h.p.class("truncate text-xs font-medium").children(entry.label),
          kinds.length > 1 &&
            h.p
              .class("mt-0.5 text-2xs text-muted-foreground")
              .children(
                [...new Set(entry.kinds.map((kind) => kindTitle(m, kind, null)))].join(" · "),
              ),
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
    .class("flex min-w-0 items-center gap-2 text-xs")
    .children(
      h.span
        .class("min-w-0 flex-1 truncate")
        .children(
          thread === null
            ? name
            : InlineButton(h, { onPress: WarningMessage.PressedAgent({ thread }) }).children(name),
        ),
      h.span
        .class("shrink-0 text-muted-foreground tabular-nums")
        .children(hostPressureAgentUsage(m, agent, rankedBy)),
      thread !== null &&
        entry.canForceStop &&
        InlineButton(h, {
          tone: "muted",
          disabled: stopping,
          onPress: WarningMessage.PressedForceStop({ thread }),
        }).children(stopping ? m(msg("Force stopping...")) : m(msg("Force stop"))),
    );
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
