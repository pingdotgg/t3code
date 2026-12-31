import type { KeybindingShortcut } from "@t3tools/contracts/keybindings";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import {
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { composerFileLinksToPlainText } from "@t3tools/shared/composerInlineTokens";
import { trimMessageText } from "@t3tools/shared/model";
import {
  composerModelMentionsToPlainText,
  formatComposerModelMention,
} from "@t3tools/client-runtime/composer-model-mentions";
import { queuedRunMoves } from "@t3tools/client-runtime/state/thread-workflows";
import { markdownProseDirection } from "@t3tools/shared/textDirection";
import type * as Html from "effect/ui/html/Html";
import { msg, part, plural } from "gt-i18n";
import type { M } from "gt-i18n";
import { ArrowUp, CalendarClock, ChevronDown, ChevronUp, Clock3, MessagesSquare } from "lucide";

import type { ImageRef, ThreadMeta } from "../../domain/thread/timeline.ts";
import type { PendingQueuedSend } from "../composer/pendingQueuedSends.ts";
import { Button, InlineButton, Kbd, KbdGroup, LucideIcon } from "../../ui/index.ts";
import { formatShortcutKeyParts, formatShortcutLabel } from "../../lib/keybindings.ts";
import { Icons } from "../Icons.ts";
import { AttachmentImage } from "./AttachmentImage.ts";
import { ThreadIcons } from "./threadIcons.ts";

/** What each queue control sends; a thread and a side chat each route them to their own queue. */
export interface QueuedMessageHandlers<Msg> {
  readonly cancel: (runId: RunId) => Msg;
  /** Moves the run before `beforeRunId`, or to the end; `expand` shows the folded rest. */
  readonly move: (runId: RunId, beforeRunId: RunId | null, expand: boolean) => Msg;
  readonly sendNow: (runId: RunId) => Msg;
  readonly edit: (runId: RunId, text: string) => Msg;
  readonly resume: () => Msg;
  readonly toggleShowAll: () => Msg;
  /** The inline Cancel beside "Editing in the composer". */
  readonly cancelEdit: () => Msg;
}

const QUEUE_VISIBLE_ROWS = 3;

/**
 * apps/web QueuedRunsControl: references read as their labels, a model mention as its model's
 * name, and file links as plain paths.
 */
const queuedPreviewText = (text: string, models: ReadonlyMap<string, string>) =>
  isAttachmentOnlyBootstrapPrompt(text)
    ? ""
    : trimMessageText(
        composerFileLinksToPlainText(
          composerModelMentionsToPlainText(
            replaceComposerContextReferences(text, (reference) => reference.label),
            (source) => models.get(source),
          ),
        ),
      );

const NO_MODELS: ReadonlyMap<string, string> = new Map();

/** apps/web useQueuedRunEdit: only Save or Cancel ends an edit; opening another would drop what was typed. */
export const otherQueuedEditOpen = (editing: RunId | null, runId: RunId): boolean =>
  editing !== null && editing !== runId;

type MentionedModel = {
  readonly instanceId: string;
  readonly model: string;
  readonly label: string;
};
// The catalog keeps its identity while the models are unchanged, so each is mapped once.
const labelMaps = new WeakMap<ReadonlyArray<MentionedModel>, ReadonlyMap<string, string>>();

/** Each model's mention source, `model:<instance>/<model>`, and the name it shows. */
export const modelMentionLabels = (
  models: ReadonlyArray<MentionedModel>,
): ReadonlyMap<string, string> => {
  const held = labelMaps.get(models);
  if (held !== undefined) return held;
  const labels = new Map(
    models.map((model) => [formatComposerModelMention(model.instanceId, model.model), model.label]),
  );
  labelMaps.set(models, labels);
  return labels;
};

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

/** A queued message where it will land: dashed and unfilled, a turn that has not been sent yet. */
function QueuedBubble<Msg>(
  h: Html.H<Msg>,
  options: {
    readonly tone: "editing" | "guest" | "default";
    readonly fold: { readonly icon: typeof CalendarClock; readonly label: string } | null;
    readonly images: ReadonlyArray<ImageRef>;
    readonly files: ReadonlyArray<string>;
    readonly preview: string;
  },
) {
  const { images, files, preview, fold } = options;
  return h.div
    .class(
      "flex min-w-0 max-w-[80%] flex-col gap-2 rounded-2xl border border-dashed px-3 py-2 text-sm",
      options.tone === "editing"
        ? "border-primary/60 text-foreground"
        : options.tone === "guest"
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
      images.length > 0 &&
        // apps/web QueuedRunsControl: small thumbnails that open the lightbox.
        h.span.class("flex flex-wrap items-center gap-1").children(
          images.map((image) =>
            h.span
              .key(image.attachmentId)
              .class("size-8 overflow-hidden rounded-md border border-border/70 bg-background")
              .children(
                AttachmentImage(h, {
                  key: image.attachmentId,
                  props: { ...image, guestShareId: null, fit: "cover", gallery: images },
                }),
              ),
          ),
        ),
      files.length > 0 &&
        h.span
          .class("flex flex-wrap gap-1 text-xs")
          .children(
            files.map((name, fileIndex) =>
              h.span.key(`${fileIndex}:${name}`).class("truncate").children(name),
            ),
          ),
      preview &&
        h.p
          .class("whitespace-pre-wrap break-words")
          .attr("dir", markdownProseDirection(preview))
          .children(preview),
    );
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
    /** apps/web's canOperateThread: only an operator reorders the queue. */
    readonly canOperate: boolean;
    readonly workspaceMissing: boolean;
    readonly showAll: boolean;
    readonly editingRunId: RunId | null;
    /** `thread.steerQueuedMessage`'s shortcut, and `thread.editQueuedMessage`'s label. */
    readonly steerShortcut: KeybindingShortcut | null;
    readonly editShortcut: string | null;
    /** apps/web queuedRunEditBlockedReason: why no queued message opens in the composer now. */
    readonly editBlockedReason: string | null;
    /** Sends queued from this client the server has not answered yet, shown as "Saving". */
    readonly pending?: ReadonlyArray<PendingQueuedSend>;
    /** The environment's models by mention source, so a mention reads as the model's name. */
    readonly models?: ReadonlyMap<string, string>;
    readonly on: QueuedMessageHandlers<Msg>;
  },
) {
  const { meta, workspaceMissing, on } = options;
  const models = options.models ?? NO_MODELS;
  const pending = options.pending ?? [];
  const total = meta.queued.length + pending.length;
  const collapsible = total > QUEUE_VISIBLE_ROWS;
  const shown = collapsible && !options.showAll ? QUEUE_VISIBLE_ROWS - 1 : total;
  const visible = meta.queued.slice(0, shown);
  const visiblePending = pending.slice(0, Math.max(0, shown - meta.queued.length));
  const order = meta.queued.map((queued) => ({ run: { id: queued.runId } }));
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
            const preview = queuedPreviewText(queued.text, models);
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
                QueuedBubble(h, {
                  tone: editing ? "editing" : queued.attribution === "guest" ? "guest" : "default",
                  fold,
                  images: queued.images,
                  files: queued.files,
                  preview,
                }),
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
                          options.canOperate &&
                            meta.queued.length > 1 &&
                            h.span
                              .key("move")
                              .class(
                                "flex opacity-0 transition-opacity duration-200 pointer-coarse:opacity-100 focus-within:opacity-100 group-hover/queued:opacity-100",
                              )
                              .children(
                                queuedRunMoves(order, index, m).map(({ id, title, beforeRunId }) =>
                                  Button(h, {
                                    variant: "ghost-muted",
                                    size: "icon-micro",
                                    disabled: beforeRunId === undefined,
                                    onPress:
                                      beforeRunId === undefined
                                        ? undefined
                                        : on.move(
                                            queued.runId,
                                            beforeRunId,
                                            id === "moveDown" &&
                                              collapsible &&
                                              !options.showAll &&
                                              index === shown - 1,
                                          ),
                                  })
                                    .key(id)
                                    .attr("aria-label", title)
                                    .attr("title", title)
                                    .children(
                                      LucideIcon(h, id === "moveUp" ? ChevronUp : ChevronDown, {
                                        size: 12,
                                      }),
                                    ),
                                ),
                              ),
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
                                  index === 0 && options.steerShortcut !== null
                                    ? formatShortcutLabel(options.steerShortcut)
                                    : null,
                                ),
                              )
                              .children(
                                LucideIcon(h, ArrowUp, { size: 12 }),
                                m(msg("Send now")),
                                index === 0 &&
                                  options.steerShortcut !== null &&
                                  h.span
                                    .attr("aria-hidden", "true")
                                    .class("inline-flex pointer-coarse:hidden")
                                    .children(
                                      KbdGroup(h).children(
                                        ...formatShortcutKeyParts(options.steerShortcut).map(
                                          (part, at, parts) =>
                                            Kbd(h)
                                              .key(at === parts.length - 1 ? "key" : part)
                                              .children(part),
                                        ),
                                      ),
                                    ),
                              ),
                          // The span keeps the tooltip, and its reason, on a disabled button.
                          h.span
                            .key("edit")
                            .class("flex shrink-0")
                            .attr(
                              "title",
                              options.editBlockedReason ??
                                (index === meta.queued.length - 1 && options.editShortcut !== null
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
          visiblePending.map((entry, index) => {
            const position = meta.queued.length + index + 1;
            return h.li
              .key(`pending:${entry.id}`)
              .attr("aria-label", m(msg`Queued message ${{ position }} of ${{ total }}, not sent`))
              .attr("data-queued-pending", "true")
              .class("group/queued flex w-full flex-col items-end gap-1")
              .children(
                QueuedBubble(h, {
                  tone: "default",
                  fold: null,
                  images: entry.images,
                  files: entry.files,
                  preview: queuedPreviewText(entry.text, models),
                }),
                // apps/web: the server has not answered yet, so the row offers nothing to press.
                h.div
                  .class("flex items-center gap-0.5 pe-1 text-xs text-muted-foreground")
                  .children(
                    h.span
                      .class("flex items-center gap-1 px-1")
                      .children(LucideIcon(h, Clock3, { size: 12 }), m(msg("Saving"))),
                    Button(h, { variant: "ghost-muted", size: "icon-micro", disabled: true })
                      .key("edit")
                      .attr("aria-label", m(msg("Edit queued message")))
                      .children(ThreadIcons.pencil(h, 11)),
                    Button(h, { variant: "ghost-muted", size: "icon-micro", disabled: true })
                      .key("remove")
                      .attr("aria-label", m(msg("Remove queued message")))
                      .children(Icons.x(h, 11)),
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
