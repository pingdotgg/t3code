import type { RunId } from "@t3tools/contracts";
import {
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { composerFileLinksToPlainText } from "@t3tools/shared/composerInlineTokens";
import { markdownProseDirection } from "@t3tools/shared/textDirection";
import type { Html } from "effect/ui/html";
import { msg, part, plural } from "gt-i18n";
import type { M } from "gt-i18n";
import { ArrowUp, CalendarClock, MessagesSquare } from "lucide";

import type { ThreadMeta } from "../../domain/thread/timeline.ts";
import { Button, InlineButton, LucideIcon } from "../../ui/index.ts";
import { Icons } from "../Icons.ts";
import { AttachmentImage } from "./AttachmentImage.ts";
import { ThreadIcons } from "./threadIcons.ts";

/** What each queue control sends; a thread and a side chat each route them to their own queue. */
export interface QueuedMessageHandlers<Msg> {
  readonly cancel: (runId: RunId) => Msg;
  readonly sendNow: (runId: RunId) => Msg;
  readonly edit: (runId: RunId, text: string) => Msg;
  readonly resume: () => Msg;
  readonly toggleShowAll: () => Msg;
  /** The inline Cancel beside "Editing in the composer". */
  readonly cancelEdit: () => Msg;
}

const QUEUE_VISIBLE_ROWS = 3;

/** apps/web QueuedRunsControl: references read as their labels, and file links as plain paths. */
const queuedPreviewText = (text: string) =>
  isAttachmentOnlyBootstrapPrompt(text)
    ? ""
    : composerFileLinksToPlainText(
        replaceComposerContextReferences(text, (reference) => reference.label),
      ).trim();

/**
 * apps/web QueuedRunsControl's "Send now" tooltip for what sending does right now, with the steer
 * shortcut on the message it sends (the first).
 */
function queuedSendLabel(
  m: M,
  send: ThreadMeta["queued"][number]["send"],
  shortcut: string | null,
) {
  switch (send) {
    case "start":
      return shortcut === null
        ? m(msg("Start a turn with this message"))
        : m(msg`Start a turn with this message (${{ shortcut }})`);
    case "skip-compaction":
      return shortcut === null
        ? m(msg("Skip compaction and send this message"))
        : m(msg`Skip compaction and send this message (${{ shortcut }})`);
    case "move-command":
      return shortcut === null
        ? m(msg("Move this command to the front of the queue"))
        : m(msg`Move this command to the front of the queue (${{ shortcut }})`);
    case "steer":
    case null:
      return shortcut === null
        ? m(msg("Send into the current turn"))
        : m(msg`Send into the current turn (${{ shortcut }})`);
  }
}

/**
 * apps/web QueuedRunsControl: the queue at the end of the timeline, each message in a dashed
 * bubble where it will land, with Send now, edit and remove under it. Past three, the rest fold.
 */
export function QueuedMessages<Msg>(
  h: Html.H<Msg>,
  m: M,
  options: {
    readonly meta: ThreadMeta;
    readonly workspaceMissing: boolean;
    readonly showAll: boolean;
    readonly editingRunId: RunId | null;
    /** `thread.steerQueuedMessage`'s and `thread.editQueuedMessage`'s shortcut labels. */
    readonly steerShortcut: string | null;
    readonly editShortcut: string | null;
    /** apps/web queuedRunEditBlockedReason: why no queued message opens in the composer now. */
    readonly editBlockedReason: string | null;
    readonly on: QueuedMessageHandlers<Msg>;
  },
) {
  const { meta, workspaceMissing, on } = options;
  const total = meta.queued.length;
  const collapsible = total > QUEUE_VISIBLE_ROWS;
  const visible =
    collapsible && !options.showAll ? meta.queued.slice(0, QUEUE_VISIBLE_ROWS - 1) : meta.queued;
  return h.section
    .key("queued")
    .attr(
      "aria-label",
      m(
        msg`${plural({ count: total }, { one: part`${{ count: total }} queued message`, other: part`${{ count: total }} queued messages` })}`,
      ),
    )
    .attr("data-thread-queue", "true")
    .class("relative flex w-full flex-col gap-2 pb-4")
    .children(
      h.span
        .class("sr-only")
        .attr("aria-live", "polite")
        .children(
          m(
            msg`${plural({ count: total }, { one: part`${{ count: total }} queued`, other: part`${{ count: total }} queued` })}`,
          ),
        ),
      meta.queueHeld &&
        !workspaceMissing &&
        h.div.class("flex justify-end pe-1").children(
          Button(h, {
            variant: "ghost-muted",
            size: "micro",
            onPress: on.resume(),
          }).children(m(msg("Resume queue"))),
        ),
      h.ol
        .attr("id", "thread-queued-list")
        .class("flex flex-col items-end gap-3")
        .children(
          visible.map((queued, index) => {
            const editing = options.editingRunId === queued.runId;
            const preview = queuedPreviewText(queued.text);
            const fold =
              queued.attribution === "automation"
                ? { icon: CalendarClock, label: m(msg("Automation")) }
                : queued.attribution === "agent"
                  ? {
                      icon: MessagesSquare,
                      label:
                        queued.sender ||
                        m(
                          msg({ context: "fallback name of the agent that sent a message" })`Agent`,
                        ),
                    }
                  : null;
            return h.li
              .key(queued.runId)
              .attr(
                "aria-label",
                m(msg`Queued message ${{ position: index + 1 }} of ${{ total }}, not sent`),
              )
              .attr("aria-current", editing ? "true" : undefined)
              .class("group/queued flex w-full flex-col items-end gap-1")
              .children(
                queued.attribution === "guest" &&
                  queued.sender &&
                  h.p
                    .class("me-1 text-[11px] text-muted-foreground")
                    .children(m(msg`${{ name: queued.sender }} (guest)`)),
                // Dashed and unfilled: a turn that has not been sent yet.
                h.div
                  .class(
                    "flex min-w-0 max-w-[80%] flex-col gap-2 rounded-2xl border border-dashed px-3 py-2 text-sm",
                    editing
                      ? "border-primary/60 text-foreground"
                      : queued.attribution === "guest"
                        ? "border-guest/50 text-muted-foreground"
                        : "border-muted-foreground/40 text-muted-foreground",
                  )
                  .children(
                    fold !== null &&
                      h.span
                        .class("flex min-w-0 items-center gap-1.5 text-muted-foreground")
                        .children(
                          LucideIcon(h, fold.icon, { size: 14 }),
                          h.span.class("min-w-0 truncate").children(fold.label),
                        ),
                    queued.images.length > 0 &&
                      // apps/web QueuedRunsControl: small thumbnails that open the lightbox.
                      h.span.class("flex flex-wrap items-center gap-1").children(
                        queued.images.map((image) =>
                          h.span
                            .key(image.attachmentId)
                            .class(
                              "size-8 overflow-hidden rounded-md border border-border/70 bg-background",
                            )
                            .children(
                              AttachmentImage(h, {
                                key: image.attachmentId,
                                props: {
                                  ...image,
                                  guestShareId: null,
                                  fit: "cover",
                                  gallery: queued.images,
                                },
                              }),
                            ),
                        ),
                      ),
                    queued.files.length > 0 &&
                      h.span
                        .class("flex flex-wrap gap-1 text-xs")
                        .children(
                          queued.files.map((name, fileIndex) =>
                            h.span.key(`${fileIndex}:${name}`).class("truncate").children(name),
                          ),
                        ),
                    preview &&
                      h.p
                        .class("whitespace-pre-wrap break-words")
                        .attr("dir", markdownProseDirection(preview))
                        .children(preview),
                  ),
                h.div
                  .class("flex items-center gap-0.5 pe-1 text-xs text-muted-foreground")
                  .children(
                    editing
                      ? [
                          h.span
                            .key("editing")
                            .class("px-1 text-foreground")
                            .children(m(msg("Editing in the composer"))),
                          Button(h, { variant: "ghost", size: "xs", onPress: on.cancelEdit() })
                            .key("cancel-edit")
                            .attr("aria-label", m(msg("Cancel editing queued message")))
                            .children(m(msg("Cancel"))),
                        ]
                      : [
                          queued.send !== null &&
                            !workspaceMissing &&
                            Button(h, {
                              variant: "ghost-muted",
                              size: "micro",
                              onPress: on.sendNow(queued.runId),
                            })
                              .key("send")
                              .attr(
                                "title",
                                queuedSendLabel(
                                  m,
                                  queued.send,
                                  index === 0 ? options.steerShortcut : null,
                                ),
                              )
                              .children(LucideIcon(h, ArrowUp, { size: 12 }), m(msg("Send now"))),
                          // The span keeps the tooltip, and its reason, on a disabled button.
                          h.span
                            .key("edit")
                            .class("flex shrink-0")
                            .attr(
                              "title",
                              options.editBlockedReason ??
                                (index === total - 1 && options.editShortcut !== null
                                  ? m(
                                      msg`Edit in the composer (${{ shortcut: options.editShortcut }})`,
                                    )
                                  : m(msg("Edit in the composer"))),
                            )
                            .children(
                              Button(h, {
                                variant: "ghost-muted",
                                size: "icon-micro",
                                disabled: !queued.editable || options.editBlockedReason !== null,
                                onPress: on.edit(queued.runId, queued.text),
                              })
                                .attr("aria-label", m(msg("Edit queued message")))
                                .children(ThreadIcons.pencil(h, 11)),
                            ),
                          Button(h, {
                            variant: "ghost-muted",
                            size: "icon-micro",
                            onPress: on.cancel(queued.runId),
                          })
                            .key("remove")
                            .attr("aria-label", m(msg("Remove queued message")))
                            .attr("title", m(msg("Remove from queue")))
                            .children(Icons.x(h, 11)),
                        ],
                  ),
              );
          }),
        ),
      collapsible &&
        h.div.class("self-end pe-1 text-xs").children(
          InlineButton(h, { tone: "muted", onPress: on.toggleShowAll() })
            .attr("aria-expanded", options.showAll ? "true" : "false")
            .attr("aria-controls", "thread-queued-list")
            .children(
              options.showAll
                ? m(msg("Show fewer"))
                : m(
                    msg`${plural({ count: total }, { one: part`Show all ${{ count: total }} queued`, other: part`Show all ${{ count: total }} queued` })}`,
                  ),
            ),
        ),
    );
}
