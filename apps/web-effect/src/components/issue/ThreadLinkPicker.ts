import { textDirection } from "@t3tools/shared/textDirection";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import {
  threadLinkCandidates,
  threadLinkMatcher,
  threadLinkPickerNotice,
} from "@t3tools/client-runtime/thread-link-picker";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ThreadIssueKey, threadIssueKeysEqual } from "@t3tools/contracts/issue";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Check, MessageSquare } from "lucide";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import type { ThreadItem } from "../../model.ts";
import { LiveConnectedEnvironments } from "../../queries/LiveConnectedEnvironments.ts";
import { LiveShells } from "../../queries/LiveShells.ts";
import { SearchThreadMessages } from "../../queries/SearchThreadMessages.ts";
import { Command, Dialog, LucideIcon, PickerRowContent, Spinner } from "../../ui/index.ts";

/** What a picked thread gets linked to, so rows that already link it show as Linked. */
export const ThreadLinkTarget = Schema.Union([
  Schema.TaggedStruct("Issue", { key: ThreadIssueKey }),
  Schema.TaggedStruct("PullRequest", {
    host: Schema.String,
    repository: Schema.String,
    number: Schema.Number,
  }),
]);
export type ThreadLinkTarget = typeof ThreadLinkTarget.Type;

const sameName = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();

const links = (thread: ThreadItem, target: ThreadLinkTarget) =>
  target._tag === "Issue"
    ? (thread.issues ?? []).some((issue) => threadIssueKeysEqual(issue, target.key))
    : (thread.pullRequests ?? []).some(
        (link) =>
          link.number === target.number &&
          sameName(link.repository, target.repository) &&
          sameName(link.host, target.host),
      );

const ThreadLinkPickerMessage = UiSchema.TaggedEnum({
  UpdatedQuery: { value: Schema.String },
  PickedThread: { threadId: ThreadId },
});
type ThreadLinkPickerMessage = typeof ThreadLinkPickerMessage.Type;

export const ThreadLinkPickerEvents = UiSchema.TaggedEnum({
  RequestedLink: { threadId: ThreadId },
});
export type ThreadLinkPickerEvents = typeof ThreadLinkPickerEvents.Type;

const projectKey = (environmentId: string, projectId: string) =>
  `${environmentId}\u0000${projectId}`;

/**
 * apps/web's ThreadLinkPicker: unarchived threads on `environmentId`, newest first, by title or
 * project. Every connected environment's threads are searched too, older settled ones included,
 * so a match that lives elsewhere explains why it can't be linked here.
 */
export const ThreadLinkPickerNoDeps = Html.component({
  name: "ThreadLinkPicker",
  props: Schema.Struct({
    environmentId: EnvironmentId,
    linking: Schema.Boolean,
    target: ThreadLinkTarget,
  }),
  model: Schema.Struct({ query: Schema.String }),
  message: ThreadLinkPickerMessage,
  events: ThreadLinkPickerEvents,
  reads: { i18n: I18n },
  queries: {
    environments: { query: LiveConnectedEnvironments, args: () => ({}), restore: false },
    shells: {
      queryMany: LiveShells,
      args: ({ props, queries }) => {
        const connected = AsyncResult.isSuccess(queries.environments)
          ? queries.environments.value.map((environment) => environment.environmentId)
          : [];
        return [...new Set([props.environmentId, ...connected])].map((environmentId) => ({
          environmentId,
        }));
      },
      restore: false,
    },
    // Shells leave older settled threads out; their titles are searched where a shell did.
    search: {
      queryMany: SearchThreadMessages,
      debounce: "120 millis",
      args: ({ model, queries }) => {
        const query = model.query.trim();
        if (query.length < 2) return [];
        return queries.shells.flatMap(({ args, result }) => {
          const before = AsyncResult.isSuccess(result) ? result.value.olderSettled?.before : null;
          return before == null
            ? []
            : [
                {
                  environmentId: args.environmentId,
                  query,
                  olderSettledBefore: before,
                  titlesOnly: true,
                },
              ];
        });
      },
      restore: false,
    },
  },
}).make({
  init: ($) => $.set({ query: "" }),
  update: {
    UpdatedQuery: ($, { value }) => $.evolve({ query: value }),
    PickedThread: ($, { threadId }) =>
      $.props.linking ? $ : $.emit(ThreadLinkPickerEvents.RequestedLink({ threadId })),
  },
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const { environmentId, linking, target } = h.props;
    const shells = h.queries.shells.flatMap(({ result }) =>
      AsyncResult.isSuccess(result) ? [result.value] : [],
    );
    const localShellLoaded = h.queries.shells.some(
      ({ args, result }) => args.environmentId === environmentId && !AsyncResult.isInitial(result),
    );
    const projectNames = new Map(
      shells.flatMap((shell) =>
        shell.projects.map(
          (project) => [projectKey(project.environmentId, project.id), project.title] as const,
        ),
      ),
    );
    const threads = new Map<string, ThreadItem>();
    for (const thread of [
      ...shells.flatMap((shell) => [...shell.threads, ...(shell.unlistedThreads ?? [])]),
      ...h.queries.search.flatMap(({ result }) =>
        AsyncResult.isSuccess(result)
          ? [...result.value.threads, ...(result.value.unlistedThreads ?? [])]
          : [],
      ),
    ]) {
      threads.set(projectKey(thread.environmentId, thread.id), thread);
    }
    const projectNameFor = (thread: ThreadItem) =>
      projectNames.get(projectKey(thread.environmentId, thread.projectId));
    const matches = threadLinkMatcher(model.query);
    const { candidates, matchesElsewhere } = threadLinkCandidates(
      [...threads.values()],
      environmentId,
      (thread) => matches(`${thread.title} ${projectNameFor(thread) ?? ""}`),
    );
    const local = h.queries.search.find(({ args }) => args.environmentId === environmentId);
    const notice = threadLinkPickerNotice({
      localPending: local?.result.waiting === true,
      localFailed:
        local !== undefined && AsyncResult.isFailure(local.result) && !local.result.waiting,
      otherPending: h.queries.search.some(
        ({ args, result }) => args.environmentId !== environmentId && result.waiting,
      ),
      matchesElsewhere,
    });
    const environmentLabel =
      (AsyncResult.isSuccess(h.queries.environments)
        ? h.queries.environments.value.find((entry) => entry.environmentId === environmentId)?.label
        : undefined) ?? m(msg("this environment"));
    const status = () => {
      switch (notice) {
        case "searching":
          return m(msg("Searching…"));
        case "failed":
          return m(msg("Search failed"));
        case "elsewhere":
          return model.query.trim() === ""
            ? m(
                msg`No active threads on ${{ environment: environmentLabel }}. Threads on other environments can't be linked here.`,
              )
            : m(
                msg`No matching active threads on ${{ environment: environmentLabel }}. Threads on other environments can't be linked here.`,
              );
        case "none":
          return m(msg("No active threads found."));
      }
    };
    return Command.Root(h, {
      key: "thread-link-command",
      props: {
        ...Command.props,
        value: model.query,
        items: Command.itemsOf(
          candidates.map((thread) => ({
            value: thread.id,
            disabled: linking || links(thread, target),
          })),
        ),
        disabled: linking,
      },
      onEmit: Command.events(h, {
        onUpdate: (value) => ThreadLinkPickerMessage.UpdatedQuery({ value }),
        onPick: (value) => ThreadLinkPickerMessage.PickedThread({ threadId: ThreadId.make(value) }),
      }),
      view: (command) =>
        h.div
          .attr("aria-label", m(msg("Choose a thread")))
          .class("flex min-h-0 flex-col")
          .children(
            Command.Input(h, command, {
              placeholder: m(msg("Search threads or projects...")),
            }),
            Command.List(h, command).children(
              !localShellLoaded
                ? h.div.class("flex justify-center px-3 py-6").children(Spinner(h))
                : candidates.length === 0
                  ? h.div
                      .attr("role", "status")
                      .class("px-3 py-6 text-center text-sm text-muted-foreground")
                      .children(status())
                  : candidates.map((thread) => {
                      const linked = links(thread, target);
                      const projectName = projectNameFor(thread);
                      return Command.Item(h, command, { value: thread.id }).children(
                        PickerRowContent(h, {
                          icon: LucideIcon(h, MessageSquare, { size: 16 }),
                          title: h.span
                            .class("truncate")
                            .attr("dir", textDirection(thread.title))
                            .children(thread.title || m(msg("Untitled thread"))),
                          description: projectName
                            ? h.span
                                .class("truncate text-xs text-muted-foreground")
                                .attr("dir", textDirection(projectName))
                                .children(projectName)
                            : undefined,
                        }),
                        linked
                          ? [
                              LucideIcon(h, Check, { size: 14 }),
                              h.span
                                .class("text-xs text-muted-foreground")
                                .children(m(msg({ context: "thread is linked" })`Linked`)),
                            ]
                          : null,
                      );
                    }),
            ),
          ),
    });
  },
});

export const ThreadLinkPicker = ThreadLinkPickerNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(LiveConnectedEnvironments.layer, LiveShells.layer, SearchThreadMessages.layer),
  ),
);

/** The "Link to thread" dialog around the picker; `title` names it for screen readers. */
export function ThreadLinkPickerDialog<Msg>(
  h: Html.H<Msg>,
  options: {
    readonly title: string;
    readonly environmentId: EnvironmentId;
    readonly target: ThreadLinkTarget;
    readonly linking: boolean;
    readonly error?: string | null | undefined;
    readonly onClose: () => Msg;
    readonly onLink: (threadId: ThreadId) => Msg;
    readonly m: M;
  },
) {
  return Dialog.Root(h, {
    key: "thread-link-picker",
    props: { open: true },
    onEmit: Dialog.events(h, { onClose: options.onClose }),
    view: (dialog) =>
      Dialog.Content(h, dialog, {
        size: "md",
        showClose: false,
        resolve: options.m,
        children: [
          Dialog.Title(h, dialog).class("sr-only").children(options.title),
          options.error == null
            ? null
            : h.p
                .attr("role", "alert")
                .class("px-3 pt-2 text-xs text-destructive")
                .children(options.error),
          ThreadLinkPicker(h, {
            key: "picker",
            props: {
              environmentId: options.environmentId,
              linking: options.linking,
              target: options.target,
            },
            onEmit: (event) => options.onLink(event.threadId),
          }),
        ],
      }),
  });
}
