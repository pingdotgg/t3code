import { Command } from "effect/ui";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Check, MessageSquare } from "lucide";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import * as SourceControlApi from "../../services/SourceControlApi.ts";
import {
  Dialog,
  LucideIcon,
  PickerRowContent,
  PlainButton,
  SearchInput,
  Spinner,
} from "../../ui/index.ts";
import {
  type DetailH,
  PullRequestDetailPanelMessage,
  type PullRequestDetailPanelModel,
} from "./pullRequestDetailSchema.ts";

const Msg = PullRequestDetailPanelMessage;

const PullRequestKeyArgs = {
  environmentId: EnvironmentId,
  projectId: ProjectId,
  host: Schema.String,
  repository: Schema.String,
  number: Schema.Number,
};

const sameRepository = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();

/** The environment's unarchived threads, each marked when it already links this pull request. */
export class LoadPullRequestThreadCandidates extends Command.Service<LoadPullRequestThreadCandidates>()(
  "sourceControl/LoadPullRequestThreadCandidates",
  { args: PullRequestKeyArgs, success: PullRequestDetailPanelMessage },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      SourceControlApi.SourceControlApi,
      (api) =>
        ({ environmentId, projectId, host, repository, number }) =>
          api.threadLinkCandidates({ environmentId, projectId }).pipe(
            Effect.orElseSucceed(() => []),
            Effect.map((threads) =>
              Msg.SucceededLoadThreadCandidates({
                candidates: threads.map((thread) => ({
                  id: thread.id,
                  title: thread.title,
                  projectTitle: thread.projectTitle,
                  linked: thread.pullRequests.some(
                    (link) =>
                      link.number === number &&
                      sameRepository(link.repository, repository) &&
                      sameRepository(link.host, host),
                  ),
                })),
              }),
            ),
          ),
    ),
  );
}

export class LinkPullRequestThread extends Command.Service<LinkPullRequestThread>()(
  "sourceControl/LinkPullRequestThread",
  {
    args: { ...PullRequestKeyArgs, threadId: ThreadId, url: Schema.String },
    success: PullRequestDetailPanelMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      SourceControlApi.SourceControlApi,
      (api) =>
        ({ environmentId, threadId, host, repository, number, url }) =>
          api
            .linkPullRequestToThread({ environmentId, threadId, host, repository, number, url })
            .pipe(
              Effect.match({
                onSuccess: () => Msg.SucceededLinkThread(),
                onFailure: (error) =>
                  Msg.FailedLinkThread({
                    message: SourceControlApi.describeSourceControlError(error),
                  }),
              }),
            ),
    ),
  );
}

/** apps/web's PullRequestThreadLinks picker: link this pull request to one of the threads. */
export function PullRequestThreadPickerDialog(
  h: DetailH,
  picker: NonNullable<PullRequestDetailPanelModel["threadPicker"]>,
  m: M,
) {
  const query = picker.query.trim().toLocaleLowerCase();
  const candidates = (picker.candidates ?? []).filter((thread) =>
    `${thread.title} ${thread.projectTitle}`.toLocaleLowerCase().includes(query),
  );
  return Dialog.Root(h, {
    key: "pull-request-thread-picker",
    props: { open: true },
    onEmit: Dialog.events(h, { onClose: () => Msg.ClosedThreadPicker() }),
    view: (dialog) =>
      Dialog.Content(h, dialog, {
        size: "md",
        resolve: m,
        children: [
          Dialog.Title(h, dialog)
            .class("sr-only")
            .children(m(msg("Link pull request to a thread"))),
          h.div
            .attr("aria-label", m(msg("Choose a thread")))
            .class("flex min-h-0 flex-col")
            .children(
              h.div.class("px-2 py-1.5").children(
                SearchInput(h, {
                  label: m(msg("Choose a thread")),
                  placeholder: m(msg("Search threads or projects...")),
                  value: picker.query,
                  disabled: picker.linking,
                  onUpdate: (value) => Msg.UpdatedThreadQuery({ value }),
                }),
              ),
              picker.error === null
                ? null
                : h.p
                    .attr("role", "alert")
                    .class("px-3 text-xs text-destructive")
                    .children(picker.error),
              h.div.class("max-h-80 overflow-y-auto p-2").children(
                picker.candidates === null
                  ? h.div.class("flex justify-center px-3 py-6").children(Spinner(h))
                  : candidates.length === 0
                    ? h.div
                        .class("px-3 py-6 text-center text-sm text-muted-foreground")
                        .children(m(msg("No active threads found.")))
                    : candidates.map((thread) => {
                        const disabled = picker.linking || thread.linked;
                        return PlainButton(h, {
                          onPress: disabled ? undefined : Msg.PickedThread({ threadId: thread.id }),
                        })
                          .attr("disabled", disabled ? "" : undefined)
                          .key(thread.id)
                          .class(
                            "flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm outline-none hover:bg-accent focus-visible:bg-accent disabled:pointer-events-none disabled:opacity-64",
                          )
                          .children(
                            PickerRowContent(h, {
                              icon: LucideIcon(h, MessageSquare, { size: 16 }),
                              title: h.span
                                .class("truncate")
                                .children(thread.title || m(msg("Untitled thread"))),
                              description: thread.projectTitle
                                ? h.span
                                    .class("truncate text-xs text-muted-foreground")
                                    .children(thread.projectTitle)
                                : undefined,
                            }),
                            thread.linked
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
        ],
      }),
  });
}
