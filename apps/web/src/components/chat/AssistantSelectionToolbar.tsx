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
  type AssistantCitationSourceAnchor,
} from "~/lib/assistantTextSelection";
import { isEditableFocused } from "~/lib/editableFocus";
import {
  isSelectionRectVisible,
  observeSelectionActions,
  resolveSelectionToolbarMaxWidth,
  resolveSelectionToolbarPosition,
  type SelectionPoint,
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
  type SelectionQuoteEntry,
  type SelectionQuoteMatch,
} from "~/lib/selectionQuotes";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { TextFieldSpeechControls, useTextFieldSpeech } from "~/speech/useTextFieldSpeech";
import { Button } from "../ui/button";
import { usePortalContainer } from "../ui/portal-container";
import { BackgroundThreadContext, HiddenThreadContext } from "./backgroundThread";

const QUOTE_HIGHLIGHT = "t3-selection-quote";
/** On the root while the quote menu paints its text; the `::highlight` rule matches only under it. */
const QUOTE_HIGHLIGHT_MARKER = "data-selection-quote-highlight";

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
  /** Opens a side chat whose unsent draft cites the selection, with a quoted image (Shift). */
  onSideChatCitation?: (
    citation: AssistantCitation,
    image?: { readonly name: string; readonly url: string },
  ) => boolean;
  /** Sends the citation in a side chat right away (Alt+Shift). */
  onSendSideChatCitation?: (citation: AssistantCitation) => boolean;
  /** Puts a quoted image into the composer as a draft attachment, so its edit tools apply. */
  onQuoteImage?: (
    image: { readonly name: string; readonly url: string },
    options?: { readonly edit?: boolean },
  ) => Promise<void>;
}) {
  const [selection, setSelection] = useState<{
    citation: AssistantCitation;
    attachment?: { readonly name: string; readonly url: string };
    placement: Pick<
      Parameters<typeof resolveSelectionToolbarPosition>[0],
      "bounds" | "selection" | "anchorLeft" | "release"
    >;
    sourceAnchor: AssistantCitationSourceAnchor;
  } | null>(null);
  const [query, setQuery] = useState("");
  // null until the user picks a row with the arrow keys or a click.
  const [highlighted, setHighlighted] = useState<number | null>(null);
  const [bookmarkEditor, setBookmarkEditor] = useState<BookmarkEditorState | null>(null);
  // Set by Change: the field edits this saved entry's text, and Enter saves instead of citing.
  const [changeTarget, setChangeTarget] = useState<SelectionQuoteEntry | null>(null);
  // Held keys decide what Enter does, so the Cite button says it.
  const [heldModifiers, setHeldModifiers] = useState({ altKey: false, shiftKey: false });
  const toolbarRef = useRef<HTMLDivElement>(null);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const citeButtonRef = useRef<HTMLButtonElement>(null);
  const actionsRef = useRef<ReturnType<typeof observeSelectionActions> | null>(null);
  const selectionKeyRef = useRef<string | null>(null);
  // An image or file quote has no text selection, so selection changes must not close it.
  const attachmentQuoteRef = useRef(false);
  const backgroundThread = use(BackgroundThreadContext);
  const hiddenThread = use(HiddenThreadContext);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const gt = useGT();
  const view = useOwnerWindow();
  const portalContainer = usePortalContainer();
  const { entries, setEntries } = useSelectionQuoteStore();
  const matches = matchSelectionQuotes(entries, query);
  const activeMatch = highlighted === null ? null : (matches[highlighted] ?? null);
  const bookmarks = entries.filter((entry) => entry.bookmark);
  const speech = useTextFieldSpeech({
    environmentId: threadRef.environmentId,
    ownerKey: selection ? selectionQuoteCitationKey(selection.citation) : "selection-quote",
    text: query,
    textareaRef: fieldRef,
    onTextChange: (text) => {
      setQuery(text);
      setHighlighted(null);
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
      release: onCite ? (selection.placement.release ?? null) : null,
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
      attachmentQuoteRef.current = false;
      setSelection(null);
      setQuery("");
      setHighlighted(null);
      setBookmarkEditor(null);
      setChangeTarget(null);
      setHeldModifiers({ altKey: false, shiftKey: false });
    };
    const update = (release: SelectionPoint | null) => {
      const nativeSelection = view.getSelection();
      const captured = captureAssistantTextSelection(viewport, nativeSelection);
      const messageId = captured?.source.dataset.assistantCitationSource;
      if (!captured || !messageId) {
        if (!attachmentQuoteRef.current) clear();
        return;
      }
      attachmentQuoteRef.current = false;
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
        setHighlighted(null);
        setBookmarkEditor(null);
        setChangeTarget(null);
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
          release,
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
      const textSource = detail.element.closest<HTMLElement>("[data-assistant-citation-source]");
      const messageId = textSource?.dataset.assistantCitationSource ?? detail.messageId;
      const messageSource =
        textSource ?? detail.element.closest<HTMLElement>("[data-message-id]") ?? detail.element;
      if (!messageId || !viewport.contains(messageSource)) return;
      const kind = textSource?.dataset.assistantCitationSourceKind ?? detail.sourceKind;
      const name = detail.name.trim() || "attachment";
      const range = view.document.createRange();
      range.selectNode(detail.element);
      selectionKeyRef.current = null;
      attachmentQuoteRef.current = true;
      setQuery("");
      setHighlighted(null);
      setBookmarkEditor(null);
      setChangeTarget(null);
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
    attachmentQuoteRef.current = false;
    actionsRef.current?.cancel();
    setSelection(null);
    setQuery("");
    setHighlighted(null);
    setBookmarkEditor(null);
    setChangeTarget(null);
    setHeldModifiers({ altKey: false, shiftKey: false });
  };

  const open = selection !== null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks held modifier keys so the Cite button says what Enter will do
  useEffect(() => {
    if (!open) return;
    const update = (event: KeyboardEvent) =>
      setHeldModifiers({ altKey: event.altKey, shiftKey: event.shiftKey });
    const reset = () => setHeldModifiers({ altKey: false, shiftKey: false });
    view.document.addEventListener("keydown", update, true);
    view.document.addEventListener("keyup", update, true);
    view.addEventListener("blur", reset);
    return () => {
      view.document.removeEventListener("keydown", update, true);
      view.document.removeEventListener("keyup", update, true);
      view.removeEventListener("blur", reset);
    };
  }, [open, view]);

  const quotedRange = selection && !selection.attachment ? selection.sourceAnchor.range : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the menu's field takes the document selection, so the CSS highlight registry keeps the quoted text painted
  useEffect(() => {
    // A popout window has its own highlight registry and constructor.
    const scope = view as Window & typeof globalThis;
    const highlights = scope.CSS?.highlights;
    if (!quotedRange || !highlights || typeof scope.Highlight !== "function") return;
    const root = view.document.documentElement;
    highlights.set(QUOTE_HIGHLIGHT, new scope.Highlight(quotedRange));
    root.setAttribute(QUOTE_HIGHLIGHT_MARKER, "");
    return () => {
      highlights.delete(QUOTE_HIGHLIGHT);
      root.removeAttribute(QUOTE_HIGHLIGHT_MARKER);
    };
  }, [quotedRange, view]);

  if (!selection) return null;
  const tooLong = selection.citation.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH;
  const typedLabel = query.replace(/\s+/g, " ").trim();
  // Typing a saved text in full picks that entry, so it is reused instead of duplicated.
  const typedEntry = typedLabel
    ? entries.find((entry) => selectionQuoteLabel(entry) === typedLabel)
    : undefined;
  const pickedEntry = changeTarget ?? activeMatch?.entry ?? typedEntry ?? null;
  const currentCitation = typedLabel
    ? withAssistantCitationComment(selection.citation, query)
    : selection.citation;
  const targetCitation = pickedEntry?.citation ?? currentCitation;
  const targetEntry = pickedEntry ?? findSelectionQuote(entries, currentCitation);
  const citeDisabled = changeTarget === null && tooLong;
  const citeLabel = changeTarget
    ? gt`Save`
    : heldModifiers.shiftKey
      ? heldModifiers.altKey
        ? gt`Send side chat`
        : gt`Side chat`
      : heldModifiers.altKey
        ? gt`Send`
        : gt`Cite`;

  const exitChange = () => {
    setChangeTarget(null);
    setQuery("");
    setHighlighted(null);
  };
  const saveChange = () => {
    if (!changeTarget) return;
    setEntries(setSelectionQuoteComment(entries, changeTarget.citation, query, Date.now()));
    exitChange();
  };
  const toggleChange = () => {
    if (changeTarget) {
      exitChange();
      return;
    }
    if (!activeMatch) return;
    setChangeTarget(activeMatch.entry);
    setQuery(selectionQuoteLabel(activeMatch.entry));
    setHighlighted(null);
    fieldRef.current?.focus();
  };

  // Every pick (row, bookmark, Arrow+Enter, a fully typed saved text) cites the current
  // selection with the saved text; otherwise the typed text goes in.
  const cite = (
    modifiers: {
      readonly altKey: boolean;
      readonly shiftKey: boolean;
      readonly detail?: number;
      readonly clientX?: number;
      readonly clientY?: number;
      readonly nativeEvent?: object;
    },
    picked: SelectionQuoteEntry | null = pickedEntry,
  ) => {
    if (changeTarget) {
      saveChange();
      return;
    }
    if (tooLong) return;
    const alt = modifiers.altKey;
    const shift = modifiers.shiftKey;
    const citation = withAssistantCitationComment(
      selection.citation,
      picked ? selectionQuoteLabel(picked) : query,
    );
    // Keyboard activation reports detail 0, and a tapping finger should keep the editor clear.
    const pointerType =
      modifiers.nativeEvent !== undefined && "pointerType" in modifiers.nativeEvent
        ? modifiers.nativeEvent.pointerType
        : undefined;
    const clickedAnchor =
      modifiers.detail === 0 ||
      pointerType === "touch" ||
      modifiers.clientX === undefined ||
      modifiers.clientY === undefined
        ? selection.sourceAnchor
        : {
            ...selection.sourceAnchor,
            clickedAt: {
              x: modifiers.clientX - selection.sourceAnchor.source.getBoundingClientRect().left,
              y: modifiers.clientY - selection.sourceAnchor.source.getBoundingClientRect().top,
            },
          };
    const anchor = selection.attachment ? undefined : clickedAnchor;
    const image = selection.attachment;
    let done: boolean;
    if (image && shift) {
      // A side chat cannot send an unuploaded image, so both side chat modes leave it in the draft.
      done = onSideChatCitation?.(citation, image) ?? false;
    } else if (image && onQuoteImage) {
      // The image joins the composer draft, where its edit tools apply; Alt sends once it is in.
      const added = onQuoteImage(image, { edit: !alt });
      done = alt ? true : (onCite?.(citation, anchor) ?? false);
      if (alt) void added.then(() => onSendCitation?.(citation, anchor));
    } else {
      done =
        alt && shift
          ? (onSendSideChatCitation?.(citation) ?? false)
          : shift
            ? (onSideChatCitation?.(citation) ?? false)
            : alt
              ? (onSendCitation?.(citation, anchor) ?? false)
              : (onCite?.(citation, anchor) ?? false);
    }
    if (!done) return;
    setEntries(recordSelectionQuote(entries, picked?.citation ?? citation, Date.now()));
    view.getSelection()?.removeAllRanges();
    dismiss();
  };

  const moveHighlight = (step: 1 | -1) => {
    if (matches.length === 0) return;
    setHighlighted((index) => {
      if (index === null) return step === 1 ? 0 : matches.length - 1;
      return (index + step + matches.length) % matches.length;
    });
  };

  const complete = () => {
    const completed = completeSelectionQuery(query, matches);
    if (completed !== null) {
      setQuery(completed);
      setHighlighted(null);
    } else if (matches.length > 1) {
      setHighlighted((index) => ((index ?? -1) + 1) % matches.length);
    }
  };

  const toggleFavorite = () =>
    setEntries(toggleSelectionQuoteFavorite(entries, targetCitation, Date.now()));

  const openBookmarkEditor = () =>
    setBookmarkEditor({ citation: targetCitation, value: targetEntry?.bookmark ?? "" });
  // Focus the field first: removing a focused input would otherwise dismiss the toolbar.
  const closeBookmarkEditor = () => {
    fieldRef.current?.focus();
    setBookmarkEditor(null);
  };
  const saveBookmark = () => {
    if (!bookmarkEditor) return;
    const bookmark = normalizeSelectionBookmark(bookmarkEditor.value);
    if (!bookmark) return;
    setEntries(setSelectionQuoteBookmark(entries, bookmarkEditor.citation, bookmark, Date.now()));
    closeBookmarkEditor();
  };
  const removeBookmark = () => {
    if (!bookmarkEditor) return;
    setEntries(setSelectionQuoteBookmark(entries, bookmarkEditor.citation, undefined, Date.now()));
    closeBookmarkEditor();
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
        // The menu's field takes focus from the chat, so Ctrl/Cmd+C copies the quoted chat text
        // unless text is selected in one of the menu's fields.
        const field = event.target as Partial<HTMLInputElement>;
        if (
          (event.ctrlKey || event.metaKey) &&
          !event.altKey &&
          !event.shiftKey &&
          event.key.toLowerCase() === "c" &&
          !selection.attachment &&
          (field.selectionStart ?? null) === (field.selectionEnd ?? null)
        ) {
          const quoted = selection.sourceAnchor.range.toString();
          if (quoted) {
            event.preventDefault();
            void navigator.clipboard?.writeText(quoted).catch(() => {});
            return;
          }
        }
        if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
        event.preventDefault();
        if (bookmarkEditor) closeBookmarkEditor();
        else if (changeTarget) exitChange();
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
          setHighlighted(null);
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "Tab") {
            event.preventDefault();
            complete();
          } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            if (matches.length === 0) return;
            event.preventDefault();
            moveHighlight(event.key === "ArrowDown" ? 1 : -1);
          } else if (event.key === "Enter") {
            event.preventDefault();
            cite(event);
          }
        }}
        className="field-sizing-content block max-h-40 min-h-8 w-full resize-none rounded-md bg-transparent px-1.5 py-1 text-sm outline-none placeholder:text-muted-foreground"
      />
      {bookmarks.length > 0 && !changeTarget ? (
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
                size="xs-pill"
                variant="ghost"
                title={gt`Cite with bookmarked text: ${{ label }}`}
                onClick={(event) => cite(event, entry)}
              >
                <span aria-hidden="true">{entry.bookmark}</span>
                <HighlightedLabel label={label} ranges={match?.ranges ?? []} />
              </Button>
            );
          })}
        </div>
      ) : null}
      {matches.length > 0 && !changeTarget ? (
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
                  onClick={(event) => cite(event, match.entry)}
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
      ) : null}
      <div className="flex flex-wrap items-center gap-1 border-t border-border pt-1">
        <TextFieldSpeechControls speech={speech} />
        <Button
          ref={citeButtonRef}
          type="button"
          size="xs-pill"
          variant="glass"
          disabled={citeDisabled}
          data-assistant-cite-action={
            hiddenThread ? undefined : citeDisabled ? "disabled" : "enabled"
          }
          aria-label={
            changeTarget
              ? undefined
              : tooLong
                ? gt`Selection is too long to cite`
                : gt`Cite. Enter cites, Alt sends, Shift opens a side chat, Alt+Shift sends the side chat.`
          }
          title={
            changeTarget
              ? undefined
              : gt`Cite · Enter: add to composer · Alt: send · Shift: side chat · Alt+Shift: send side chat`
          }
          onClick={(event) => cite(event)}
        >
          {changeTarget ? <CheckIcon aria-hidden="true" /> : <QuoteIcon aria-hidden="true" />}
          {!changeTarget && tooLong ? gt`Shorten selection` : citeLabel}
        </Button>
        <Button
          type="button"
          size="xs-pill"
          variant="glass"
          disabled={!activeMatch && !changeTarget}
          aria-pressed={changeTarget !== null}
          aria-label={gt`Edit the highlighted saved text`}
          title={gt`Change: edit the highlighted saved text, then Enter saves`}
          onClick={toggleChange}
        >
          <PenLineIcon aria-hidden="true" />
          {gt`Change`}
        </Button>
        <Button
          type="button"
          size="xs-pill"
          variant="glass"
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
          size="xs-pill"
          variant="glass"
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
        <Button type="button" size="xs-pill" variant="glass" onClick={dismiss}>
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
                size="xs-pill"
                className="me-auto"
                onClick={removeBookmark}
              >
                <T>Remove bookmark</T>
              </Button>
            ) : null}
            <Button type="button" variant="outline" size="xs-pill" onClick={closeBookmarkEditor}>
              <T>Cancel</T>
            </Button>
            <Button type="button" size="xs-pill" onClick={saveBookmark}>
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
