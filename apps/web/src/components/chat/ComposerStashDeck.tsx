import { T, Var, part, plural, useGT, useMessages } from "gt-react";
import { ArrowUpIcon, FileIcon, ImageIcon, LayersIcon, XIcon } from "lucide-react";
import { memo, useEffect, useRef, useState } from "react";

import { useOwnerWindow } from "~/lib/ownerWindow";
import { cn } from "~/lib/utils";
import { markdownProseDirection } from "~/textDirection";
import type { PromptStashEntry } from "../../promptStashStore";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  STASH_CARD_BODY_HEIGHT_PX,
  STASH_CARD_HOVER_INTENT_MS,
  STASH_CARD_LEAVE_GRACE_MS,
  STASH_CARD_PEEK_PX,
  STASH_CARD_PULL_PX,
  STASH_COMPOSER_SEAM_PX,
  buildStashCardPresentation,
  computeStashCardLayout,
  computeStashDeckStageHeightPx,
  partitionVisibleStashCards,
} from "./composerStashDeck.logic";

const CARD_INSET_CLASS = [
  "inset-x-2 @min-[24rem]/composer-surface:inset-x-2.5",
  "inset-x-4 @min-[24rem]/composer-surface:inset-x-5",
  "inset-x-6 @min-[24rem]/composer-surface:inset-x-7.5",
] as const;

const CARD_DEPTH_VEIL_CLASS = [
  "bg-foreground/[0.025] dark:bg-black/14",
  "bg-foreground/[0.05] dark:bg-black/26",
  "bg-foreground/[0.075] dark:bg-black/38",
] as const;

const CARD_ACTIVE_VEIL_OPACITY_CLASS = ["opacity-35", "opacity-30", "opacity-25"] as const;

interface ComposerStashDeckProps {
  readonly entries: ReadonlyArray<PromptStashEntry>;
  readonly disabled?: boolean;
  readonly canSend: boolean;
  readonly sendDisabledReason?: string | null;
  readonly overflowMenuOpen: boolean;
  readonly onSelectCard: (entry: PromptStashEntry) => void;
  readonly onSendCard: (entry: PromptStashEntry) => void;
  readonly onDeleteCard: (entry: PromptStashEntry) => void;
  readonly onToggleOverflowMenu: () => void;
}

/**
 * 3D back-row stacked card stash positioned directly behind the front composer.
 * Maintains strict physical z-index ordering (Front 10 > #1 3 > #2 2 > #3 1) even on hover.
 */
export const ComposerStashDeck = memo(function ComposerStashDeck(props: ComposerStashDeckProps) {
  const {
    entries,
    disabled = false,
    canSend,
    sendDisabledReason = null,
    overflowMenuOpen,
    onSelectCard,
    onSendCard,
    onDeleteCard,
    onToggleOverflowMenu,
  } = props;
  const gt = useGT();
  const m = useMessages();
  const view = useOwnerWindow();

  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  const [focusedIndex, setFocusedIndex] = useState<number | null>(null);
  const enterTimerRef = useRef<number | null>(null);
  const leaveTimerRef = useRef<number | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears pending hover-intent timers on unmount or window change
  useEffect(() => {
    return () => {
      if (enterTimerRef.current !== null) {
        view.clearTimeout(enterTimerRef.current);
        enterTimerRef.current = null;
      }
      if (leaveTimerRef.current !== null) {
        view.clearTimeout(leaveTimerRef.current);
        leaveTimerRef.current = null;
      }
    };
  }, [view]);

  if (entries.length === 0) return null;

  const { visible, overflowCount } = partitionVisibleStashCards(entries);
  const effectiveHoveredIndex =
    hoveredIndex !== null && hoveredIndex < visible.length ? hoveredIndex : null;
  const effectiveFocusedIndex =
    focusedIndex !== null && focusedIndex < visible.length ? focusedIndex : null;
  const activeIndex = disabled ? null : (effectiveFocusedIndex ?? effectiveHoveredIndex);

  const stageFlowHeightPx = computeStashDeckStageHeightPx({
    visibleCount: visible.length,
    overflowCount,
  });
  const stageBoxHeightPx = stageFlowHeightPx + STASH_COMPOSER_SEAM_PX;
  const overflowBottomPx = STASH_COMPOSER_SEAM_PX + visible.length * STASH_CARD_PEEK_PX + 4;
  const overflowTranslateYPx = activeIndex !== null ? -STASH_CARD_PULL_PX : 0;

  const clearEnterTimer = () => {
    if (enterTimerRef.current !== null) {
      view.clearTimeout(enterTimerRef.current);
      enterTimerRef.current = null;
    }
  };

  const clearLeaveTimer = () => {
    if (leaveTimerRef.current !== null) {
      view.clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = null;
    }
  };

  const scheduleHoverCard = (index: number) => {
    if (disabled) return;
    clearLeaveTimer();
    clearEnterTimer();
    enterTimerRef.current = view.setTimeout(() => {
      enterTimerRef.current = null;
      setHoveredIndex(index);
    }, STASH_CARD_HOVER_INTENT_MS);
  };

  const scheduleClearHover = () => {
    clearEnterTimer();
    clearLeaveTimer();
    leaveTimerRef.current = view.setTimeout(() => {
      leaveTimerRef.current = null;
      setHoveredIndex(null);
    }, STASH_CARD_LEAVE_GRACE_MS);
  };

  return (
    <div
      data-composer-stash-deck="true"
      data-composer-banner-surface="attached"
      role="region"
      aria-label={gt`Stashed prompts`}
      className="pointer-events-none relative z-0 -mb-4 w-full select-none [clip-path:inset(-120px_-12px_0px_-12px)]"
      style={{
        height: `${stageBoxHeightPx}px`,
      }}
    >
      {overflowCount > 0 ? (
        <div
          className="pointer-events-none absolute inset-x-0 z-0 flex justify-center transition-transform duration-200 ease-drawer motion-reduce:transition-none"
          style={{
            bottom: `${overflowBottomPx}px`,
            transform: `translate3d(0, ${overflowTranslateYPx}px, 0)`,
          }}
        >
          <button
            type="button"
            data-prompt-stash-badge="true"
            data-composer-stash-overflow="true"
            aria-expanded={overflowMenuOpen}
            aria-label={gt`${plural(
              { count: overflowCount },
              {
                one: part`Show ${{ count: overflowCount }} more stashed prompt`,
                other: part`Show ${{ count: overflowCount }} more stashed prompts`,
              },
            )}`}
            onPointerDown={(event) => event.preventDefault()}
            onClick={onToggleOverflowMenu}
            className={cn(
              "pointer-events-auto inline-flex h-5 cursor-pointer items-center gap-1 rounded-full border border-(--chat-composer-contrast-outline) bg-(--chat-composer-glass-surface) px-2 text-2xs font-medium text-muted-foreground shadow-2xs transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring",
              overflowMenuOpen && "text-foreground",
            )}
          >
            <LayersIcon aria-hidden="true" className="size-3 shrink-0" />
            <span className="tabular-nums">
              <T>
                +<Var>{overflowCount}</Var>
              </T>
            </span>
          </button>
        </div>
      ) : null}

      <div role="list" aria-label={gt`Stashed prompt cards`} className="contents">
        {visible.map((entry, index) => {
          const layout = computeStashCardLayout({ index, activeIndex });
          const presentation = buildStashCardPresentation(entry, m);
          const insetClass = CARD_INSET_CLASS[index] ?? CARD_INSET_CLASS[2];
          const depthVeilClass = CARD_DEPTH_VEIL_CLASS[index] ?? CARD_DEPTH_VEIL_CLASS[2];
          const activeVeilOpacityClass =
            CARD_ACTIVE_VEIL_OPACITY_CLASS[index] ?? CARD_ACTIVE_VEIL_OPACITY_CLASS[2];
          const hasThumbnailRow =
            entry.attachments.length > 0 ||
            presentation.fileCount > 0 ||
            presentation.pendingImageCount > 0 ||
            presentation.missingImageCount > 0;
          const cardSendDisabled = !canSend || presentation.pendingImageCount > 0;
          const sendTooltipText =
            presentation.pendingImageCount > 0
              ? gt`Waiting for images to finish saving`
              : (sendDisabledReason ?? gt`Send stashed prompt`);

          return (
            <div
              key={entry.id}
              role="listitem"
              data-composer-stash-card={entry.id}
              data-stash-card-index={index}
              data-stash-card-elevated={layout.isElevated ? "true" : "false"}
              data-stash-card-active={layout.isActive ? "true" : "false"}
              className={cn(
                "pointer-events-auto absolute rounded-2xl border border-(--chat-composer-contrast-outline) bg-(--chat-composer-glass-surface) shadow-composer transition-transform duration-200 ease-drawer motion-reduce:transition-none dark:inset-shadow-2xs dark:inset-shadow-(color:--chat-composer-highlight) dark:shadow-composer-dark",
                insetClass,
              )}
              style={{
                height: `${STASH_CARD_BODY_HEIGHT_PX}px`,
                bottom: `${layout.bottomOffsetPx}px`,
                zIndex: layout.zIndex,
                transform: `translate3d(0, ${layout.translateYPx}px, 0)`,
              }}
              onPointerEnter={(event) => {
                if (event.pointerType === "touch") return;
                scheduleHoverCard(index);
              }}
              onPointerLeave={(event) => {
                if (event.pointerType === "touch") return;
                scheduleClearHover();
              }}
              onFocusCapture={() => {
                if (!disabled) setFocusedIndex(index);
              }}
              onBlurCapture={(event) => {
                const nextTarget = event.relatedTarget as Node | null;
                if (!nextTarget || !event.currentTarget.contains(nextTarget)) {
                  setFocusedIndex((current) => (current === index ? null : current));
                }
              }}
            >
              {/* Depth shading veil so back cards recede naturally in both light and dark themes. */}
              <div
                aria-hidden="true"
                className={cn(
                  "pointer-events-none absolute inset-0 rounded-[inherit] transition-opacity duration-200 motion-reduce:transition-none",
                  depthVeilClass,
                  layout.isActive ? activeVeilOpacityClass : "opacity-100",
                )}
              />

              <div className="relative flex h-full min-w-0 flex-col px-3.5 pt-1 pb-2">
                {/* Top row: card body click trigger (stretched across card) + quiet hover actions */}
                <div className="flex min-w-0 items-start gap-2">
                  <button
                    type="button"
                    data-stash-card-select={entry.id}
                    aria-label={gt`Edit stashed prompt in composer: ${{ snippet: presentation.singleLine }}`}
                    onPointerDown={(event) => event.preventDefault()}
                    onClick={() => {
                      clearEnterTimer();
                      clearLeaveTimer();
                      setHoveredIndex(null);
                      setFocusedIndex(null);
                      onSelectCard(entry);
                    }}
                    className="min-w-0 flex-1 cursor-pointer text-start outline-none before:absolute before:inset-0 before:rounded-2xl focus-visible:before:ring-2 focus-visible:before:ring-inset focus-visible:before:ring-ring"
                  >
                    {layout.isActive ? (
                      <span
                        dir={markdownProseDirection(presentation.previewText)}
                        className={cn(
                          "block text-xs leading-4 whitespace-pre-wrap wrap-break-word text-foreground/90",
                          hasThumbnailRow ? "line-clamp-2" : "line-clamp-3",
                        )}
                      >
                        {presentation.previewText}
                      </span>
                    ) : (
                      <span
                        dir={markdownProseDirection(presentation.singleLine)}
                        className="block truncate text-xs leading-4.5 text-muted-foreground/90"
                      >
                        {presentation.singleLine}
                      </span>
                    )}
                  </button>

                  {layout.isActive ? (
                    <div
                      data-stash-card-actions="true"
                      className="relative z-10 flex shrink-0 items-center gap-0.5 transition-opacity duration-150 motion-reduce:transition-none"
                    >
                      <SharedTooltipTrigger
                        render={
                          <Button
                            type="button"
                            variant="ghost-muted"
                            size="icon-micro"
                            data-stash-card-send={entry.id}
                            disabled={cardSendDisabled}
                            aria-label={gt`Send stashed prompt`}
                            onPointerDown={(event) => event.preventDefault()}
                            onClick={(event) => {
                              event.stopPropagation();
                              clearEnterTimer();
                              clearLeaveTimer();
                              setHoveredIndex(null);
                              setFocusedIndex(null);
                              onSendCard(entry);
                            }}
                          />
                        }
                        label={sendTooltipText}
                      >
                        <ArrowUpIcon aria-hidden="true" />
                      </SharedTooltipTrigger>

                      <SharedTooltipTrigger
                        render={
                          <Button
                            type="button"
                            variant="ghost-destructive"
                            size="icon-micro"
                            data-stash-card-delete={entry.id}
                            aria-label={gt`Delete stashed prompt`}
                            onPointerDown={(event) => event.preventDefault()}
                            onClick={(event) => {
                              event.stopPropagation();
                              clearEnterTimer();
                              clearLeaveTimer();
                              setHoveredIndex(null);
                              setFocusedIndex(null);
                              onDeleteCard(entry);
                            }}
                          />
                        }
                        label={gt`Delete stashed prompt`}
                      >
                        <XIcon aria-hidden="true" />
                      </SharedTooltipTrigger>
                    </div>
                  ) : presentation.imageCount > 0 || presentation.fileCount > 0 ? (
                    <div
                      aria-hidden="true"
                      className="pointer-events-none flex shrink-0 items-center gap-1.5 pt-0.5 text-2xs text-muted-foreground/80 tabular-nums"
                    >
                      {presentation.imageCount > 0 ? (
                        <span className="inline-flex items-center gap-0.5">
                          <ImageIcon className="size-3" />
                          {presentation.imageCount}
                        </span>
                      ) : null}
                      {presentation.fileCount > 0 ? (
                        <span className="inline-flex items-center gap-0.5">
                          <FileIcon className="size-3" />
                          {presentation.fileCount}
                        </span>
                      ) : null}
                    </div>
                  ) : null}
                </div>

                {/* Compact attachment thumbnails revealed only in the active pulled-up preview */}
                {layout.isActive && hasThumbnailRow ? (
                  <div
                    data-stash-card-attachments="true"
                    className="pointer-events-none mt-1 flex min-w-0 items-center gap-1.5"
                  >
                    {entry.attachments.length > 0 ? (
                      <span className="flex shrink-0 items-center gap-1">
                        {entry.attachments.slice(0, 3).map((attachment) => (
                          <img
                            key={attachment.id}
                            src={attachment.dataUrl}
                            alt=""
                            aria-hidden="true"
                            className="size-5 rounded-md border border-border/70 object-cover"
                          />
                        ))}
                        {entry.attachments.length > 3 ? (
                          <span className="text-2xs text-muted-foreground tabular-nums">
                            <T>
                              +<Var>{entry.attachments.length - 3}</Var>
                            </T>
                          </span>
                        ) : null}
                      </span>
                    ) : null}
                    {presentation.fileCount > 0 ? (
                      <span className="inline-flex shrink-0 items-center gap-1 text-2xs text-muted-foreground tabular-nums">
                        <FileIcon aria-hidden="true" className="size-3" />
                        {gt`${plural(
                          { count: presentation.fileCount },
                          {
                            one: part`${{ count: presentation.fileCount }} file`,
                            other: part`${{ count: presentation.fileCount }} files`,
                          },
                        )}`}
                      </span>
                    ) : null}
                    {presentation.pendingImageCount > 0 ? (
                      <span className="truncate text-2xs text-muted-foreground">
                        {gt`${plural(
                          { count: presentation.pendingImageCount },
                          {
                            one: part`saving ${{ count: presentation.pendingImageCount }} image…`,
                            other: part`saving ${{ count: presentation.pendingImageCount }} images…`,
                          },
                        )}`}
                      </span>
                    ) : presentation.missingImageCount > 0 ? (
                      <span className="truncate text-2xs text-warning-foreground">
                        {gt`${plural(
                          { count: presentation.missingImageCount },
                          {
                            one: part`${{ count: presentation.missingImageCount }} image dropped`,
                            other: part`${{ count: presentation.missingImageCount }} images dropped`,
                          },
                        )}`}
                      </span>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
});
