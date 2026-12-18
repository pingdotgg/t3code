import { useAtomValue } from "@effect/atom-react";
import {
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  MessageId,
  type AssistantCitation,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { BookmarkIcon, CheckIcon, PenLineIcon, QuoteIcon, StarIcon, XIcon } from "lucide-react";
import {
  use,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { resolveShortcutCommand, type ShortcutMatchContext } from "~/keybindings";
import {
  citationSourceKindLabel,
  withAssistantCitationComment,
} from "@t3tools/shared/assistantCitations";
import {
  captureAssistantTextSelection,
  findAssistantCitationSourceAnchor,
  type AssistantCitationSourceAnchor,
} from "~/lib/assistantTextSelection";
import { isEditableFocused } from "~/lib/editableFocus";
import {
  isSelectionRectVisible,
  observeSelectionActions,
  resolveSelectionToolbarMaxWidth,
  resolveSelectionToolbarPosition,
} from "~/lib/selectionActions";
import {
  completeSelectionQuery,
  findSelectionQuote,
  matchSelectionQuotes,
  normalizeSelectionBookmark,
  recordSelectionQuote,
  SELECTION_BOOKMARK_MAX_LENGTH,
  SELECTION_QUOTE_VISIBLE_MATCHES,
  selectionQuoteCitationKey,
  selectionQuoteLabel,
  SELECTION_QUOTE_ATTACHMENT_EVENT,
  setSelectionQuoteBookmark,
  setSelectionQuoteComment,
  toggleSelectionQuoteFavorite,
  useSelectionQuoteStore,
  type SelectionQuoteAttachment,
  type SelectionQuoteMatch,
} from "~/lib/selectionQuotes";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { TextFieldSpeechControls, useTextFieldSpeech } from "~/speech/useTextFieldSpeech";
import { Button } from "../ui/button";
import { usePortalContainer } from "../ui/portal-container";
import { BackgroundThreadContext, HiddenThreadContext } from "./backgroundThread";

type BookmarkEditorState = { readonly citation: AssistantCitation; readonly value: string };

export function AssistantSelectionToolbar({
  viewport,
  isWorking,
  threadRef,
  onCite,
  getShortcutContext,
  onSendCitation,
  onSideChatCitation,
  onSendSideChatCitation,
  onQuoteImage,
}: {
  viewport: HTMLElement | null;
  isWorking: boolean;
  threadRef: ScopedThreadRef;
  onCite?: (citation: AssistantCitation, sourceAnchor?: AssistantCitationSourceAnchor) => boolean;
  getShortcutContext?: ((target?: EventTarget | null) => ShortcutMatchContext) | undefined;
  /** Cites, then sends the composer turn (Alt). Ctrl stays with the composer's steer/queue. */
  onSendCitation?: (
    citation: AssistantCitation,
    sourceAnchor?: AssistantCitationSourceAnchor,
  ) => boolean;
  /** Opens a side chat whose unsent draft cites the selection (Shift). */
  onSideChatCitation?: (citation: AssistantCitation) => boolean;
  /** Sends the citation in a side chat right away (Alt+Shift). */
  onSendSideChatCitation?: (citation: AssistantCitation) => boolean;
  /** Puts a quoted image into the composer as a draft attachment, so its edit tools apply. */
  onQuoteImage?: (image: { readonly name: string; readonly url: string }) => void;
}) {
  const [selection, setSelection] = useState<{
    citation: AssistantCitation;
    attachment?: { readonly name: string; readonly url: string };
    placement: Pick<
      Parameters<typeof resolveSelectionToolbarPosition>[0],
      "bounds" | "selection" | "anchorLeft"
    >;
    sourceAnchor: AssistantCitationSourceAnchor;
  } | null>(null);
  const [query, setQuery] = useState("");
  const [highlighted, setHighlighted] = useState(0);
  const [bookmarkEditor, setBookmarkEditor] = useState<BookmarkEditorState | null>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const citeButtonRef = useRef<HTMLButtonElement>(null);
  const actionsRef = useRef<ReturnType<typeof observeSelectionActions> | null>(null);
  const selectionKeyRef = useRef<string | null>(null);
  const backgroundThread = use(BackgroundThreadContext);
  const hiddenThread = use(HiddenThreadContext);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const gt = useGT();
  const view = useOwnerWindow();
  const portalContainer = usePortalContainer();
  const { entries, setEntries } = useSelectionQuoteStore();
  const matches = matchSelectionQuotes(entries, query);
  const listOpen = query.trim().length > 0;
  const activeMatch = listOpen ? (matches[highlighted] ?? null) : null;
  const bookmarks = entries.filter((entry) => entry.bookmark);
  const speech = useTextFieldSpeech({
    environmentId: threadRef.environmentId,
    ownerKey: selection ? selectionQuoteCitationKey(selection.citation) : "selection-quote",
    text: query,
    textareaRef: fieldRef,
    onTextChange: (text) => {
      setQuery(text);
      setHighlighted(0);
    },
  });

  const handleKeyDown = useEffectEvent((event: KeyboardEvent) => {
    const toolbar = toolbarRef.current;
    if (!toolbar || event.isComposing || event.defaultPrevented) return;
    const citeButton = citeButtonRef.current;
    if (citeButton && !citeButton.disabled) {
      const context = getShortcutContext?.(event.target) ?? {
        editableFocus: isEditableFocused(event.target),
      };
      if (
        resolveShortcutCommand(event, keybindings, { context }) === "chat.citeSelection" &&
        // Screen readers can select reply text while focus stays in the composer.
        (!context.editableFocus ||
          (viewport !== null && captureAssistantTextSelection(viewport, view.getSelection())))
      ) {
        event.preventDefault();
        event.stopPropagation();
        citeButton.click();
        return;
      }
    }
    if (
      backgroundThread ||
      toolbar.contains(event.target as Node) ||
      event.key !== "Tab" ||
      event.shiftKey ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey
    ) {
      return;
    }
    const action = toolbar.querySelector<HTMLButtonElement>("button:enabled");
    if (!action) return;
    event.preventDefault();
    event.stopPropagation();
    action.focus({ preventScroll: true });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the toolbar DOM node and places it beside the selection before paint; its size follows the actions shown
  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar || !selection) return;
    const viewport = { width: view.innerWidth, height: view.innerHeight };
    // Set before measuring: a narrow timeline wraps the actions, which changes the height, and
    // an earlier position near the right edge would wrap them sooner.
    toolbar.style.left = "0px";
    toolbar.style.maxWidth = `${resolveSelectionToolbarMaxWidth({ bounds: selection.placement.bounds, viewport })}px`;
    const position = resolveSelectionToolbarPosition({
      ...selection.placement,
      size: { width: toolbar.offsetWidth, height: toolbar.offsetHeight },
      viewport,
    });
    toolbar.style.left = `${position.x}px`;
    toolbar.style.top = `${position.y}px`;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the working row can move the selection without a scroll or selectionchange
  useEffect(() => {
    if (!isWorking && toolbarRef.current) actionsRef.current?.selectionChanged();
  }, [isWorking]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to document selectionchange and keydown to track text selections in the viewport
  useEffect(() => {
    if (!viewport) return;
    const clear = () => {
      setSelection(null);
      setQuery("");
      setHighlighted(0);
      setBookmarkEditor(null);
    };
    const update = () => {
      const nativeSelection = view.getSelection();
      const captured = captureAssistantTextSelection(viewport, nativeSelection);
      const messageId = captured?.source.dataset.assistantCitationSource;
      if (!captured || !messageId) {
        clear();
        return;
      }
      const rect = captured.range.getBoundingClientRect();
      const viewportRect = viewport.getBoundingClientRect();
      if (!isSelectionRectVisible(rect, [viewportRect])) {
        clear();
        return;
      }
      // A selection can cross blocks with different clipping ancestors.
      const common = captured.range.commonAncestorContainer;
      const walker = view.document.createTreeWalker(common, NodeFilter.SHOW_TEXT);
      let node = common.nodeType === Node.TEXT_NODE ? common : walker.nextNode();
      let visible = false;
      for (; node && !visible; node = walker.nextNode()) {
        if (!captured.range.intersectsNode(node)) continue;
        if (node.parentElement && getComputedStyle(node.parentElement).userSelect === "none")
          continue;
        const fragment = view.document.createRange();
        fragment.selectNodeContents(node);
        if (node === captured.range.startContainer) {
          fragment.setStart(node, captured.range.startOffset);
        }
        if (node === captured.range.endContainer) {
          fragment.setEnd(node, captured.range.endOffset);
        }
        if (!fragment.toString().trim()) continue;
        const lines = Array.from(fragment.getClientRects());
        if (!lines.some((line) => isSelectionRectVisible(line, [viewportRect]))) continue;
        const clips: Pick<DOMRect, "left" | "right" | "top" | "bottom">[] = [viewportRect];
        for (
          let element = node.parentElement;
          element && element !== viewport;
          element = element.parentElement
        ) {
          const style = getComputedStyle(element);
          const clipX = style.overflowX !== "visible";
          const clipY = style.overflowY !== "visible";
          if (!clipX && !clipY) continue;
          const bounds = element.getBoundingClientRect();
          const left = bounds.left + element.clientLeft;
          const top = bounds.top + element.clientTop;
          clips.push({
            left: clipX ? left : -Infinity,
            right: clipX ? left + element.clientWidth : Infinity,
            top: clipY ? top : -Infinity,
            bottom: clipY ? top + element.clientHeight : Infinity,
          });
        }
        visible = lines.some((line) => isSelectionRectVisible(line, clips));
      }
      if (!visible) {
        clear();
        return;
      }
      // A new selection starts a new query; the same selection updated (scroll, typing) keeps it.
      const selectionKey = `${messageId}:${captured.selector.start}:${captured.selector.end}:${captured.selector.text.length}`;
      if (selectionKeyRef.current !== selectionKey) {
        selectionKeyRef.current = selectionKey;
        setQuery("");
        setHighlighted(0);
        setBookmarkEditor(null);
      }
      setSelection({
        sourceAnchor: { source: captured.source, range: captured.range, viewport },
        citation: {
          version: 1,
          ...threadRef,
          messageId: MessageId.make(messageId),
          ...captured.selector,
          ...(captured.sourceKind !== "assistant" ? { sourceKind: captured.sourceKind } : {}),
        },
        placement: {
          bounds: viewportRect,
          selection: rect,
          // The message's own edge, so every selection in it shows the actions in one column.
          anchorLeft: captured.source.getBoundingClientRect().left,
        },
      });
    };
    const actions = observeSelectionActions({
      element: viewport,
      getActionElement: () => toolbarRef.current,
      restoreAfterScroll: true,
      immediateMultiClick: true,
      onSelection: update,
      onDismiss: clear,
    });
    actionsRef.current = actions;
    // Cite belongs to whichever visible timeline owns the selection; Tab stays foreground-only.
    if (!hiddenThread) view.document.addEventListener("keydown", handleKeyDown, true);
    view.document.addEventListener("selectionchange", actions.selectionChanged);
    return () => {
      view.document.removeEventListener("keydown", handleKeyDown, true);
      view.document.removeEventListener("selectionchange", actions.selectionChanged);
      actions.dispose();
      actionsRef.current = null;
    };
  }, [hiddenThread, threadRef, view, viewport]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens for quote buttons on images and files, which open the menu without a text selection
  useEffect(() => {
    if (!viewport) return;
    const onQuoteAttachment = (event: Event) => {
      const detail = (event as CustomEvent<SelectionQuoteAttachment>).detail;
      const messageSource = detail.element.closest<HTMLElement>("[data-assistant-citation-source]");
      const messageId = messageSource?.dataset.assistantCitationSource;
      if (!messageSource || !messageId || !viewport.contains(messageSource)) return;
      const kind = messageSource.dataset.assistantCitationSourceKind;
      const name = detail.name.trim() || "attachment";
      const range = view.document.createRange();
      range.selectNode(detail.element);
      selectionKeyRef.current = null;
      setQuery("");
      setHighlighted(0);
      setBookmarkEditor(null);
      setSelection({
        sourceAnchor: { source: messageSource, range, viewport },
        citation: {
          version: 1,
          ...threadRef,
          messageId: MessageId.make(messageId),
          text: name,
          start: 0,
          end: name.length,
          prefix: "",
          suffix: "",
          ...(kind === "user" || kind === "error" ? { sourceKind: kind } : {}),
        },
        ...(detail.url ? { attachment: { name, url: detail.url } } : {}),
        placement: {
          bounds: viewport.getBoundingClientRect(),
          selection: detail.element.getBoundingClientRect(),
          anchorLeft: messageSource.getBoundingClientRect().left,
        },
      });
    };
    view.document.addEventListener(SELECTION_QUOTE_ATTACHMENT_EVENT, onQuoteAttachment);
    return () =>
      view.document.removeEventListener(SELECTION_QUOTE_ATTACHMENT_EVENT, onQuoteAttachment);
  }, [threadRef, view, viewport]);

  const dismiss = () => {
    actionsRef.current?.cancel();
    setSelection(null);
    setQuery("");
    setHighlighted(0);
    setBookmarkEditor(null);
  };

  if (!selection) return null;
  const tooLong = selection.citation.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH;
  const targetCitation = activeMatch?.entry.citation ?? selection.citation;
  const targetEntry = findSelectionQuote(entries, targetCitation);
  const citeDisabled = tooLong && !activeMatch;

  const citeWithModifiers = (modifiers: {
    readonly altKey: boolean;
    readonly shiftKey: boolean;
  }) => {
    const alt = modifiers.altKey;
    const shift = modifiers.shiftKey;
    const citation = activeMatch
      ? activeMatch.entry.citation
      : withAssistantCitationComment(selection.citation, query);
    if (citation.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH) return;
    const anchor = activeMatch
      ? (findAssistantCitationSourceAnchor(view.document, citation) ?? undefined)
      : selection.attachment
        ? undefined
        : selection.sourceAnchor;
    // The image goes into the composer draft first so its edit tools apply to it.
    if (!shift && selection.attachment && onQuoteImage) {
      onQuoteImage(selection.attachment);
    }
    const done =
      alt && shift
        ? (onSendSideChatCitation?.(citation) ?? false)
        : shift
          ? (onSideChatCitation?.(citation) ?? false)
          : alt
            ? (onSendCitation?.(citation, anchor) ?? false)
            : (onCite?.(citation, anchor) ?? false);
    if (!done) return;
    setEntries(recordSelectionQuote(entries, citation, Date.now()));
    view.getSelection()?.removeAllRanges();
    dismiss();
  };

  const complete = () => {
    const completed = completeSelectionQuery(query, matches);
    if (completed !== null) {
      setQuery(completed);
      setHighlighted(0);
    } else if (matches.length > 1) {
      setHighlighted((index) => (index + 1) % matches.length);
    }
  };

  const change = () => {
    if (!activeMatch) return;
    setEntries(setSelectionQuoteComment(entries, activeMatch.entry.citation, query, Date.now()));
  };

  const toggleFavorite = () =>
    setEntries(toggleSelectionQuoteFavorite(entries, targetCitation, Date.now()));

  const openBookmarkEditor = () =>
    setBookmarkEditor({ citation: targetCitation, value: targetEntry?.bookmark ?? "" });
  const saveBookmark = () => {
    if (!bookmarkEditor) return;
    const bookmark = normalizeSelectionBookmark(bookmarkEditor.value);
    if (!bookmark) return;
    setEntries(setSelectionQuoteBookmark(entries, bookmarkEditor.citation, bookmark, Date.now()));
    setBookmarkEditor(null);
  };
  const removeBookmark = () => {
    if (!bookmarkEditor) return;
    setEntries(setSelectionQuoteBookmark(entries, bookmarkEditor.citation, undefined, Date.now()));
    setBookmarkEditor(null);
  };

  return createPortal(
    <div
      ref={toolbarRef}
      role="toolbar"
      aria-label={gt`Selection actions`}
      className="fixed z-50 flex max-w-[calc(100vw-1rem)] flex-col gap-1 rounded-lg border border-border bg-popover p-1.5 text-popover-foreground shadow-lg"
      onPointerDown={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
        event.preventDefault();
        if (bookmarkEditor) setBookmarkEditor(null);
        else dismiss();
      }}
    >
      <textarea
        ref={fieldRef}
        autoFocus
        rows={1}
        value={query}
        aria-label={gt`Quote text or search saved quotes`}
        aria-description={gt`Enter cites; Alt sends; Shift opens a side chat; Alt+Shift sends the side chat. Tab completes.`}
        placeholder={gt`Quote, or type to search saved quotes...`}
        onChange={(event) => {
          setQuery(event.currentTarget.value);
          setHighlighted(0);
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          // Until something is typed, Ctrl/Cmd+C copies what was selected in the chat, not the
          // empty field; afterwards it copies the field like any text input.
          if (
            (event.ctrlKey || event.metaKey) &&
            !event.altKey &&
            !event.shiftKey &&
            event.key.toLowerCase() === "c" &&
            query === ""
          ) {
            const copied = view.getSelection()?.toString() ?? "";
            if (copied) {
              event.preventDefault();
              void navigator.clipboard?.writeText(copied).catch(() => {});
              return;
            }
          }
          if (event.key === "Tab") {
            event.preventDefault();
            complete();
          } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            if (matches.length === 0) return;
            event.preventDefault();
            const step = event.key === "ArrowDown" ? 1 : -1;
            setHighlighted((index) => (index + step + matches.length) % matches.length);
          } else if (event.key === "Enter") {
            event.preventDefault();
            citeWithModifiers(event);
          } else if (event.key === "Escape") {
            event.preventDefault();
            if (bookmarkEditor) setBookmarkEditor(null);
            else dismiss();
          }
        }}
        className="field-sizing-content block max-h-40 min-h-8 w-full resize-none rounded-md bg-transparent px-1.5 py-1 text-sm outline-none placeholder:text-muted-foreground"
      />
      {bookmarks.length > 0 ? (
        <div
          aria-label={gt`Bookmarks`}
          className="flex flex-wrap items-center gap-0.5 border-t border-border pt-1"
        >
          {bookmarks.map((entry) => {
            const label = selectionQuoteLabel(entry);
            const match = matchSelectionQuotes([entry], query)[0];
            return (
              <Button
                key={entry.id}
                type="button"
                size="xs"
                variant="ghost"
                title={gt`Use bookmarked quote: ${{ label }}`}
                onClick={() => {
                  setQuery(label);
                  setHighlighted(0);
                }}
              >
                <span aria-hidden="true">{entry.bookmark}</span>
                <HighlightedLabel label={label} ranges={match?.ranges ?? []} />
              </Button>
            );
          })}
        </div>
      ) : null}
      {listOpen ? (
        matches.length > 0 ? (
          <ul
            aria-label={gt`Matching quotes`}
            className="overflow-y-auto rounded-md border border-border/60"
            style={{ maxHeight: SELECTION_QUOTE_VISIBLE_MATCHES * 32 }}
          >
            {matches.map((match, index) => {
              const label = selectionQuoteLabel(match.entry);
              const kind = citationSourceKindLabel(match.entry.citation);
              return (
                <li key={match.entry.id}>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    aria-current={index === highlighted}
                    className="h-8 w-full min-w-0 justify-start"
                    onClick={() => citeWithModifiers({ altKey: false, shiftKey: false })}
                    onPointerEnter={() => setHighlighted(index)}
                  >
                    <HighlightedLabel label={label} ranges={match.ranges} />
                    {kind !== "Assistant" ? (
                      <span className="shrink-0 rounded-full border border-border px-1 text-3xs">
                        {kind}
                      </span>
                    ) : null}
                    {match.entry.bookmark ? (
                      <span className="shrink-0" aria-hidden="true">
                        {match.entry.bookmark}
                      </span>
                    ) : null}
                    {match.entry.favorite ? (
                      <StarIcon aria-hidden="true" className="size-3 shrink-0 fill-current" />
                    ) : null}
                  </Button>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="px-1.5 py-1 text-xs text-muted-foreground">
            <T>No saved quote matches.</T>
          </p>
        )
      ) : null}
      <div className="flex flex-wrap items-center gap-0.5 border-t border-border pt-1">
        <TextFieldSpeechControls speech={speech} />
        <Button
          ref={citeButtonRef}
          type="button"
          size="sm"
          variant="secondary"
          disabled={citeDisabled}
          data-assistant-cite-action={
            hiddenThread ? undefined : citeDisabled ? "disabled" : "enabled"
          }
          aria-label={
            tooLong && !activeMatch
              ? gt`Selection is too long to cite`
              : gt`Cite. Enter cites, Alt sends, Shift opens a side chat, Alt+Shift sends the side chat.`
          }
          title={gt`Cite · Enter: add to composer · Alt: send · Shift: side chat · Alt+Shift: send side chat`}
          onClick={(event) => citeWithModifiers(event)}
        >
          <QuoteIcon aria-hidden="true" />
          {tooLong && !activeMatch ? gt`Shorten selection` : gt`Cite`}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={!activeMatch}
          aria-label={gt`Change the highlighted saved quote's text`}
          title={gt`Change: save the typed text on the highlighted quote or bookmark`}
          onClick={change}
        >
          <PenLineIcon aria-hidden="true" />
          {gt`Change`}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-pressed={targetEntry?.favorite ?? false}
          aria-label={gt`Favorite this quote to keep it at the top`}
          title={gt`Favorite: keep this quote at the top of the list`}
          onClick={toggleFavorite}
        >
          <StarIcon
            aria-hidden="true"
            className={targetEntry?.favorite ? "fill-current" : undefined}
          />
          {gt`Favorite`}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-pressed={targetEntry?.bookmark !== undefined}
          aria-label={gt`Bookmark this quote with a symbol`}
          title={gt`Bookmark: mark this quote with a symbol shown in the bar`}
          onClick={openBookmarkEditor}
        >
          <BookmarkIcon
            aria-hidden="true"
            className={targetEntry?.bookmark ? "fill-current" : undefined}
          />
          {gt`Bookmark`}
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={dismiss}>
          <XIcon aria-hidden="true" />
          {gt`Cancel`}
        </Button>
      </div>
      {bookmarkEditor ? (
        <div role="group" aria-label={gt`Bookmark symbol`} className="border-t border-border pt-1">
          <input
            autoFocus
            value={bookmarkEditor.value}
            maxLength={SELECTION_BOOKMARK_MAX_LENGTH}
            aria-label={gt`Bookmark symbol`}
            placeholder={gt`e.g. ★`}
            onChange={(event) =>
              setBookmarkEditor({ ...bookmarkEditor, value: event.currentTarget.value })
            }
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Enter") {
                event.preventDefault();
                saveBookmark();
              } else if (event.key === "Escape") {
                event.preventDefault();
                setBookmarkEditor(null);
              }
            }}
            className="mt-1 block w-full rounded-md border border-border bg-transparent px-2 py-1.5 text-sm outline-none placeholder:text-muted-foreground"
          />
          <p className="pt-1 text-xs text-muted-foreground">
            <T>The symbol shows in the bar above the list whenever this quote has one.</T>
          </p>
          <div className="mt-1 flex items-center justify-end gap-2">
            {targetEntry?.bookmark ? (
              <Button
                type="button"
                variant="destructive-outline"
                size="xs"
                className="me-auto"
                onClick={removeBookmark}
              >
                <T>Remove bookmark</T>
              </Button>
            ) : null}
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => setBookmarkEditor(null)}
            >
              <T>Cancel</T>
            </Button>
            <Button type="button" size="xs" onClick={saveBookmark}>
              <CheckIcon aria-hidden="true" />
              <T>Save</T>
            </Button>
          </div>
        </div>
      ) : null}
    </div>,
    portalContainer ?? document.body,
  );
}

function HighlightedLabel({
  label,
  ranges,
}: {
  label: string;
  ranges: SelectionQuoteMatch["ranges"];
}) {
  if (ranges.length === 0) return <span className="min-w-0 truncate">{label}</span>;
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (start > cursor) parts.push(label.slice(cursor, start));
    parts.push(
      <mark key={start} className="rounded-sm bg-foreground/15 text-foreground">
        {label.slice(start, end)}
      </mark>,
    );
    cursor = end;
  }
  if (cursor < label.length) parts.push(label.slice(cursor));
  return <span className="min-w-0 truncate">{parts}</span>;
}
