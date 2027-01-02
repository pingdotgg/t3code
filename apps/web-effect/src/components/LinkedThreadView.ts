import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { textDirection } from "@t3tools/shared/textDirection";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Router from "effect/ui/Router";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { linkedThreadFailure } from "@t3tools/client-runtime/linked-thread";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import { ArrowLeft, ArrowUpRight, X } from "lucide";

import { I18n } from "../i18n/I18n.ts";
import { messagesFor } from "../i18n/messages.ts";
import { MountWordsMarkdown } from "../lib/wordsMarkdown.ts";
import { GetLinkedEnvironmentNames } from "../queries/GetLinkedEnvironmentNames.ts";
import { LiveConnectedEnvironments } from "../queries/LiveConnectedEnvironments.ts";
import { LiveLinkedThread, LiveLinkedThreadKept } from "../queries/LiveLinkedThread.ts";
import * as EnvironmentServices from "../services/EnvironmentServices.ts";
import * as LinkedThreadsApi from "../services/LinkedThreadsApi.ts";
import * as Environments from "../services/Environments.ts";
import { AppRoute } from "../routes.ts";
import { ConnectPrefill, connectEnvironmentRoute } from "./settings/connections/connectPrefill.ts";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  LucideIcon,
  Skeleton,
} from "../ui/index.ts";
import { closedTooltip, IconButton, OpenTooltip, type Tips } from "./panel/chrome.ts";

export const LinkedThreadViewProps = Schema.Struct({
  /** The environment the thread is read through. */
  viaEnvironmentId: EnvironmentId,
  /** Absent, the label this client knows the via environment by. */
  viaLabel: Schema.optional(Schema.String),
  linkedEnvironmentId: EnvironmentId,
  threadId: ThreadId,
  /** What the opener called the linked environment; a tab keeps it (apps/web's surface label). */
  label: Schema.optional(Schema.String),
  theme: Schema.Literals(["dark", "light"]),
  /** False in a right panel tab, which already names the thread (apps/web's LinkedThreadPane). */
  header: Schema.optional(Schema.Boolean),
  /**
   * A right panel tab's header (apps/web LinkedThreadPane's SubagentPaneHeader): Back to
   * subagents where the panel offers that tab, Open in main view and Close.
   */
  pane: Schema.optional(Schema.Struct({ subagentsTab: Schema.Boolean })),
  /**
   * False while it is not showing (a tab behind another, a closed panel or a hidden thread): the
   * read stops until it shows again (apps/web's `visible`).
   */
  visible: Schema.optional(Schema.Boolean),
  /**
   * False for a tab behind another in its panel: pairing that ends then sends nobody to Add
   * environment (apps/web's active-tab check).
   */
  active: Schema.optional(Schema.Boolean),
});
export type LinkedThreadViewProps = typeof LinkedThreadViewProps.Type;

const ConnectOutcome = Schema.Literals(["connected", "unreachable", "manual"]);

export const LinkedThreadViewMessage = UiSchema.TaggedEnum({
  PressedRetry: {},
  PressedConnect: {},
  PressedEnterCode: {},
  PressedBackToSubagents: {},
  PressedOpenInMainView: {},
  PressedClose: {},
  RequestedOpenTooltip: { id: Schema.String },
  RequestedCloseTooltip: { id: Schema.String },
  ToggledRow: { id: Schema.String },
  LoadedTitle: { title: Schema.String },
  /**
   * `prefill` names the machine when the user pairs by hand ("manual"); `stayed` is whether the
   * page is still the one pairing started on.
   */
  FinishedConnect: {
    outcome: ConnectOutcome,
    prefill: Schema.NullOr(ConnectPrefill),
    stayed: Schema.Boolean,
  },
});

export const LinkedThreadViewEvents = UiSchema.TaggedEnum({
  /** The thread's own title, for a tab that names it (apps/web's setLinkedThreadTitle). */
  LoadedTitle: { title: Schema.String },
  /**
   * This device paired with the linked environment, so the thread opens there now; `stayed` is
   * whether the user is still on the page pairing started on (apps/web moves nobody who left).
   */
  Connected: { stayed: Schema.Boolean },
  RequestedBackToSubagents: {},
  RequestedOpenInMainView: {},
  RequestedClose: {},
});

/**
 * Pairs this device with the linked environment through the one that links it, as client-runtime's
 * `connectLinkedEnvironment`: a one-time credential from the link, tried at the first address
 * this device reaches; otherwise the machine's label and address come back for Add environment.
 * It also says whether the page is still the one pairing started on.
 */
export class ConnectLinked extends Command.Service<ConnectLinked>()("t3/ConnectLinkedEnvironment", {
  args: { linkedEnvironmentId: EnvironmentId, label: Schema.String },
  success: LinkedThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const linked = yield* LinkedThreadsApi.LinkedThreadsApi;
      const environments = yield* Environments.Environments;
      const router = yield* Router.Router;
      return ({ linkedEnvironmentId, label: knownLabel }) =>
        Effect.gen(function* () {
          const startedOn = router.location();
          const stayed = () => {
            const now = router.location();
            return now.url === startedOn.url && now.hash === startedOn.hash;
          };
          const finish = (outcome: "connected" | "unreachable") =>
            LinkedThreadViewMessage.FinishedConnect({ outcome, prefill: null, stayed: stayed() });
          const manual = (label: string, host: string | null) =>
            LinkedThreadViewMessage.FinishedConnect({
              outcome: "manual",
              prefill: { environmentId: linkedEnvironmentId, label, host },
              stayed: stayed(),
            });
          const pairing = yield* linked.pairClient(linkedEnvironmentId);
          if (pairing === null) return manual(knownLabel, null);
          const reached = yield* Effect.forEach(
            pairing.urls,
            (host) => environments.reaches({ host, environmentId: linkedEnvironmentId }),
            { concurrency: "unbounded" },
          );
          const host = pairing.urls[reached.indexOf(true)];
          if (pairing.type === "unsupported") {
            return manual(pairing.label, host ?? pairing.urls[0] ?? null);
          }
          if (host === undefined) return finish("unreachable");
          const paired = yield* environments
            .add({
              host,
              pairingCode: pairing.credential,
              expectedEnvironmentId: linkedEnvironmentId,
            })
            .pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            );
          return paired ? finish("connected") : manual(pairing.label, host);
        });
    }),
  );
}

/** Reads the linked thread again after its read stopped. */
export class RetryLinkedThread extends Command.Service<RetryLinkedThread>()(
  "t3/RetryLinkedThread",
  {
    args: LiveLinkedThread.args,
    success: Component.Noop,
  },
) {
  static readonly layer = this.toLayer(
    Effect.succeed((args) => LiveLinkedThread.invalidate(args).pipe(Effect.as(Component.noop))),
  );
}

/** Add environment in "Connect to {label}" mode for the linked machine. */
const openConnect = (prefill: ConnectPrefill) =>
  Router.push(AppRoute, connectEnvironmentRoute(prefill)).pipe(Command.asNoop);

const threadArgs = (props: LinkedThreadViewProps) => ({
  environmentId: props.viaEnvironmentId,
  linkedEnvironmentId: props.linkedEnvironmentId,
  threadId: props.threadId,
});

/**
 * A thread on an environment this client is not connected to, read through one that links to it
 * (apps/web's LinkedThreadPage). It is read-only: replying needs a connection of its own.
 */
const LinkedThreadViewBase = Html.component({
  name: "LinkedThreadView",
  props: LinkedThreadViewProps,
  model: Schema.Struct({
    connect: Schema.Literals(["idle", "connecting", "connected", "unreachable", "manual"]),
    /** The machine Add environment opens for after a "manual" outcome. */
    prefill: Schema.NullOr(ConnectPrefill),
    expanded: Schema.Array(Schema.String),
    tooltip: OpenTooltip,
  }),
  message: LinkedThreadViewMessage,
  events: LinkedThreadViewEvents,
  reads: { i18n: I18n },
  queries: {
    thread: {
      query: LiveLinkedThread,
      args: ({ props }) => (props.visible === false ? undefined : threadArgs(props)),
      restore: false,
    },
    kept: {
      query: LiveLinkedThreadKept,
      args: ({ props }) => threadArgs(props),
      restore: false,
      onChange: (result) => {
        const title = Option.getOrNull(AsyncResult.value(result))?.detail?.title;
        return title ? LinkedThreadViewMessage.LoadedTitle({ title }) : undefined;
      },
    },
    environments: {
      query: LiveConnectedEnvironments,
      args: ({ props }) => (props.viaLabel === undefined ? {} : undefined),
      restore: false,
    },
    names: {
      query: GetLinkedEnvironmentNames,
      args: ({ props }) => ({ environmentId: props.viaEnvironmentId }),
      restore: false,
    },
  },
}).make({
  init: () => ({ connect: "idle", prefill: null, expanded: [], tooltip: null }),
  update: {
    PressedRetry: ($) => $.run(RetryLinkedThread.make(threadArgs($.props))),
    PressedConnect: ($) =>
      $.model.connect === "connecting"
        ? $.model
        : $.evolve({ connect: "connecting" }).run(
            ConnectLinked.make({
              linkedEnvironmentId: $.props.linkedEnvironmentId,
              // The label the view shows, until the linking environment answers with its own.
              label:
                $.props.label ??
                Option.getOrNull(
                  Option.flatMap(AsyncResult.value($.queries.names), (names) =>
                    Option.fromNullishOr(names.get($.props.linkedEnvironmentId)),
                  ),
                ) ??
                messagesFor($.reads.i18n.locale)(msg("a linked environment")),
            }),
          ),
    // apps/web useConnectLinkedEnvironment: what can't pair in one step opens Add environment in
    // "Connect to {label}" mode, unless the user went elsewhere meanwhile; the notice's Enter
    // code opens it again.
    FinishedConnect: ($, { outcome, prefill, stayed }) =>
      outcome === "manual" && prefill !== null
        ? stayed && $.props.active !== false
          ? $.evolve({ connect: outcome, prefill }).run(openConnect(prefill))
          : $.evolve({ connect: outcome, prefill })
        : outcome === "connected"
          ? $.evolve({ connect: outcome, prefill: null }).emit(
              LinkedThreadViewEvents.Connected({ stayed }),
            )
          : $.evolve({ connect: outcome, prefill: null }),
    LoadedTitle: ($, { title }) => $.emit(LinkedThreadViewEvents.LoadedTitle({ title })),
    PressedBackToSubagents: ($) => $.emit(LinkedThreadViewEvents.RequestedBackToSubagents()),
    PressedOpenInMainView: ($) => $.emit(LinkedThreadViewEvents.RequestedOpenInMainView()),
    PressedClose: ($) => $.emit(LinkedThreadViewEvents.RequestedClose()),
    RequestedOpenTooltip: ($, { id }) => $.evolve({ tooltip: id }),
    RequestedCloseTooltip: ($, { id }) => $.evolve({ tooltip: closedTooltip($.model.tooltip, id) }),
    ToggledRow: ($, { id }) =>
      $.evolve({
        expanded: (open) => (open.includes(id) ? open.filter((row) => row !== id) : [...open, id]),
      }),
    PressedEnterCode: ($) =>
      $.run(
        $.model.prefill === null
          ? Router.push(
              AppRoute,
              AppRoute.SettingsSection({ params: { section: "connections" } }),
            ).pipe(Command.asNoop)
          : openConnect($.model.prefill),
      ),
  },
  view: (h, state) => {
    const m = messagesFor(h.reads.i18n.locale);
    // apps/web: the view shows what the thread's read last showed; the live read says why it
    // stopped, if it did.
    const live = Option.getOrNull(AsyncResult.value(h.queries.thread));
    const kept = Option.getOrNull(AsyncResult.value(h.queries.kept));
    // A retry reopens the read: until it answers, the failure clears.
    const retrying = h.queries.thread.waiting || h.isRunning(RetryLinkedThread);
    const model = {
      ...state,
      detail: kept?.detail ?? null,
      error: retrying ? null : (live?.error ?? kept?.error ?? null),
      loaded: (kept?.detail ?? null) !== null,
      // Without names, the label falls back to "a linked environment".
      label:
        h.props.label ??
        Option.getOrNull(
          Option.flatMap(AsyncResult.value(h.queries.names), (names) =>
            Option.fromNullishOr(names.get(h.props.linkedEnvironmentId)),
          ),
        ),
    };
    const label = model.label ?? m(msg("a linked environment"));
    const via =
      h.props.viaLabel ??
      Option.getOrNull(AsyncResult.value(h.queries.environments))?.find(
        (env) => env.environmentId === h.props.viaEnvironmentId,
      )?.label ??
      m(msg("this environment"));
    const failure =
      model.error === null || model.error === undefined
        ? null
        : linkedThreadFailure(model.error, { via, label }, m);
    // A stopped read keeps the transcript, but the work it last showed may be over.
    const working = failure === null && (kept?.working ?? false);
    const messages = (model.detail?.items ?? []).flatMap((item) =>
      item._tag === "UserMessage" ||
      item._tag === "AssistantMessage" ||
      item._tag === "CommandExecution" ||
      item._tag === "FileChange"
        ? [item]
        : [],
    );
    // A tool row opens to what the linked environment recorded: the command's output, the diff.
    const toolRow = (id: string, title: string, meta: string, body: string) => {
      const open = model.expanded.includes(id);
      return h.div
        .key(id)
        .class("rounded-lg border border-border bg-card text-xs")
        .children(
          Button(h, {
            variant: "ghost",
            size: "sm",
            align: "between",
            weight: "normal",
            onPress: LinkedThreadViewMessage.ToggledRow({ id }),
          })
            .attr("aria-expanded", open ? "true" : "false")
            .class("w-full")
            .children(
              h.span.class("min-w-0 truncate font-mono").children(title),
              h.span.class("shrink-0 text-muted-foreground").children(meta),
            ),
          open && body.length > 0
            ? h.pre
                .class(
                  "max-h-80 overflow-auto border-t border-border px-3 py-2 font-mono text-[11px]",
                )
                .children(body)
            : null,
        );
    };
    const title = model.detail?.title ?? m(msg`Thread on ${{ label }}`);
    const pane = h.props.pane;
    const tips: Tips<typeof LinkedThreadViewMessage.Type> = {
      openId: model.tooltip,
      onOpen: (id) => LinkedThreadViewMessage.RequestedOpenTooltip({ id }),
      onClose: (id) => LinkedThreadViewMessage.RequestedCloseTooltip({ id }),
    };
    const icon = (node: Parameters<typeof LucideIcon>[1]) =>
      LucideIcon(h, node, { size: 14 }).attr("class", "pointer-events-none size-3.5");
    return h.section.class("flex min-h-0 flex-1 flex-col bg-background text-foreground").children(
      pane !== undefined &&
        h.div
          .class("flex h-9 shrink-0 items-center gap-1.5 border-b border-border/60 pr-1.5 pl-2")
          .children(
            pane.subagentsTab &&
              IconButton(h, tips, {
                id: "back-to-subagents",
                label: m(msg("Back to subagents")),
                size: "icon-xs",
                variant: "ghost-muted",
                onPress: LinkedThreadViewMessage.PressedBackToSubagents(),
                children: icon(ArrowLeft),
              }),
            h.h2
              .class("min-w-0 flex-1 truncate text-xs font-medium text-foreground")
              .attr("dir", textDirection(title))
              .children(title),
            h.span
              .class("shrink-0 text-2xs text-muted-foreground")
              .children(m(msg`on ${{ label }}`)),
            IconButton(h, tips, {
              id: "open-in-main-view",
              label: m(msg("Open in main view")),
              size: "icon-xs",
              variant: "ghost-muted",
              onPress: LinkedThreadViewMessage.PressedOpenInMainView(),
              children: icon(ArrowUpRight),
            }),
            Button(h, {
              variant: "ghost-muted",
              size: "icon-xs",
              onPress: LinkedThreadViewMessage.PressedClose(),
            })
              .attr("aria-label", m(msg("Close")))
              .class("shrink-0")
              .children(icon(X)),
          ),
      h.props.header !== false &&
        pane === undefined &&
        h.header
          .attr("aria-label", m(msg("Thread breadcrumb")))
          .class("flex items-center gap-2 border-b border-border px-4 py-2.5 text-sm")
          .children(
            h.span.class("truncate text-muted-foreground").children(label),
            h.span.class("text-muted-foreground").children("/"),
            h.h1
              .class("min-w-0 truncate font-medium")
              .attr("dir", textDirection(title))
              .children(title),
          ),
      h.div.class("min-h-0 flex-1 overflow-y-auto").children(
        h.div.class("mx-auto flex w-full max-w-[46rem] flex-col gap-4 px-5 py-6").children(
          failure !== null &&
            Alert(h, { variant: "warning" }).children(
              AlertTitle(h).children(failure.title),
              AlertDescription(h).children(
                failure.detail,
                model.detail !== null && h.p.children(m(msg("Showing what was read before."))),
              ),
              failure.retryable &&
                Button(h, {
                  variant: "outline",
                  size: "compact",
                  onPress: LinkedThreadViewMessage.PressedRetry(),
                }).children(m(msg("Try again"))),
            ),
          !model.loaded &&
            failure === null &&
            h.div
              .attr("role", "status")
              .class("flex flex-col gap-2")
              .children(
                h.p
                  .class("text-xs text-muted-foreground")
                  .children(m(msg`Reading from ${{ label }}…`)),
                Skeleton(h).class("h-16 w-full"),
              ),
          messages.map((item) =>
            item._tag === "CommandExecution"
              ? toolRow(
                  item.id,
                  `$ ${item.input}`,
                  item.exitCode === null ? item.status : `exit ${item.exitCode}`,
                  item.output,
                )
              : item._tag === "FileChange"
                ? toolRow(
                    item.id,
                    item.fileName,
                    `+${item.additions} -${item.deletions}`,
                    item.diffStr,
                  )
                : item._tag === "UserMessage"
                  ? h.div
                      .key(item.id)
                      .class(
                        "ms-auto max-w-[85%] whitespace-pre-wrap rounded-2xl bg-secondary px-3.5 py-2 text-sm",
                      )
                      .children(item.text)
                  : h.div
                      .key(item.id)
                      .class("t3-words-markdown t3-chat-markdown")
                      .onMount(
                        MountWordsMarkdown({
                          markdown: item.text,
                          theme: h.props.theme,
                          locale: h.reads.i18n.locale,
                        }),
                      )
                      .children(item.text),
          ),
        ),
      ),
      h.footer
        .class(
          "mx-auto mb-4 flex w-full max-w-[46rem] items-center gap-2 rounded-xl border border-border bg-card px-3 py-2 text-xs",
        )
        .children(
          model.connect === "unreachable" || model.connect === "manual"
            ? Alert(h, { variant: "warning", size: "sm" }).children(
                AlertTitle(h).children(
                  model.connect === "unreachable"
                    ? m(msg`${{ label }} is not reachable from this device`)
                    : m(msg`${{ label: model.prefill?.label ?? label }} needs a pairing code`),
                ),
                AlertDescription(h).children(
                  model.connect === "unreachable"
                    ? m(
                        msg(
                          "Join a network it is on, such as its Tailscale network, and try again. You can keep reading here.",
                        ),
                      )
                    : m(msg("Create one on it, then add it to this device as an environment.")),
                ),
                model.connect === "manual" &&
                  Button(h, {
                    variant: "outline",
                    size: "compact",
                    onPress: LinkedThreadViewMessage.PressedEnterCode(),
                  }).children(m(msg("Enter code"))),
              )
            : null,
          Badge(h, { variant: "outline" }).children(m(msg("Read-only"))),
          h.span
            .class("truncate text-muted-foreground")
            .children(
              working
                ? m(msg`On ${{ label }} via ${{ via }} · Working`)
                : m(msg`On ${{ label }} via ${{ via }}`),
            ),
          h.span.class("ms-auto shrink-0").children(
            Button(h, {
              variant: "default",
              size: "compact",
              disabled: model.connect === "connecting",
              onPress: LinkedThreadViewMessage.PressedConnect(),
            }).children(
              model.connect === "connecting"
                ? m(msg`Connecting to ${{ label }}…`)
                : m(msg("Connect to interact")),
            ),
          ),
        ),
    );
  },
});

/** Reads through the via environment's services. */
export const LinkedThreadView = Component.provide(LinkedThreadViewBase, {
  key: (props) => props.viaEnvironmentId,
  layer: (viaEnvironmentId: EnvironmentId) =>
    Layer.mergeAll(ConnectLinked.layer, RetryLinkedThread.layer).pipe(
      Layer.provideMerge(EnvironmentServices.environmentLayer(viaEnvironmentId)),
    ),
}).pipe(
  // The queries name their environment, so they are built where the root's services are.
  Component.provide(
    Layer.mergeAll(
      LiveLinkedThread.layer,
      LiveLinkedThreadKept.layer,
      GetLinkedEnvironmentNames.layer,
      LiveConnectedEnvironments.layer,
    ),
  ),
);
