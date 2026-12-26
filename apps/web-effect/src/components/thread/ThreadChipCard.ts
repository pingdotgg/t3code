import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { textDirection } from "@t3tools/shared/textDirection";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { msg } from "gt-i18n";
import { CircleAlert, GitBranch } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { LiveProjectFavicon } from "../../queries/LiveProjectFavicon.ts";
import { LiveServerConfig } from "../../queries/LiveServerConfig.ts";
import { LiveShells } from "../../queries/LiveShells.ts";
import { LucideIcon } from "../../ui/index.ts";
import { MiddleTruncate } from "../../ui/MiddleTruncate.ts";
import * as PreviewCard from "../../ui/PreviewCard.ts";
import { triggerModelName } from "../composer/modelOptions.ts";
import { PullRequestMiniList } from "../sidebar/sidebarLinkedItems.ts";
import { ProjectAvatar } from "../sidebar/sidebarVisuals.ts";
import { subagentBrand, subagentMark } from "./SubagentHoverCard.ts";

const Props = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  /** The chip's own title, shown while the thread's machine hasn't answered. */
  title: Schema.String,
  /** The chip's element id, which the card sits against. */
  anchorId: Schema.String,
  /** The thread is on another machine, so this machine's agent can't read it. */
  unreadable: Schema.Boolean,
});

const Message = UiSchema.TaggedEnum({ RequestedClose: {} });

export const ThreadChipCardEvents = UiSchema.TaggedEnum({ RequestedClose: {} });

const ROW = "flex min-w-0 items-center gap-2";
const TEXT = "min-w-0 truncate text-foreground/75";

/**
 * apps/web's ThreadChipHoverCard in its ThreadHoverCardPopup: a thread chip's title over its
 * project, branch and model, a warning when the agent can't read it, and its pull requests.
 */
export const ThreadChipCard = Html.component({
  name: "ThreadChipCard",
  props: Props,
  model: Schema.Struct({}),
  message: Message,
  events: ThreadChipCardEvents,
  reads: { i18n: I18n },
  queries: {
    shell: {
      query: LiveShells,
      args: ({ props }) => ({ environmentId: props.environmentId }),
      restore: false,
    },
    config: {
      query: LiveServerConfig,
      args: ({ props }) => ({ environmentId: props.environmentId }),
      restore: false,
    },
    favicon: {
      query: LiveProjectFavicon,
      args: ({ props, queries }) => {
        const shell = Option.getOrNull(AsyncResult.value(queries.shell));
        const thread = shell?.threads.find((candidate) => candidate.id === props.threadId);
        const project = shell?.projects.find((candidate) => candidate.id === thread?.projectId);
        return project === undefined || project.icon
          ? undefined
          : {
              environmentId: props.environmentId,
              cwd: project.workspaceRoot,
              faviconPath: project.faviconPath ?? null,
            };
      },
      restore: false,
    },
  },
  restore: false,
})
  .make({
    init: () => ({}),
    update: {
      RequestedClose: ($) => $.emit(ThreadChipCardEvents.RequestedClose()),
    },
    view: (h) => {
      const m = messagesFor(h.reads.i18n.locale);
      const props = h.props;
      const shell = Option.getOrNull(AsyncResult.value(h.queries.shell));
      const config = Option.getOrNull(AsyncResult.value(h.queries.config));
      const favicon = Option.getOrNull(AsyncResult.value(h.queries.favicon));
      const thread = shell?.threads.find((candidate) => candidate.id === props.threadId);
      const project = shell?.projects.find((candidate) => candidate.id === thread?.projectId);
      const title = thread?.title.trim() || props.title;
      const providers = config?.providers ?? [];
      const provider = providers.find((candidate) => candidate.instanceId === thread?.provider);
      const model = provider?.models.find((candidate) => candidate.slug === thread?.model);
      const modelLabel =
        model !== undefined && provider !== undefined
          ? triggerModelName(model, provider.driver)
          : thread?.model.trim();
      const brand =
        thread === undefined || provider === undefined
          ? null
          : subagentBrand(providers, {
              providerInstanceId: thread.provider,
              driver: provider.driver,
              remote: null,
            });
      return PreviewCard.Root(h, {
        key: `thread-chip:${props.anchorId}`,
        props: { open: true, anchor: props.anchorId, side: "top", align: "center", sideOffset: 4 },
        onEmit: (event) => (event._tag === "RequestedClose" ? Message.RequestedClose() : undefined),
        view: (previewCard) =>
          h.div.class("contents").children(
            PreviewCard.TooltipContent(h, previewCard, {
              variant: "glass",
              popupClass: "max-w-80 text-left whitespace-normal",
              children: [
                h.div
                  .attr("data-thread-chip-card", "")
                  .class("flex min-w-0 max-w-80 flex-col gap-2 px-1 py-2")
                  .children(
                    h.div
                      .class("min-w-0 truncate text-xs leading-tight font-medium text-foreground")
                      .attr("dir", textDirection(title))
                      .children(title),
                    h.div.class("grid gap-1.5 pl-0.5 text-xs text-muted-foreground").children(
                      project !== undefined &&
                        h.div
                          .class(ROW)
                          .children(
                            ProjectAvatar(
                              h,
                              { title: project.title, icon: project.icon, faviconUrl: favicon },
                              12,
                            ),
                            h.div
                              .class(TEXT)
                              .attr("dir", textDirection(project.title))
                              .children(project.title),
                          ),
                      thread?.branch
                        ? h.div
                            .class(ROW)
                            .children(
                              LucideIcon(h, GitBranch, { size: 12 }).attr(
                                "class",
                                "size-3 shrink-0 stroke-muted-foreground",
                              ),
                              MiddleTruncate(h, thread.branch, { className: "flex" }),
                            )
                        : null,
                      brand !== null && modelLabel
                        ? h.div.class(ROW).children(
                            subagentMark(
                              h,
                              {
                                ...brand,
                                showBadge: brand.showBadge && brand.accentColor !== undefined,
                              },
                              { size: 12, badge: "dot" },
                            ).class("opacity-60"),
                            h.div.class(TEXT).children(modelLabel),
                          )
                        : null,
                      props.unreadable &&
                        h.div
                          .class("flex min-w-0 items-start gap-2 text-warning")
                          .children(
                            LucideIcon(h, CircleAlert, { size: 12 }).attr(
                              "class",
                              "mt-0.5 size-3 shrink-0 stroke-current",
                            ),
                            h.div
                              .class("min-w-0 flex-1 wrap-break-word")
                              .children(
                                m(
                                  msg(
                                    "On another machine, so this machine's agent can't read it. Remove it or switch back to send.",
                                  ),
                                ),
                              ),
                          ),
                    ),
                    config !== null &&
                      thread !== undefined &&
                      visibleThreadPullRequests(thread.pullRequests ?? []).length > 0 &&
                      h.div
                        .class(
                          "border-t border-border/60 pt-2 pl-0.5 text-xs text-muted-foreground",
                        )
                        .children(PullRequestMiniList(h, m, thread, title)),
                  ),
              ],
            }),
          ),
      });
    },
  })
  .pipe(
    Component.provide(
      Layer.mergeAll(LiveShells.layer, LiveServerConfig.layer, LiveProjectFavicon.layer),
    ),
  );
