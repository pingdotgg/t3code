import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Command, Component, Router, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { linkedThreadFailure } from "@t3tools/client-runtime/linked-thread";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { I18n } from "../i18n/I18n.ts";
import { messagesFor } from "../i18n/messages.ts";
import { MountWordsMarkdown } from "../lib/wordsMarkdown.ts";
import { GetLinkedEnvironmentNames } from "../queries/GetLinkedEnvironmentNames.ts";
import { LiveLinkedThread } from "../queries/LiveLinkedThread.ts";
import * as EnvironmentServices from "../services/EnvironmentServices.ts";
import * as LinkedThreadsApi from "../services/LinkedThreadsApi.ts";
import * as Environments from "../services/Environments.ts";
import { AppRoute } from "../routes.ts";
import { Alert, AlertDescription, AlertTitle, Badge, Button, Skeleton } from "../ui/index.ts";

export const LinkedThreadViewProps = Schema.Struct({
  /** The environment the thread is read through. */
  viaEnvironmentId: EnvironmentId,
  viaLabel: Schema.String,
  linkedEnvironmentId: EnvironmentId,
  threadId: ThreadId,
  theme: Schema.Literals(["dark", "light"]),
});
export type LinkedThreadViewProps = typeof LinkedThreadViewProps.Type;

const ConnectOutcome = Schema.Literals(["connected", "unreachable", "manual"]);

export const LinkedThreadViewMessage = UiSchema.TaggedEnum({
  PressedRetry: {},
  PressedConnect: {},
  PressedEnterCode: {},
  ToggledRow: { id: Schema.String },
  FinishedConnect: { outcome: ConnectOutcome },
});

/**
 * Pairs this device with the linked environment through the one that links it, as client-runtime's
 * `connectLinkedEnvironment`: a one-time credential from the link, tried at the first address
 * this device reaches. Once the environment connects, App opens the thread directly.
 */
class ConnectLinked extends Command.Service<ConnectLinked>()("t3/ConnectLinkedEnvironment", {
  args: { linkedEnvironmentId: EnvironmentId },
  success: LinkedThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const linked = yield* LinkedThreadsApi.LinkedThreadsApi;
      const environments = yield* Environments.Environments;
      const finish = (outcome: typeof ConnectOutcome.Type) =>
        LinkedThreadViewMessage.FinishedConnect({ outcome });
      return ({ linkedEnvironmentId }) =>
        Effect.gen(function* () {
          const pairing = yield* linked.pairClient(linkedEnvironmentId);
          if (pairing === null) return finish("manual");
          const reached = yield* Effect.forEach(
            pairing.urls,
            (host) => environments.reaches({ host, environmentId: linkedEnvironmentId }),
            { concurrency: "unbounded" },
          );
          const host = pairing.urls[reached.indexOf(true)];
          if (pairing.type === "unsupported") return finish("manual");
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
          return finish(paired ? "connected" : "manual");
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
    expanded: Schema.Array(Schema.String),
  }),
  message: LinkedThreadViewMessage,
  reads: { i18n: { owner: I18n, optional: true } },
  queries: {
    thread: { query: LiveLinkedThread, args: ({ props }) => threadArgs(props), restore: false },
    names: {
      query: GetLinkedEnvironmentNames,
      args: ({ props }) => ({ environmentId: props.viaEnvironmentId }),
      restore: false,
    },
  },
}).make({
  init: () => ({ connect: "idle", expanded: [] }),
  update: {
    PressedRetry: ($) => $.run(RetryLinkedThread.make(threadArgs($.props))),
    PressedConnect: ($) =>
      $.model.connect === "connecting"
        ? $.model
        : $.evolve({ connect: "connecting" }).run(
            ConnectLinked.make({ linkedEnvironmentId: $.props.linkedEnvironmentId }),
          ),
    FinishedConnect: ($, { outcome }) => $.evolve({ connect: outcome }),
    ToggledRow: ($, { id }) =>
      $.evolve({
        expanded: (open) => (open.includes(id) ? open.filter((row) => row !== id) : [...open, id]),
      }),
    PressedEnterCode: ($) =>
      $.run(
        Router.push(
          AppRoute,
          AppRoute.SettingsSection({ params: { section: "connections" } }),
        ).pipe(Command.asNoop),
      ),
  },
  view: (h, state) => {
    const m = messagesFor(h.reads.i18n?.locale);
    const thread = Option.getOrNull(AsyncResult.value(h.queries.thread));
    // A retry reopens the read: until it answers, the failure clears and the reading shows.
    const retrying = h.queries.thread.waiting || h.isRunning(RetryLinkedThread);
    const model = {
      ...state,
      detail: thread?.detail ?? null,
      working: thread?.working ?? false,
      // A retry clears the shown failure while the read starts again.
      error: retrying ? null : (thread?.error ?? null),
      loaded: thread !== null && !retrying,
      // Without names, the label falls back to "a linked environment".
      label: Option.getOrNull(
        Option.flatMap(AsyncResult.value(h.queries.names), (names) =>
          Option.fromNullishOr(names.get(h.props.linkedEnvironmentId)),
        ),
      ),
    };
    const label = model.label ?? m(msg("a linked environment"));
    const via = h.props.viaLabel;
    const failure =
      model.error === null || model.error === undefined
        ? null
        : linkedThreadFailure(model.error, { via, label }, m);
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
    return h.section.class("flex min-h-0 flex-1 flex-col bg-background text-foreground").children(
      h.header
        .attr("aria-label", m(msg("Thread breadcrumb")))
        .class("flex items-center gap-2 border-b border-border px-4 py-2.5 text-sm")
        .children(
          h.span.class("truncate text-muted-foreground").children(label),
          h.span.class("text-muted-foreground").children("/"),
          h.h1
            .class("min-w-0 truncate font-medium")
            .children(model.detail?.title ?? m(msg`Thread on ${{ label }}`)),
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
                          locale: h.reads.i18n?.locale,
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
                    : m(msg`${{ label }} needs a pairing code`),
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
              model.working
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
  Component.provide(Layer.mergeAll(LiveLinkedThread.layer, GetLinkedEnvironmentNames.layer)),
);
