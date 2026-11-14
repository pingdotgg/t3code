import { useAtomValue } from "@effect/atom-react";
import { composerModelMentionsToPlainText } from "@t3tools/client-runtime/composer-model-mentions";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { graphemePrefix } from "@t3tools/shared/graphemes";
import { mSource, msg, T, useGT, useMessages, Var, plural, part } from "gt-react";
import { BookmarkIcon, FileIcon, FileTextIcon } from "lucide-react";
import { memo, useEffect, useEffectEvent, useRef, useState, type RefObject } from "react";
import { assistantCitationsToPlainText } from "@t2code/shared/assistantCitations";
import { replaceComposerContextReferences } from "@t2code/shared/composerContextReferences";
import { composerFileLinksToPlainText } from "@t2code/shared/composerInlineTokens";

import { RelativeTime } from "../RelativeTime";
import type { MessageResolver } from "~/i18n/messages";
import { isElementOfAnyWindow, useOwnerWindow } from "~/lib/ownerWindow";
import { cn } from "~/lib/utils";
import { markdownProseDirection, type TextDirection } from "~/textDirection";
import { type PromptStashEntry } from "../../promptStashStore";
import { ComposerBanner } from "./ComposerBanner";
import { modelMentionKey, modelMentionKeysAtom } from "./ModelMentionChip";

const SNIPPET_MAX_CHARS = 90;
const COMPOSER_TEXTBOX_SELECTOR = 'textarea, [role="textbox"]';
const NO_MODEL_KEYS: ReadonlySet<string> = new Set();

// The drawer portals out of its composer, so DOM ancestry cannot name the form it serves.
const drawerForms = new WeakMap<Element, RefObject<HTMLFormElement | null>>();

/** Whether an open stash drawer closes on Escape pressed at this target. */
export function stashDrawerTakesEscape(drawer: Element, target: Element) {
  return (
    target === target.ownerDocument.body ||
    !!target.closest('[data-prompt-stash-badge="true"]') ||
    drawer.contains(target) ||
    !!drawerForms.get(drawer)?.current?.contains(target)
  );
}

// A stash action can close the menu before the held key stops repeating.
function suppressHeldKey(key: "Backspace" | "Enter", composerForm: HTMLFormElement | null) {
  const view = composerForm?.ownerDocument.defaultView;
  if (!view || !composerForm) return;
  const heldKey = new AbortController();
  const capture = { capture: true, signal: heldKey.signal };
  const onKey = (event: KeyboardEvent) => {
    if (event.key !== key) return;
    // A fresh press also clears the listener if the browser missed the keyup.
    if (event.type === "keyup" || !event.repeat) {
      heldKey.abort();
      return;
    }
    if (!isElementOfAnyWindow(event.target) || !composerForm.contains(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
  };
  view.addEventListener("keydown", onKey, capture);
  view.addEventListener("keyup", onKey, capture);
  view.addEventListener("blur", () => heldKey.abort(), { signal: heldKey.signal });
}

function missingImageCount(entry: PromptStashEntry): number {
  return entry.droppedImageNames.length + (entry.unreadableImageNames?.length ?? 0);
}

/**
 * The row shows a prompt on one line, but its direction is read before the line breaks go:
 * a tilde fence is only a fence at the start of a line.
 */
export function stashEntrySnippet(
  entry: PromptStashEntry,
  resolve: MessageResolver = mSource,
  modelKeys: ReadonlySet<string> = NO_MODEL_KEYS,
): { readonly text: string; readonly direction: TextDirection | undefined } {
  // Only a model the composer draws as a chip reads as its slug, as in the thread's title.
  const lines = assistantCitationsToPlainText(
    composerModelMentionsToPlainText(
      composerFileLinksToPlainText(
        replaceComposerContextReferences(entry.prompt, (reference) => reference.label),
      ),
      (_source, { instanceId, model }) =>
        modelKeys.has(modelMentionKey(instanceId, model)) ? model : undefined,
    ),
  )
    .trim()
    .replace(/\s+/g, (space) => (/[\r\n]/.test(space) ? "\n" : " "));
  if (lines.length > 0) {
    const trimmed = lines.replaceAll("\n", " ");
    if (trimmed.length <= SNIPPET_MAX_CHARS) {
      return { text: trimmed, direction: markdownProseDirection(lines, { flatten: true }) };
    }
    const end = graphemePrefix(trimmed, SNIPPET_MAX_CHARS).length;
    return {
      text: `${trimmed.slice(0, end).trimEnd()}…`,
      direction: markdownProseDirection(lines.slice(0, end), { flatten: true }),
    };
  }
  const text = stashAttachmentSummary(entry, resolve);
  return { text, direction: markdownProseDirection(text) };
}

function stashAttachmentSummary(entry: PromptStashEntry, resolve: MessageResolver): string {
  const imageCount =
    entry.attachments.length + missingImageCount(entry) + (entry.pendingImageCount ?? 0);
  const fileCount = (entry.files?.length ?? 0) +
    (entry.recovery?.queuedEdit?.attachments.filter((attachment) => attachment.type === "file").length ?? 0);
  const attachmentCount = imageCount + fileCount;
  if (attachmentCount === 0) {
    return resolve(msg("(empty)"));
  }
  if (imageCount > 0 && fileCount > 0) {
    return resolve(
      msg`${plural(
        { count: attachmentCount },
        {
          one: part`(${{ count: attachmentCount }} attachment)`,
          other: part`(${{ count: attachmentCount }} attachments)`,
        },
      )}`,
    );
  }
  return fileCount > 0
    ? resolve(
        msg`${plural(
          { count: attachmentCount },
          {
            one: part`(${{ count: attachmentCount }} file)`,
            other: part`(${{ count: attachmentCount }} files)`,
          },
        )}`,
      )
    : resolve(
        msg`${plural(
          { count: attachmentCount },
          {
            one: part`(${{ count: attachmentCount }} image)`,
            other: part`(${{ count: attachmentCount }} images)`,
          },
        )}`,
      );
}

/** Window capture gives the open menu priority over composer key handlers. */
export const ComposerStashMenu = memo(function ComposerStashMenu(props: {
  environmentId?: EnvironmentId | null;
  entries: ReadonlyArray<PromptStashEntry>;
  stashShortcutLabel: string | null;
  composerFormRef: RefObject<HTMLFormElement | null>;
  onRestore: (entry: PromptStashEntry) => void;
  onDelete: (entry: PromptStashEntry) => void;
  onClose: () => void;
}) {
  const { entries, stashShortcutLabel, composerFormRef, onRestore, onDelete, onClose } = props;
  const modelKeys = useAtomValue(modelMentionKeysAtom(props.environmentId ?? ""));
  const view = useOwnerWindow();
  const gt = useGT();
  const m = useMessages();
  const [highlightedId, setHighlightedId] = useState<string | null>(entries[0]?.id ?? null);

  const highlightedEntry = entries.find((entry) => entry.id === highlightedId) ?? entries[0];
  const drawerRef = useRef<HTMLDivElement>(null);
  const focusBeforeOpenRef = useRef<HTMLElement | null>(null);

  // Both listeners read entries, highlight and callbacks at event time, so they subscribe
  // once for the menu's lifetime instead of on every highlight change.
  const closeOnOutsidePointer = useEffectEvent((event: PointerEvent) => {
    const drawer = drawerRef.current;
    if (
      (drawer && event.composedPath().includes(drawer)) ||
      (isElementOfAnyWindow(event.target) &&
        event.target.closest('[data-prompt-stash-badge="true"]'))
    ) {
      return;
    }
    onClose();
  });

  const handleKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.isComposing || event.keyCode === 229) return;
    const drawer = drawerRef.current;
    if (!drawer) return;
    const target = event.target;
    if (!isElementOfAnyWindow(target)) return;
    // Escape from any composer control (such as Stop voice input) closes the drawer, because
    // dictation leaves Escape to it; other keys stay with the composer's buttons.
    if (event.key === "Escape") {
      if (!stashDrawerTakesEscape(drawer, target)) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
      const focusBeforeOpen = focusBeforeOpenRef.current;
      if (focusBeforeOpen?.isConnected) focusBeforeOpen.focus({ preventScroll: true });
      return;
    }
    if (
      target !== view.document.body &&
      !target.closest('[data-prompt-stash-badge="true"]') &&
      !drawer.contains(target) &&
      !composerFormRef.current?.querySelector(COMPOSER_TEXTBOX_SELECTOR)?.contains(target)
    ) {
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (entries.length === 0) return;
      if (event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return;
      event.preventDefault();
      event.stopPropagation();
      const currentIndex = entries.findIndex((entry) => entry.id === highlightedEntry?.id);
      const offset = event.key === "ArrowDown" ? 1 : -1;
      const normalizedIndex = currentIndex >= 0 ? currentIndex : offset === 1 ? -1 : 0;
      const nextIndex = (normalizedIndex + offset + entries.length) % entries.length;
      setHighlightedId(entries[nextIndex]?.id ?? null);
      const nextButton =
        drawer.querySelectorAll<HTMLButtonElement>("[data-stash-restore]")[nextIndex];
      nextButton?.scrollIntoView({ block: "nearest" });
      if (drawer.contains(view.document.activeElement)) {
        nextButton?.focus({ preventScroll: true });
      }
      return;
    }
    if (event.key === "Enter") {
      if (event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) {
        // A focused restore button would otherwise fire its native click.
        if (drawer.contains(target) && target.closest("[data-stash-restore]")) {
          event.preventDefault();
        }
        return;
      }
      // Enter on a restore button follows the highlight, which can move without focus.
      if (
        drawer.contains(target) &&
        target.closest("button[aria-label]:not([data-stash-restore])")
      ) {
        return;
      }
      if (!highlightedEntry) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      suppressHeldKey("Enter", composerFormRef.current);
      onRestore(highlightedEntry);
      return;
    }
    if (
      event.key === "Backspace" &&
      (event.metaKey || event.ctrlKey) &&
      !event.shiftKey &&
      !event.altKey
    ) {
      if (!highlightedEntry) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      suppressHeldKey("Backspace", composerFormRef.current);
      onDelete(highlightedEntry);
    }
  });

  const focusOnOpen = useEffectEvent(() => {
    const drawer = drawerRef.current;
    const active = view.document.activeElement as HTMLElement | null;
    if (!drawer || !active || active === view.document.body || drawer.contains(active)) return;
    // StrictMode replays this effect after focus has moved, so keep the first opener.
    if (typeof active.focus === "function" && !focusBeforeOpenRef.current) {
      focusBeforeOpenRef.current = active;
    }
    if (active.closest('[data-prompt-stash-badge="true"], [role="dialog"], [role="alertdialog"]')) {
      return;
    }
    const textbox = composerFormRef.current?.querySelector<HTMLElement>(COMPOSER_TEXTBOX_SELECTOR);
    if (textbox?.contains(active)) return;
    const disabledSelector =
      ':disabled, [aria-disabled="true"], [aria-readonly="true"], [contenteditable="false"]';
    if (textbox && !textbox.matches(disabledSelector)) textbox.focus({ preventScroll: true });
    if (!textbox?.contains(view.document.activeElement)) drawer.focus({ preventScroll: true });
  });

  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- registers the drawer's form, moves initial focus when opened from outside the composer and subscribes capture-phase listeners
  useEffect(() => {
    const drawer = drawerRef.current;
    if (drawer) drawerForms.set(drawer, composerFormRef);
    focusOnOpen();
    const onPointerDown = (event: PointerEvent) => closeOnOutsidePointer(event);
    const onKeyDown = (event: KeyboardEvent) => handleKeyDown(event);
    view.document.addEventListener("pointerdown", onPointerDown, true);
    view.addEventListener("keydown", onKeyDown, true);
    return () => {
      view.document.removeEventListener("pointerdown", onPointerDown, true);
      view.removeEventListener("keydown", onKeyDown, true);
    };
  }, [view]);

  return (
    <ComposerBanner.Root
      ref={drawerRef}
      tabIndex={-1}
      className="flex min-h-0 flex-col focus:outline-none after:shrink-0"
      data-composer-stash-drawer="true"
    >
      <ComposerBanner.Row
        render={<button type="button" />}
        aria-label={gt`Close stash`}
        aria-expanded="true"
        onPointerDown={(event) => event.preventDefault()}
        onClick={onClose}
      >
        <ComposerBanner.Icon>
          <BookmarkIcon />
        </ComposerBanner.Icon>
        <ComposerBanner.Content className="text-muted-foreground">
          {gt({ context: "noun, saved prompts set aside for later" })`Stash`}
        </ComposerBanner.Content>
        <ComposerBanner.Actions>
          <ComposerBanner.Count>{entries.length}</ComposerBanner.Count>
          <ComposerBanner.ToggleIcon expanded />
        </ComposerBanner.Actions>
      </ComposerBanner.Row>
      <ComposerBanner.Scroll className="flex flex-col">
        <ComposerBanner.Children render={<ul role="list" />} aria-label={gt`Stashed prompts`}>
          {entries.length === 0 ? (
            <ComposerBanner.Row render={<li />}>
              <ComposerBanner.Icon />
              <ComposerBanner.Content className="text-muted-foreground">
                <T>Nothing stashed yet.</T>
                {stashShortcutLabel ? (
                  <>
                    {" "}
                    <T>
                      Press <Var>{stashShortcutLabel}</Var> with a prompt in the composer to stash
                      it.
                    </T>
                  </>
                ) : null}
              </ComposerBanner.Content>
            </ComposerBanner.Row>
          ) : (
            entries.map((entry) => {
              const { text: snippet, direction } = stashEntrySnippet(entry, m, modelKeys);
              return (
                <ComposerBanner.Row
                  render={<li />}
                  key={entry.id}
                  data-stash-entry={entry.id}
                  data-highlighted={highlightedEntry?.id === entry.id || undefined}
                  className={cn(
                    "relative rounded-sm",
                    highlightedEntry?.id === entry.id &&
                      "bg-accent text-accent-foreground forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2",
                  )}
                  onMouseMove={() => {
                    if (highlightedId !== entry.id) setHighlightedId(entry.id);
                  }}
                  onFocus={() => setHighlightedId(entry.id)}
                >
                  <ComposerBanner.Icon>
                    <FileTextIcon />
                  </ComposerBanner.Icon>
                  <ComposerBanner.Content>
                    <button
                      type="button"
                      className="min-w-0 flex-1 cursor-pointer truncate text-start text-foreground/80 outline-none before:absolute before:inset-0 before:rounded-sm focus-visible:before:ring-2 focus-visible:before:ring-inset focus-visible:before:ring-ring"
                      data-stash-restore={entry.id}
                      dir={direction}
                      aria-label={gt`Restore stashed prompt: ${{ snippet }}`}
                      onPointerDown={(event) => event.preventDefault()}
                      onClick={() => onRestore(entry)}
                    >
                      {snippet}
                    </button>
                  </ComposerBanner.Content>
                  <ComposerBanner.Actions>
                    {entry.recovery?.queuedEdit ? (
                      <span className="text-xs text-muted-foreground">
                        Queued edit recovery
                        {entry.recovery.queuedEdit.saveOutcome === "uncertain"
                          ? " · earlier save uncertain"
                          : ""}
                      </span>
                    ) : null}
                    {entry.recovery?.fanout ? (
                      <span className="shrink-0 text-muted-foreground">
                        {
                          entry.recovery.fanout.attempts.filter(
                            (attempt) => attempt.outcome === "accepted",
                          ).length
                        }{" "}
                        accepted ·{" "}
                        {
                          entry.recovery.fanout.attempts.filter(
                            (attempt) => attempt.outcome === "uncertain",
                          ).length
                        }{" "}
                        uncertain ·{" "}
                        {
                          entry.recovery.fanout.attempts.filter(
                            (attempt) =>
                              attempt.outcome === "failed" || attempt.outcome === "not-sent",
                          ).length
                        }{" "}
                        retryable
                      </span>
                    ) : null}
                    {entry.pendingImageCount ? (
                      <span className="shrink-0 text-muted-foreground">
                        {gt`${plural(
                          { count: entry.pendingImageCount },
                          {
                            one: part`saving ${{ count: entry.pendingImageCount }} image…`,
                            other: part`saving ${{ count: entry.pendingImageCount }} images…`,
                          },
                        )}`}
                      </span>
                    ) : missingImageCount(entry) > 0 ? (
                      <span className="shrink-0 text-warning-foreground">
                        {gt`${plural(
                          { count: missingImageCount(entry) },
                          {
                            one: part`${{ count: missingImageCount(entry) }} image dropped`,
                            other: part`${{ count: missingImageCount(entry) }} images dropped`,
                          },
                        )}`}
                      </span>
                    ) : null}
                    {entry.attachments.length > 0 ? (
                      <span className="flex shrink-0 items-center -space-x-1.5">
                        {entry.attachments.slice(0, 3).map((attachment) => (
                          <img
                            key={attachment.id}
                            src={attachment.dataUrl}
                            alt=""
                            aria-hidden="true"
                            className="size-4 rounded border border-border/70 object-cover"
                          />
                        ))}
                      </span>
                    ) : null}
                    {(entry.files?.length ?? 0) > 0 ? (
                      <span className="flex shrink-0 items-center gap-1 text-muted-foreground">
                        <FileIcon className="size-3" aria-hidden />
                        {entry.files!.length}
                      </span>
                    ) : null}
                    <time
                      dateTime={entry.createdAt}
                      className="shrink-0 text-muted-foreground tabular-nums max-sm:hidden"
                    >
                      <RelativeTime timestamp={entry.createdAt} />
                    </time>
                    <ComposerBanner.Dismiss
                      className="z-10"
                      aria-label={gt`Delete stashed prompt`}
                      onPointerDown={(event) => event.preventDefault()}
                      onClick={() => onDelete(entry)}
                    />
                  </ComposerBanner.Actions>
                </ComposerBanner.Row>
              );
            })
          )}
        </ComposerBanner.Children>
      </ComposerBanner.Scroll>
    </ComposerBanner.Root>
  );
});
