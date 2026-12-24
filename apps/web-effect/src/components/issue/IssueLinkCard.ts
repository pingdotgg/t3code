import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import * as Component from "effect/ui/Component";
import * as Query from "effect/ui/Query";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { isStandaloneIssueLink, resolveIssueLinkTarget } from "@t3tools/client-runtime/issue-links";
import { textDirection } from "@t3tools/shared/textDirection";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { IssueDetail, IssueTrackerConnectionList } from "@t3tools/contracts/issue";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { LinkUrlTooltip } from "../../lib/markdown/linkUrlTooltip.ts";

import type { ShellState } from "../../model.ts";
import { LiveShells } from "../../queries/LiveShells.ts";
import * as SourceControlApi from "../../services/SourceControlApi.ts";
import { LucideIcon, PreviewCard } from "../../ui/index.ts";
import { ActorAvatar } from "../pullRequest/presentation.ts";
import { issueStatePresentation } from "../sidebar/sidebarLinkedItems.ts";
import { IssueRefArgs, toIssueRef } from "./issueRef.ts";
import { AppClock, appClockMs } from "../../lib/appClock.ts";

export const IssueLinkCardEvents = UiSchema.TaggedEnum({
  EnteredCard: {},
  LeftCard: {},
  RequestedClose: {},
});

const Message = IssueLinkCardEvents;

/** The issue a hovered link names, read once its card opens. */
class GetIssueLinkPreview extends Query.Service<GetIssueLinkPreview>()(
  "issues/GetIssueLinkPreview",
  {
    args: { reference: IssueRefArgs },
    success: IssueDetail,
    error: SourceControlApi.SourceControlError,
    staleTime: "30 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      SourceControlApi.SourceControlApi,
      (api) =>
        ({ reference }) =>
          api.issueDetail(toIssueRef(reference)),
    ),
  );
}

/** The environment's standalone trackers and bindings, which a Linear or Jira link resolves by. */
class GetIssueLinkTrackers extends Query.Service<GetIssueLinkTrackers>()(
  "issues/GetIssueLinkTrackers",
  {
    args: { environmentId: EnvironmentId },
    success: IssueTrackerConnectionList,
    error: SourceControlApi.SourceControlError,
    staleTime: "30 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(SourceControlApi.SourceControlApi, (api) => (args) => api.issueTrackers(args)),
  );
}

const Props = Schema.Struct({
  url: Schema.String,
  anchorId: Schema.String,
  environmentId: EnvironmentId,
  /** The message's thread, whose project the link prefers. */
  threadId: Schema.optional(ThreadId),
});

type TrackersResult = AsyncResult.AsyncResult<
  IssueTrackerConnectionList,
  SourceControlApi.SourceControlError
>;

/** Null while the shell, or a standalone tracker link's bindings, are still being read. */
function targetOf(
  props: typeof Props.Type,
  shell: ShellState | null,
  trackers: TrackersResult | undefined,
): IssueRefArgs | null | undefined {
  // A disabled query reads as Initial, so only a standalone link waits on the bindings.
  const standalone = isStandaloneIssueLink(props.url);
  if (shell === null || (standalone && (trackers === undefined || AsyncResult.isInitial(trackers))))
    return undefined;
  const target = resolveIssueLinkTarget({
    url: props.url,
    projects: shell.projects,
    trackers:
      standalone && trackers !== undefined
        ? Option.getOrUndefined(AsyncResult.value(trackers))
        : undefined,
    preferredProjectId: shell.threads.find((thread) => thread.id === props.threadId)?.projectId,
  });
  return target === null
    ? null
    : {
        environmentId: props.environmentId,
        projectId: target.ref.projectId,
        tracker: target.ref.tracker,
        host: target.ref.host ?? "",
        scope: target.ref.scope,
        key: target.ref.key,
      };
}

/**
 * apps/web's IssueLinkPreview: an issue link's hover card, with its scope, key, state, title and
 * author, once its tracker answers. A link no project can read, or whose read failed, shows its URL.
 */
const IssueLinkCardBase = Html.component({
  name: "IssueLinkCard",
  props: Props,
  model: Schema.Struct({}),
  message: Message,
  events: IssueLinkCardEvents,
  reads: { now: AppClock, i18n: I18n },
  queries: {
    shell: {
      query: LiveShells,
      args: ({ props }) => ({ environmentId: props.environmentId }),
      restore: false,
    },
    // apps/web reads tracker bindings only for links that name a standalone tracker.
    trackers: {
      query: GetIssueLinkTrackers,
      args: ({ props }) =>
        isStandaloneIssueLink(props.url) ? { environmentId: props.environmentId } : undefined,
    },
    detail: {
      query: GetIssueLinkPreview,
      args: ({ props, queries }) => {
        const reference = targetOf(
          props,
          Option.getOrNull(AsyncResult.value(queries.shell)),
          queries.trackers,
        );
        return reference === null || reference === undefined ? undefined : { reference };
      },
    },
  },
}).make({
  init: () => ({}),
  update: {
    EnteredCard: ($) => $.emit(IssueLinkCardEvents.EnteredCard()),
    LeftCard: ($) => $.emit(IssueLinkCardEvents.LeftCard()),
    RequestedClose: ($) => $.emit(IssueLinkCardEvents.RequestedClose()),
  },
  view: (h) => {
    const shell = Option.getOrNull(AsyncResult.value(h.queries.shell));
    const detail =
      h.queries.detail === undefined ? null : Option.getOrNull(AsyncResult.value(h.queries.detail));
    if (detail === null) {
      const failed = h.queries.detail !== undefined && AsyncResult.isFailure(h.queries.detail);
      const unreadable = targetOf(h.props, shell, h.queries.trackers) === null;
      return failed || unreadable
        ? LinkUrlTooltip(h, {
            url: h.props.url,
            anchorId: h.props.anchorId,
            onClose: Message.RequestedClose(),
          })
        : h.span.attr("hidden", "");
    }
    const m = messagesFor(h.reads.i18n.locale);
    const state = issueStatePresentation(detail.state);
    const author = detail.author;
    const authorLabel =
      author === null
        ? "ghost"
        : author.name && author.name !== author.login
          ? `${author.name} (@${author.login})`
          : author.login;
    return PreviewCard.Root(h, {
      key: `issue-link:${h.props.anchorId}`,
      props: { open: true, anchor: h.props.anchorId, side: "bottom", align: "center" },
      onEmit: (event) => (event._tag === "RequestedClose" ? Message.RequestedClose() : undefined),
      view: (previewCard) =>
        h.div.class("contents").children(
          PreviewCard.Content(h, previewCard, {
            popupClass: "w-80 max-w-[calc(100vw-2rem)]",
            children: [
              h.div
                .class("min-w-0")
                .on("pointerenter", Message.EnteredCard())
                .on("pointerleave", Message.LeftCard())
                .children(
                  h.div
                    .class("flex min-w-0 items-center gap-1.5 text-2xs text-muted-foreground")
                    .children(
                      h.span.class("min-w-0 truncate").children(detail.scope),
                      h.span.class("shrink-0").children(detail.displayKey),
                      h.span.attr("aria-hidden", "true").children("·"),
                      h.span
                        .class("inline-flex shrink-0 items-center gap-1")
                        .children(
                          LucideIcon(h, state.icon, { size: 12 })
                            .attr("aria-hidden", "true")
                            .attr("class", `size-3 ${state.tone}`),
                          state.label,
                        ),
                    ),
                  h.p
                    .attr("dir", textDirection(detail.title))
                    .class("mt-1 text-sm font-medium leading-snug text-foreground text-pretty")
                    .children(detail.title),
                  h.div
                    .class("mt-2 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground")
                    .children(
                      ActorAvatar(h, author, 16),
                      h.span.class("min-w-0 truncate").children(authorLabel),
                      h.span.attr("aria-hidden", "true").children("·"),
                      h.span
                        .class("shrink-0")
                        .children(
                          m(
                            msg`opened ${{ time: formatRelativeTimeLabel(detail.createdAt, m, appClockMs(h.reads.now)) }}`,
                          ),
                        ),
                    ),
                ),
            ],
          }),
        ),
    });
  },
});

export const IssueLinkCard = IssueLinkCardBase.pipe(
  Component.provide(
    Layer.mergeAll(GetIssueLinkPreview.layer, GetIssueLinkTrackers.layer, LiveShells.layer),
  ),
);
