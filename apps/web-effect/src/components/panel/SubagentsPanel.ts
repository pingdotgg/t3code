import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import {
  resolveSubagentMetadata,
  summarizeSubagentStatuses,
} from "@t3tools/client-runtime/state/subagent-display";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { textDirection } from "@t3tools/shared/textDirection";
import { deriveSubagentElapsedMs } from "@t3tools/shared/orchestrationTiming";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as View from "effect/ui/View";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { msg, part, plural } from "gt-i18n";
import type { M } from "gt-i18n";
import { ArrowUpRight, Bot, ChevronDown, GitBranch, GitFork, Square } from "lucide";

import {
  type PanelRow,
  PanelStop,
  type PanelWorkflowMember,
  SubagentsPanelData,
} from "../../domain/thread/subagentsOverview.ts";
import type { AgentTiming } from "../../domain/thread/detailsData.ts";
import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";

import { LiveServerConfig } from "../../queries/LiveServerConfig.ts";
import * as ThreadApi from "../../services/ThreadApi.ts";
import { Button, LucideIcon, Spinner, Toast, Tooltip, VirtualList } from "../../ui/index.ts";
import { MiddleTruncate } from "../../ui/MiddleTruncate.ts";
import { LinkedThreadTarget } from "./panelRequest.ts";
import { AgentElapsed } from "../thread/AgentElapsed.ts";
import {
  driverBrand,
  providersOf,
  SubagentHoverCard,
  SubagentHoverCardProps,
  subagentAvatar,
  subagentBrand,
  subagentRelationshipStatus as statusLabel,
} from "../thread/SubagentHoverCard.ts";
import {
  LiveLinkedThreadOpen,
  linkedThreadOpenOf,
  SideThreadIntent,
  sideThreadTrigger,
} from "../thread/sideThreadOpen.ts";

const attentionLabel = (attention: PanelRow["attention"], m: M) =>
  attention === "approval"
    ? m(msg("Needs approval"))
    : attention === "user_input"
      ? m(msg("Needs input"))
      : null;

export const SubagentsPanelProps = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  locale: Schema.String,
  /** Threads open as tabs in this panel, which their rows mark. */
  openThreadIds: Schema.Array(ThreadId),
});

const SubagentsPanelModel = Schema.Struct({
  data: Schema.NullOr(SubagentsPanelData),
  /** When the rows last arrived, which their "updated" times count from. */
  now: Schema.Number,
  /** Each Retry reads the family again. */
  attempt: Schema.Number,
  stopping: Schema.NullOr(Schema.String),
  /** Workflow rows the user expanded or collapsed, by row key; others follow their activity. */
  workflowOpen: Schema.Record(Schema.String, Schema.Boolean),
  /** Phases the user opened or closed, by `<row key>:<phase index>`; others open while running. */
  phaseOpen: Schema.Record(Schema.String, Schema.Boolean),
});
type SubagentsPanelModel = typeof SubagentsPanelModel.Type;

const SubagentsPanelMessage = UiSchema.TaggedEnum({
  ReceivedData: { data: SubagentsPanelData, now: Schema.Number },
  PressedRetry: {},
  PressedOpen: { threadId: ThreadId, intent: SideThreadIntent },
  PressedOpenRemote: { key: Schema.String },
  PressedStop: { key: Schema.String },
  SettledStop: { failed: Schema.NullOr(Schema.Literals(["workflow", "subagent"])) },
  ToggledWorkflow: { key: Schema.String, open: Schema.Boolean },
  ToggledPhase: { key: Schema.String, open: Schema.Boolean },
});
type SubagentsPanelMessage = typeof SubagentsPanelMessage.Type;

export const SubagentsPanelEvents = UiSchema.TaggedEnum({
  /** A subagent of this environment, where `intent` and the Main view setting say. */
  RequestedOpenThread: { threadId: ThreadId, intent: SideThreadIntent },
  /** A remote task on an environment this client is connected to, opened there. */
  RequestedOpenRemoteThread: { environmentId: EnvironmentId, threadId: ThreadId },
  /** A remote task read through this environment's link. */
  RequestedOpenLinkedThread: { target: LinkedThreadTarget },
});
export type SubagentsPanelEvents = typeof SubagentsPanelEvents.Type;

export class StopSubagent extends Command.Service<StopSubagent>()("t3/panel/StopSubagentRow", {
  args: { stop: PanelStop },
  success: SubagentsPanelMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return ({ stop }) =>
        api
          .runLineageAction(
            stop.kind === "workflow" && stop.subagentId !== null
              ? { _tag: "stopWorkflow", threadId: stop.threadId, subagentId: stop.subagentId }
              : { _tag: "stopSubagent", threadId: stop.threadId, subagentId: stop.subagentId },
          )
          .pipe(
            Effect.match({
              onSuccess: () => SubagentsPanelMessage.SettledStop({ failed: null }),
              onFailure: () =>
                SubagentsPanelMessage.SettledStop({
                  failed: stop.kind === "workflow" ? "workflow" : "subagent",
                }),
            }),
          );
    }),
  );
}

const hoverCard = (
  h: Html.H<SubagentsPanelMessage>,
  key: string,
  props: typeof SubagentHoverCardProps.Type,
) => SubagentHoverCard(h, { key, props });
const elapsed = (
  h: Html.H<SubagentsPanelMessage>,
  key: string,
  props: AgentTiming & { readonly environmentId: EnvironmentId; readonly compact?: boolean },
) => AgentElapsed(h, { key, props });
type Needs = View.Requirements<ReturnType<typeof hoverCard> | ReturnType<typeof elapsed>>;
type Child = View.Children<SubagentsPanelMessage, Needs>[number];
type Intent = typeof SideThreadIntent.Type;

const ROW =
  "group/subagent-row relative flex w-full items-center gap-2.5 rounded-md py-1.5 pr-1.5 text-left hover:bg-accent/60";
const HOVER_HIDE =
  "group-hover/subagent-row:opacity-0 group-has-[[data-subagent-action]:focus-visible]/subagent-row:opacity-0 pointer-coarse:opacity-0";
const TRIGGER =
  "flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70";

const indent = (depth: number) => `padding-left:${0.5 + Math.min(depth, 3) * 1.25}rem`;

/** Every row's key, the workflow members' descendants too, to find a pressed one. */
const allRows = (data: SubagentsPanelData) => [
  ...data.rows,
  ...Object.values(data.memberDescendants).flat(),
];

const remoteEnvironments = (data: SubagentsPanelData | null) => [
  ...new Set(
    (data?.rows ?? []).flatMap((row) => (row.remote === null ? [] : [row.remote.environmentId])),
  ),
];

/**
 * apps/web ThreadSubagentsPanel. A remote task opens on its machine when this client is connected
 * there, else through the link. Mounted only while its tab is in front, so the family read (which
 * a shell that leaves idle subagents out needs) waits for it.
 */
export const SubagentsPanelNoDeps = Html.component({
  name: "SubagentsPanel",
  props: SubagentsPanelProps,
  model: SubagentsPanelModel,
  message: SubagentsPanelMessage,
  events: SubagentsPanelEvents,
  reads: { i18n: I18n },
  queries: {
    config: {
      query: LiveServerConfig,
      args: ({ props }) => ({ environmentId: props.environmentId }),
      restore: false,
    },
    remoteOpens: {
      queryMany: LiveLinkedThreadOpen,
      args: ({ props, model }) =>
        remoteEnvironments(model.data).map((environmentId) => ({
          viaEnvironmentId: props.environmentId,
          environmentId,
        })),
      restore: false,
    },
  },
  restore: false,
}).make({
  init: (): SubagentsPanelModel => ({
    data: null,
    now: 0,
    attempt: 0,
    stopping: null,
    workflowOpen: {},
    phaseOpen: {},
  }),
  update: {
    ReceivedData: ($, { data, now }) => $.evolve({ data, now }),
    PressedRetry: ($) => $.evolve({ attempt: $.model.attempt + 1 }),
    PressedOpen: ($, { threadId, intent }) =>
      $.emit(SubagentsPanelEvents.RequestedOpenThread({ threadId, intent })),
    // apps/web useLinkedThreadOpener: in place where this client is connected to the task's
    // machine, else read-only over this environment's link.
    PressedOpenRemote: ($, { key }) => {
      const row = $.model.data?.rows.find((entry) => entry.key === key);
      const remote = row?.remote ?? null;
      if (row === undefined || remote === null) return $;
      const open = linkedThreadOpenOf(
        $.queries.remoteOpens,
        $.props.environmentId,
        remote.environmentId,
      );
      return open.mode === "direct"
        ? $.emit(
            SubagentsPanelEvents.RequestedOpenRemoteThread({
              environmentId: remote.environmentId,
              threadId: remote.threadId,
            }),
          )
        : $.emit(
            SubagentsPanelEvents.RequestedOpenLinkedThread({
              target: {
                viaEnvironmentId: $.props.environmentId,
                environmentId: remote.environmentId,
                threadId: remote.threadId,
                label: open.label ?? remote.label,
                title: row.title,
              },
            }),
          );
    },
    PressedStop: ($, { key }) => {
      if ($.model.stopping !== null || $.model.data === null) return $;
      const stop = allRows($.model.data).find((row) => row.key === key)?.stop ?? null;
      if (stop === null) return $;
      return $.evolve({ stopping: key }).run(StopSubagent.make({ stop }));
    },
    SettledStop: ($, { failed }) => {
      const next = $.evolve({ stopping: null });
      if (failed === null) return next;
      const m = messagesFor($.reads.i18n.locale);
      return next.send(
        Toast.Owner,
        Toast.add({
          id: `subagent-stop:${$.props.threadId}`,
          variant: "error",
          title:
            failed === "workflow"
              ? m(msg("Could not stop workflow"))
              : m(msg("Could not stop subagent")),
        }),
      );
    },
    ToggledWorkflow: ($, { key, open }) =>
      $.evolve({ workflowOpen: { ...$.model.workflowOpen, [key]: open } }),
    ToggledPhase: ($, { key, open }) =>
      $.evolve({ phaseOpen: { ...$.model.phaseOpen, [key]: open } }),
  },
  subscriptions: ({ props, model, queries }) => {
    // Without the config, whether the shell leaves idle subagents out is not known yet.
    const config = Option.getOrUndefined(AsyncResult.value(queries.config));
    if (config === undefined) return [];
    const family = config.shellThreadFamilies === true;
    return [
      Subscription.make(
        `subagents-${props.threadId}-${family}-${model.attempt}-${props.locale}`,
        Stream.unwrap(
          Effect.map(ThreadApi.ThreadApi, (api) =>
            api
              .subagentsPanel({ threadId: props.threadId, family, m: messagesFor(props.locale) })
              .pipe(
                Stream.mapEffect((data) =>
                  Effect.map(Clock.currentTimeMillis, (now) =>
                    SubagentsPanelMessage.ReceivedData({ data, now }),
                  ),
                ),
                Stream.catch(() => Stream.empty),
              ),
          ),
        ),
      ),
    ];
  },
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const data = model.data;
    const providers = providersOf(Option.getOrUndefined(AsyncResult.value(h.queries.config)));
    const openThreads = new Set<string>(h.props.openThreadIds);
    const retry = Button(h, {
      size: "xs",
      variant: "outline",
      onPress: SubagentsPanelMessage.PressedRetry(),
    }).children(m(msg("Retry")));

    if (data === null || data.rows.length === 0) {
      const loading = data === null || data.loading;
      const failed = data?.read === "failed";
      return h.div
        .attr("data-testid", "thread-subagents-panel")
        .class("flex h-full flex-col items-center justify-center gap-2 p-6 text-center")
        .children(
          ...(loading
            ? [
                Spinner(h, { size: 16, resolve: m }),
                h.p.class("text-xs text-muted-foreground").children(m(msg("Loading…"))),
              ]
            : [
                LucideIcon(h, Bot, { size: 24 }).attr("class", "size-6 text-muted-foreground/60"),
                h.p
                  .class("text-sm font-medium")
                  .children(
                    failed ? m(msg("Could not load subagents")) : m(msg("No subagents yet")),
                  ),
                failed && retry,
              ]),
        );
    }

    const brandOf = (row: Pick<PanelRow, "providerInstanceId" | "driver">) =>
      row.providerInstanceId === null
        ? driverBrand(row.driver)
        : subagentBrand(providers, {
            providerInstanceId: row.providerInstanceId,
            driver: row.driver ?? "",
            remote: null,
          });
    const avatar = (row: Pick<PanelRow, "providerInstanceId" | "driver" | "status">, key: string) =>
      row.providerInstanceId === null && row.driver === null
        ? h.span
            .attr("aria-hidden", "true")
            .class(
              "flex size-6 shrink-0 items-center justify-center rounded-full border border-border/70 bg-muted text-muted-foreground",
            )
            .children(LucideIcon(h, Bot, { size: 14 }))
        : subagentAvatar(h, { id: key, status: row.status }, brandOf(row), true);
    const openDot = (threadId: ThreadId | null) =>
      threadId !== null &&
      openThreads.has(threadId) &&
      h.span.attr("aria-hidden", "true").class("size-1.5 shrink-0 rounded-full bg-primary/70");

    const trailing = (row: PanelRow) => {
      const failed = row.status === "failed";
      const attention = attentionLabel(row.attention, m);
      const hasElapsed = deriveSubagentElapsedMs(row.timing, 0) !== null;
      const showLabel = row.active || failed || attention !== null || !hasElapsed;
      return h.span
        .class(
          "flex items-center gap-1",
          attention !== null || row.active
            ? "text-info"
            : failed
              ? "text-destructive"
              : "text-muted-foreground",
        )
        .children(
          showLabel &&
            h.span
              .class(attention !== null ? "font-medium" : "")
              .children(attention ?? statusLabel(row.status, m)),
          hasElapsed &&
            (row.active || failed || attention !== null) &&
            h.span.attr("aria-hidden", "true").children("·"),
          hasElapsed &&
            h.span.class("text-muted-foreground").children(
              AgentElapsed(h, {
                key: `elapsed:${row.key}`,
                props: { ...row.timing, environmentId: h.props.environmentId, compact: true },
              }),
            ),
        );
    };

    const tooltipped = (
      key: string,
      trigger: View.PartTarget<"button">,
      content: ReadonlyArray<Child>,
      glass: boolean,
    ) =>
      Tooltip.Self(h, {
        key: `tip:${key}`,
        props: { side: "left", align: "center" },
        view: (tooltip) =>
          h.span.class("contents").children(
            tooltip.trigger(trigger),
            Tooltip.Content(h, tooltip, {
              ...(glass ? { variant: "glass" as const } : {}),
              keep: tooltip.kept,
              children: content,
            }),
          ),
      });

    const actionButton = (options: {
      readonly key: string;
      readonly label: string;
      readonly tooltip: string;
      readonly disabled?: boolean;
      readonly onPress: SubagentsPanelMessage;
      readonly icon: View.Content<SubagentsPanelMessage>;
    }) =>
      Tooltip.Trigger(h, {
        key: options.key,
        label: options.tooltip,
        side: "left",
        render: (trigger) =>
          trigger(
            Button(h, {
              variant: "ghost",
              size: "icon-micro",
              disabled: options.disabled,
              onPress: options.onPress,
            }),
          )
            .attr("data-subagent-action", "")
            .attr("aria-label", options.label)
            .children(options.icon),
      });

    const rowLayout = (options: {
      readonly rowId: string;
      readonly depth: number;
      readonly rail?: boolean;
      readonly avatar: Child;
      readonly title: string;
      readonly titleBadge?: ReadonlyArray<Child>;
      readonly trailing: Child;
      readonly meta?: ReadonlyArray<Child>;
      readonly updatedAt?: string | null;
      readonly open: ((intent: Intent) => SubagentsPanelMessage) | null;
      readonly tooltip: { readonly content: ReadonlyArray<Child>; readonly glass: boolean };
      readonly endAccessory?: Child;
      readonly actions?: ReadonlyArray<Child>;
    }) => {
      const hasActions = (options.actions ?? []).some(Boolean);
      const meta = (options.meta ?? []).filter(Boolean);
      const body = [
        options.avatar,
        h.span
          .class("min-w-0 flex-1")
          .children(
            h.span
              .class("flex min-w-0 items-center gap-1.5")
              .children(
                h.span
                  .class("min-w-0 truncate text-sm font-medium text-foreground")
                  .attr("dir", textDirection(options.title))
                  .children(options.title),
                ...(options.titleBadge ?? []),
                h.span
                  .class(
                    "ml-auto flex shrink-0 items-center gap-1 text-2xs tabular-nums transition-opacity",
                    hasActions ? HOVER_HIDE : "",
                  )
                  .children(options.trailing),
              ),
            (meta.length > 0 || options.updatedAt) &&
              h.span
                .class(
                  "flex min-w-0 items-center gap-1.5 overflow-hidden text-2xs text-muted-foreground",
                )
                .children(
                  ...meta,
                  options.updatedAt &&
                    h.span
                      .class(
                        "ml-auto shrink-0 whitespace-nowrap tabular-nums transition-opacity",
                        hasActions ? HOVER_HIDE : "",
                      )
                      .children(formatRelativeTimeLabel(options.updatedAt, m, model.now)),
                ),
          ),
      ];
      const button = h.button.attr("type", "button").class(TRIGGER);
      const trigger = (
        options.open === null
          ? button.class("cursor-default")
          : sideThreadTrigger(button, options.open)
      ).children(...body);
      const depth = Math.min(options.depth, 3);
      return h.div
        .attr("data-subagent-panel-row", options.rowId)
        .class(ROW)
        .attr("style", indent(options.depth))
        .children(
          options.rail === true
            ? h.span.attr("aria-hidden", "true").class("-ml-2 h-7 w-px shrink-0 bg-border/70")
            : depth > 0 &&
                h.span
                  .attr("aria-hidden", "true")
                  .class(
                    "pointer-events-none absolute top-0 h-1/2 w-2 rounded-bl-sm border-b border-l border-border/70",
                  )
                  .attr("style", `left:${1.25 + (depth - 1) * 1.25}rem`),
          tooltipped(options.rowId, trigger, options.tooltip.content, options.tooltip.glass),
          options.endAccessory,
          hasActions &&
            h.span
              .class(
                "absolute top-1/2 flex -translate-y-1/2 items-center gap-0.5 rounded-r-md bg-background py-0.5 pr-0.5 pl-4",
                options.endAccessory ? "right-9" : "right-1",
                "[mask-image:linear-gradient(to_right,transparent,black_1rem)]",
                "pointer-events-none opacity-0 group-hover/subagent-row:pointer-events-auto group-hover/subagent-row:opacity-100",
                "has-[[data-subagent-action]:focus-visible]:pointer-events-auto has-[[data-subagent-action]:focus-visible]:opacity-100",
                "pointer-coarse:pointer-events-auto pointer-coarse:opacity-100",
              )
              .children(
                h.span.attr("aria-hidden", "true").class("absolute inset-0 bg-accent/60"),
                ...(options.actions ?? []),
              ),
        );
    };

    const plainTooltip = (title: string, detail: string) => ({
      glass: false,
      content: [
        h.span.class("block font-medium").children(title),
        h.span.class("block text-muted-foreground").children(detail),
      ],
    });
    const cardTooltip = (card: NonNullable<PanelRow["card"]>, key: string) => ({
      glass: true,
      content: [
        SubagentHoverCard(h, {
          key: `card:${key}`,
          props: { member: card, environmentId: h.props.environmentId, threadId: h.props.threadId },
        }),
      ],
    });
    const openThread = (threadId: ThreadId | null) =>
      threadId === null
        ? null
        : (intent: Intent) => SubagentsPanelMessage.PressedOpen({ threadId, intent });

    const remoteRow = (row: PanelRow, remote: NonNullable<PanelRow["remote"]>) => {
      const open = linkedThreadOpenOf(
        h.queries.remoteOpens,
        h.props.environmentId,
        remote.environmentId,
      );
      return h.div
        .key(row.key)
        .attr("role", "listitem")
        .children(
          rowLayout({
            rowId: row.key,
            depth: row.depth,
            avatar: subagentAvatar(h, { id: row.key, status: row.status }, driverBrand(null), true),
            title: row.title,
            titleBadge: [
              h.span
                .class("shrink-0 text-2xs text-muted-foreground")
                .children(m(msg`on ${{ label: remote.label }}`)),
            ],
            trailing: trailing({ ...row, attention: null }),
            meta: [
              row.preview !== null &&
                h.span
                  .attr("dir", "auto")
                  .class(
                    "min-w-0 flex-1 truncate",
                    row.status === "failed" ? "text-destructive/90" : "text-muted-foreground/85",
                  )
                  .children(row.preview),
            ],
            updatedAt: row.updatedAt,
            open: () => SubagentsPanelMessage.PressedOpenRemote({ key: row.key }),
            tooltip: plainTooltip(
              row.title,
              open.mode === "linked"
                ? m(msg`Read the thread on ${{ label: remote.label }}`)
                : m(msg`Open on ${{ label: remote.label }}`),
            ),
          }),
        );
    };

    const memberRows = (
      row: PanelRow,
      depth: number,
      members: ReadonlyArray<PanelWorkflowMember>,
    ): Child =>
      h.div.attr("role", "list").children(
        members.flatMap((member) => {
          const failed = member.status === "failed";
          const descendants =
            member.childThreadId === null
              ? []
              : (data.memberDescendants[member.childThreadId] ?? []);
          return [
            h.div
              .key(`member:${member.id}`)
              .attr("role", "listitem")
              .children(
                rowLayout({
                  rowId: `member:${member.id}`,
                  depth: depth + 1,
                  rail: true,
                  avatar: avatar({ ...row, status: member.status }, member.id),
                  title: member.title,
                  titleBadge: [openDot(member.childThreadId)],
                  trailing: h.span
                    .class(failed ? "text-destructive" : "text-muted-foreground")
                    .children(
                      member.timing.startedAt !== null
                        ? AgentElapsed(h, {
                            key: `member-elapsed:${member.id}`,
                            props: {
                              ...member.timing,
                              environmentId: h.props.environmentId,
                              compact: true,
                            },
                          })
                        : statusLabel(member.status, m),
                    ),
                  meta: [
                    member.detail !== null &&
                      h.span
                        .attr("dir", "auto")
                        .class(
                          "min-w-0 flex-1 truncate",
                          failed ? "text-destructive/90" : "text-muted-foreground/85",
                        )
                        .children(member.detail),
                  ],
                  open: openThread(member.childThreadId),
                  tooltip: cardTooltip(member.card, `member:${member.id}`),
                }),
              ),
            ...descendants.map((descendant) => localRow(descendant, depth + 1 + descendant.depth)),
          ];
        }),
      );

    const localRow = (row: PanelRow, depth: number): Child => {
      if (row.remote !== null) return remoteRow(row, row.remote);
      const provider = providers.find((entry) => entry.instanceId === row.providerInstanceId);
      const metadata = resolveSubagentMetadata(
        {
          model: row.model,
          modelSelection: row.modelSelection ?? undefined,
          provider,
        },
        m,
      );
      const modelLabel = metadata.modelSlug !== null ? metadata.modelLabel : null;
      const failed = row.status === "failed";
      const workflow = row.workflow;
      const expanded = workflow !== null && (model.workflowOpen[row.key] ?? workflow.subtreeActive);
      const stop = row.stop;
      return h.div
        .key(row.key)
        .attr("role", "listitem")
        .children(
          rowLayout({
            rowId: row.childThreadId ?? row.key,
            depth,
            avatar: avatar(row, row.key),
            title: row.title,
            titleBadge: [
              openDot(row.childThreadId),
              row.childCount > 0 &&
                h.span
                  .class("inline-flex shrink-0 items-center gap-0.5 text-2xs text-muted-foreground")
                  .children(
                    LucideIcon(h, GitFork, { size: 12 }).attr("class", "size-3"),
                    h.span.class("tabular-nums").children(String(row.childCount)),
                  ),
            ],
            trailing: trailing(row),
            meta: [
              modelLabel !== null && h.span.class("shrink-0").children(modelLabel),
              row.branch !== null &&
                h.span
                  .class("inline-flex min-w-0 max-w-28 shrink-0 items-center gap-0.5 font-mono")
                  .children(
                    LucideIcon(h, GitBranch, { size: 10 }).attr("class", "size-2.5 shrink-0"),
                    MiddleTruncate(h, row.branch),
                  ),
              row.preview !== null &&
                h.span
                  .attr("dir", "auto")
                  .class(
                    "min-w-0 flex-1 truncate",
                    failed ? "text-destructive/90" : "text-muted-foreground/85",
                  )
                  .children(
                    modelLabel !== null || row.branch !== null ? `· ${row.preview}` : row.preview,
                  ),
            ],
            updatedAt: row.updatedAt,
            open: openThread(row.childThreadId),
            tooltip:
              row.card !== null && row.providerInstanceId !== null
                ? cardTooltip(row.card, row.key)
                : plainTooltip(
                    row.title,
                    attentionLabel(row.attention, m) ?? statusLabel(row.status, m),
                  ),
            endAccessory:
              workflow !== null &&
              Button(h, {
                variant: "ghost",
                size: "icon-micro",
                onPress: SubagentsPanelMessage.ToggledWorkflow({ key: row.key, open: !expanded }),
              })
                .attr("aria-expanded", expanded ? "true" : "false")
                .attr(
                  "aria-label",
                  expanded
                    ? m(msg`Collapse ${{ label: row.title }}`)
                    : m(msg`Expand ${{ label: row.title }}`),
                )
                .children(
                  LucideIcon(h, ChevronDown, { size: 14 }).attr(
                    "class",
                    expanded
                      ? "size-3.5 rotate-180 transition-transform"
                      : "size-3.5 transition-transform",
                  ),
                ),
            actions: [
              stop !== null &&
                actionButton({
                  key: `stop:${row.key}`,
                  label:
                    stop.kind === "workflow"
                      ? m(msg("Stop entire workflow"))
                      : m(msg`Stop subagent ${{ threadTitle: row.title }}`),
                  tooltip:
                    stop.kind === "workflow"
                      ? m(msg("Stop entire workflow"))
                      : m(msg("Stop subagent")),
                  disabled: model.stopping !== null,
                  onPress: SubagentsPanelMessage.PressedStop({ key: row.key }),
                  icon:
                    model.stopping === row.key
                      ? Spinner(h, { size: 12, resolve: m })
                      : LucideIcon(h, Square, { size: 12 }).attr(
                          "class",
                          "size-3 fill-current text-destructive",
                        ),
                }),
              row.childThreadId !== null &&
                actionButton({
                  key: `main:${row.key}`,
                  label: m(msg("Open in main view")),
                  tooltip: m(msg("Open in main view")),
                  onPress: SubagentsPanelMessage.PressedOpen({
                    threadId: row.childThreadId,
                    intent: "main",
                  }),
                  icon: LucideIcon(h, ArrowUpRight, { size: 14 }).attr("class", "size-3.5"),
                }),
            ],
          }),
          workflow !== null &&
            expanded &&
            h.div.class("flex flex-col").children(
              ...workflow.phases.map((phase) => {
                const phaseKey = `${row.key}:${phase.index}`;
                const open = model.phaseOpen[phaseKey] ?? phase.running;
                return h.div
                  .key(phaseKey)
                  .class("flex flex-col")
                  .children(
                    h.button
                      .attr("type", "button")
                      .attr("aria-expanded", open ? "true" : "false")
                      .attr("style", indent(depth + 1))
                      .class(
                        "flex h-7 w-full cursor-pointer items-center gap-1.5 rounded-md pr-2 text-left text-2xs font-medium text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                      )
                      .on(
                        "click",
                        SubagentsPanelMessage.ToggledPhase({ key: phaseKey, open: !open }),
                      )
                      .children(
                        h.span
                          .attr("aria-hidden", "true")
                          .class("-ml-2 h-5 w-px shrink-0 bg-border/70"),
                        LucideIcon(h, ChevronDown, { size: 12 }).attr(
                          "class",
                          open
                            ? "size-3 shrink-0 transition-transform"
                            : "size-3 shrink-0 -rotate-90 transition-transform",
                        ),
                        h.span
                          .attr("dir", "auto")
                          .class("min-w-0 flex-1 truncate")
                          .children(phase.title),
                        h.span
                          .class("shrink-0 tabular-nums")
                          .children(`${phase.settledCount}/${phase.members.length}`),
                        h.span.class("shrink-0 tabular-nums empty:hidden").children(
                          AgentElapsed(h, {
                            key: `phase-elapsed:${phaseKey}`,
                            props: {
                              ...phase.timing,
                              environmentId: h.props.environmentId,
                              compact: true,
                            },
                          }),
                        ),
                      ),
                    open && memberRows(row, depth, phase.members),
                  );
              }),
              workflow.unphased.length > 0 && memberRows(row, depth, workflow.unphased),
            ),
        );
    };

    return h.div
      .attr("data-testid", "thread-subagents-panel")
      .class("flex h-full min-h-0 flex-col")
      .children(
        h.div.class("min-h-0 flex-1 overflow-y-auto").children(
          h.div.class("flex flex-col p-1.5").children(
            // apps/web's LegendList: only the rows near the viewport are mounted.
            VirtualList.Root(h, {
              key: "rows",
              props: {
                keys: data.rows.map((row) => row.key),
                itemSize: 36,
                initialCount: 24,
                overscan: 6,
                scrollContainer: "nearest",
              },
              view: (virtualList) =>
                VirtualList.List(h, virtualList)
                  .attr("role", "list")
                  .attr("aria-label", m(msg("Subagents")))
                  .children(
                    virtualList.items.map((index) => {
                      const row = data.rows[index]!;
                      return VirtualList.Item(h, virtualList, { index, key: row.key }).children(
                        localRow(row, row.depth),
                      );
                    }),
                  ),
            }),
            data.read === "failed" &&
              h.div
                .class(
                  "mt-2 flex items-center justify-between gap-2 border-t border-border/60 px-2 pt-2 text-xs text-muted-foreground",
                )
                .children(
                  h.span.class("min-w-0 truncate").children(m(msg("Could not load subagents"))),
                  retry,
                ),
          ),
        ),
        h.footer
          .class(
            "flex items-center justify-between border-t border-border/60 px-2.5 py-1.5 text-2xs text-muted-foreground",
          )
          .children(
            h.span.class("min-w-0 truncate tabular-nums").children(
              [
                summarizeSubagentStatuses(data.statuses, m),
                m(
                  msg`${plural(
                    { count: data.totalCount },
                    {
                      one: part`${{ count: data.totalCount }} subagent`,
                      other: part`${{ count: data.totalCount }} subagents`,
                    },
                  )}`,
                ),
              ]
                .filter((text) => text.length > 0)
                .join(" · "),
            ),
          ),
      );
  },
});

export const SubagentsPanel = SubagentsPanelNoDeps.pipe(
  Component.provide([StopSubagent.layer, LiveServerConfig.layer, LiveLinkedThreadOpen.layer]),
);
