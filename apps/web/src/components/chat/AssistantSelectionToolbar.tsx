import { useAtomValue } from "@effect/atom-react";
import {
  ASSISTANT_CITATION_MAX_COMMENT_LENGTH,
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  MessageId,
  type AssistantCitation,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import {
  BookmarkIcon,
  HistoryIcon,
  KeyboardIcon,
  MessagesSquareIcon,
  PencilIcon,
  QuoteIcon,
  SquarePenIcon,
  StarIcon,
  Trash2Icon,
  Volume2Icon,
} from "lucide-react";
import {
  use,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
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
  findSelectionQuote,
  normalizeSelectionBookmark,
  normalizeSelectionShortcut,
  recordSelectionQuote,
  removeSelectionQuote,
  resolveSelectionTrigger,
  SELECTION_BOOKMARK_MAX_LENGTH,
  SELECTION_SHORTCUT_MAX_LENGTH,
  selectionTriggerTaken,
  setSelectionQuoteBookmark,
  setSelectionQuoteComment,
  setSelectionQuoteShortcut,
  toggleSelectionQuoteFavorite,
  useSelectionQuoteStore,
  type SelectionActionPreferences,
  type SelectionQuoteEntry,
  type SelectionTriggerMatch,
} from "~/lib/selectionQuotes";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { Button } from "../ui/button";
import { usePortalContainer } from "../ui/portal-container";
import { BackgroundThreadContext, HiddenThreadContext } from "./backgroundThread";

type SelectionPanel =
  | { readonly type: "recent" }
  | {
      readonly type: "quoteText";
      readonly mode: "store" | "once";
      readonly citation: AssistantCitation;
    }
  | { readonly type: "shortcut"; readonly citation: AssistantCitation }
  | { readonly type: "bookmark"; readonly citation: AssistantCitation }
  | { readonly type: "action"; readonly action: "cite" | "ask" };

export function AssistantSelectionToolbar({
  viewport,
  isWorking,
  threadRef,
  onCite,
  getShortcutContext,
  onAskInSideChat,
  readFromHere,
}: {
  viewport: HTMLElement | null;
  isWorking: boolean;
  threadRef: ScopedThreadRef;
  onCite?: (citation: AssistantCitation, sourceAnchor?: AssistantCitationSourceAnchor) => boolean;
  getShortcutContext?: ((target?: EventTarget | null) => ShortcutMatchContext) | undefined;
  /** Starts a side chat whose unsent draft cites the selection; false keeps the selection. */
  onAskInSideChat?: (citation: AssistantCitation) => boolean;
  /** Reads a reply aloud from the start of the selection. */
  readFromHere?: {
    readonly canRead: (messageId: MessageId) => boolean;
    readonly read: (messageId: MessageId, node: Node, offset: number) => void;
  };
}) {
  const [selection, setSelection] = useState<{
    citation: AssistantCitation;
    placement: Pick<
      Parameters<typeof resolveSelectionToolbarPosition>[0],
      "bounds" | "selection" | "anchorLeft"
    >;
    sourceAnchor: AssistantCitationSourceAnchor;
  } | null>(null);
  const [panel, setPanel] = useState<SelectionPanel | null>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const citeButtonRef = useRef<HTMLButtonElement>(null);
  const actionsRef = useRef<ReturnType<typeof observeSelectionActions> | null>(null);
  const triggerBufferRef = useRef("");
  const triggerSelectionKeyRef = useRef<string | null>(null);
  const backgroundThread = use(BackgroundThreadContext);
  const hiddenThread = use(HiddenThreadContext);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const gt = useGT();
  const view = useOwnerWindow();
  const portalContainer = usePortalContainer();
  const { entries, preferences, setEntries, setPreferences } = useSelectionQuoteStore();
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
      setPanel(null);
      triggerBufferRef.current = "";
      triggerSelectionKeyRef.current = null;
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

  const dismiss = () => {
    actionsRef.current?.cancel();
    setSelection(null);
    setPanel(null);
  };
  const recordUse = (citation: AssistantCitation) =>
    setEntries(recordSelectionQuote(entries, citation, Date.now()));
  const clearNativeSelection = () => {
    view.getSelection()?.removeAllRanges();
    dismiss();
  };
  const citeCitation = (citation: AssistantCitation, anchor?: AssistantCitationSourceAnchor) => {
    if (citation.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH) return false;
    return onCite?.(citation, anchor) ?? false;
  };
  const citeCurrent = () => {
    const current = selection;
    if (!current || !citeCitation(current.citation, current.sourceAnchor)) return false;
    recordUse(current.citation);
    clearNativeSelection();
    return true;
  };
  const askCitation = (citation: AssistantCitation, record: boolean) => {
    if (citation.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH) return false;
    if (!onAskInSideChat?.(citation)) return false;
    if (record) recordUse(citation);
    clearNativeSelection();
    return true;
  };
  const askCurrent = () => (selection ? askCitation(selection.citation, true) : false);
  const insertEntry = (entry: SelectionQuoteEntry) => {
    const anchor = findAssistantCitationSourceAnchor(view.document, entry.citation) ?? undefined;
    if (onCite) {
      if (!citeCitation(entry.citation, anchor)) return;
    } else if (!askCitation(entry.citation, true)) {
      return;
    }
    recordUse(entry.citation);
    clearNativeSelection();
  };
  const sendEntryToSideChat = (entry: SelectionQuoteEntry) => {
    if (!askCitation(entry.citation, true) && onCite) insertEntry(entry);
  };
  const openQuoteText = (mode: "store" | "once", citation: AssistantCitation) =>
    setPanel({ type: "quoteText", mode, citation });

  const fireTrigger = useEffectEvent((match: SelectionTriggerMatch) => {
    if (match.kind === "quote") insertEntry(match.entry);
    else if (match.kind === "cite") citeCurrent();
    else askCurrent();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- typed shortcuts act only while this selection's toolbar is shown and no editor owns the keys
  useEffect(() => {
    if (!selection || panel) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key.length !== 1 ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.isComposing
      ) {
        return;
      }
      const target = event.target as Node | null;
      const element = target instanceof Element ? target : null;
      if (element?.closest("input, textarea, select")) return;
      const inToolbar = target !== null && (toolbarRef.current?.contains(target) ?? false);
      if (inToolbar && element?.closest("[contenteditable]")) return;
      // Space still activates a focused toolbar button; every other printable key is a shortcut candidate.
      if (event.key === " " && element?.closest("button")) return;
      // Swallow the keystroke even when the composer kept focus through the mouse selection:
      // typed shortcuts must not leak into the draft before they match. Clicking into the
      // composer dismisses the toolbar, after which typing flows normally again.
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      const selectionKey = JSON.stringify([
        selection.citation.messageId,
        selection.citation.start,
        selection.citation.end,
        selection.citation.text,
      ]);
      if (triggerSelectionKeyRef.current !== selectionKey) {
        triggerSelectionKeyRef.current = selectionKey;
        triggerBufferRef.current = "";
      }
      triggerBufferRef.current = (triggerBufferRef.current + event.key).slice(-32);
      const match = resolveSelectionTrigger(triggerBufferRef.current, entries, preferences);
      if (!match) return;
      triggerBufferRef.current = "";
      fireTrigger(match);
    };
    // Window capture runs before the composer's own keydown handling, so a matched
    // shortcut never leaks its letters into the draft.
    view.addEventListener("keydown", onKeyDown, true);
    return () => view.removeEventListener("keydown", onKeyDown, true);
  }, [entries, panel, preferences, selection, view]);

  if (!selection) return null;
  const tooLong = selection.citation.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH;
  const currentEntry = findSelectionQuote(entries, selection.citation);
  const { messageId } = selection.citation;
  const readable = readFromHere?.canRead(messageId) === true;
  const read = () => {
    const { range } = selection.sourceAnchor;
    readFromHere?.read(messageId, range.startContainer, range.startOffset);
    view.getSelection()?.removeAllRanges();
    dismiss();
  };
  if (!onCite && !onAskInSideChat && !readable) return null;

  const citeLabel = preferences.citeLabel || gt`Cite`;
  const askLabel = preferences.askLabel || gt`Ask in side chat`;
  const toggleFavorite = () =>
    setEntries(toggleSelectionQuoteFavorite(entries, selection.citation, Date.now()));

  // Closing an editor unmounts its focused field; returning focus to the toolbar row keeps
  // the selection (and its typed shortcuts) alive instead of dismissing it.
  const closePanel = () => {
    setPanel(null);
    requestAnimationFrame(() =>
      toolbarRef.current
        ?.querySelector<HTMLButtonElement>("button:enabled")
        ?.focus({ preventScroll: true }),
    );
  };

  const submitQuoteText = (text: string) => {
    if (!panel || panel.type !== "quoteText") return;
    if (panel.mode === "store") {
      setEntries(setSelectionQuoteComment(entries, panel.citation, text, Date.now()));
      closePanel();
      return;
    }
    const citation = withAssistantCitationComment(panel.citation, text);
    if (!askCitation(citation, false) && onCite) {
      if (
        citeCitation(
          citation,
          findAssistantCitationSourceAnchor(view.document, citation) ?? undefined,
        )
      ) {
        clearNativeSelection();
      }
    }
  };

  const panelNode = panel ? (
    panel.type === "recent" ? (
      <RecentQuotesPanel
        entries={entries}
        onToggleFavorite={(entry) =>
          setEntries(toggleSelectionQuoteFavorite(entries, entry.citation, Date.now()))
        }
        onRemove={(entry) => setEntries(removeSelectionQuote(entries, entry.id))}
        onInsert={insertEntry}
        onSendToSideChat={sendEntryToSideChat}
        onEditOnce={(entry) => openQuoteText("once", entry.citation)}
        onEditStored={(entry) => openQuoteText("store", entry.citation)}
        onEditShortcut={(entry) => setPanel({ type: "shortcut", citation: entry.citation })}
        onClose={closePanel}
      />
    ) : panel.type === "quoteText" ? (
      <PanelShell
        label={panel.mode === "store" ? gt`Edit saved quote text` : gt`Edit just this citation`}
        onClose={closePanel}
      >
        <QuoteTextEditor
          key={`${panel.mode}:${panel.citation.messageId}:${panel.citation.start}`}
          mode={panel.mode}
          initialComment={panel.citation.comment ?? ""}
          onCancel={closePanel}
          onSubmit={submitQuoteText}
        />
      </PanelShell>
    ) : panel.type === "shortcut" ? (
      <PanelShell label={gt`Typed shortcut`} onClose={closePanel}>
        <ShortcutEditor
          key={`shortcut:${panel.citation.messageId}:${panel.citation.start}`}
          initial={findSelectionQuote(entries, panel.citation)?.shortcut ?? ""}
          isTaken={(trigger) =>
            selectionTriggerTaken(trigger, entries, preferences, {
              entryId: findSelectionQuote(entries, panel.citation)?.id,
            })
          }
          onSave={(trigger) => {
            setEntries(setSelectionQuoteShortcut(entries, panel.citation, trigger, Date.now()));
            closePanel();
          }}
          {...(findSelectionQuote(entries, panel.citation)?.shortcut
            ? {
                onRemove: () => {
                  setEntries(
                    setSelectionQuoteShortcut(entries, panel.citation, undefined, Date.now()),
                  );
                  closePanel();
                },
              }
            : {})}
          onCancel={closePanel}
        />
      </PanelShell>
    ) : panel.type === "bookmark" ? (
      <PanelShell label={gt`Bookmark symbol`} onClose={closePanel}>
        <BookmarkEditor
          key={`bookmark:${panel.citation.messageId}:${panel.citation.start}`}
          initial={findSelectionQuote(entries, panel.citation)?.bookmark ?? ""}
          onSave={(bookmark) => {
            setEntries(setSelectionQuoteBookmark(entries, panel.citation, bookmark, Date.now()));
            closePanel();
          }}
          {...(findSelectionQuote(entries, panel.citation)?.bookmark
            ? {
                onRemove: () => {
                  setEntries(
                    setSelectionQuoteBookmark(entries, panel.citation, undefined, Date.now()),
                  );
                  closePanel();
                },
              }
            : {})}
          onCancel={closePanel}
        />
      </PanelShell>
    ) : (
      <PanelShell label={gt`Edit button`} onClose={closePanel}>
        <ActionEditor
          key={`action:${panel.action}`}
          action={panel.action}
          preferences={preferences}
          defaultLabel={panel.action === "cite" ? gt`Cite` : gt`Ask in side chat`}
          isTaken={(trigger) =>
            selectionTriggerTaken(trigger, entries, preferences, { action: panel.action })
          }
          onSave={(label, shortcut) => {
            setPreferences({
              citeLabel: panel.action === "cite" ? label : preferences.citeLabel,
              askLabel: panel.action === "ask" ? label : preferences.askLabel,
              ...(preferences.citeShortcut && !(panel.action === "cite" && !shortcut)
                ? { citeShortcut: preferences.citeShortcut }
                : {}),
              ...(preferences.askShortcut && !(panel.action === "ask" && !shortcut)
                ? { askShortcut: preferences.askShortcut }
                : {}),
              ...(shortcut && panel.action === "cite" ? { citeShortcut: shortcut } : {}),
              ...(shortcut && panel.action === "ask" ? { askShortcut: shortcut } : {}),
            });
            closePanel();
          }}
          {...((panel.action === "cite" ? preferences.citeShortcut : preferences.askShortcut)
            ? {
                onRemoveShortcut: () => {
                  setPreferences({
                    citeLabel: preferences.citeLabel,
                    askLabel: preferences.askLabel,
                    ...(panel.action === "cite"
                      ? preferences.askShortcut
                        ? { askShortcut: preferences.askShortcut }
                        : {}
                      : preferences.citeShortcut
                        ? { citeShortcut: preferences.citeShortcut }
                        : {}),
                  });
                  closePanel();
                },
              }
            : {})}
          onCancel={closePanel}
        />
      </PanelShell>
    )
  ) : null;

  return createPortal(
    <div
      ref={toolbarRef}
      role="toolbar"
      aria-label={gt`Selection actions`}
      className="fixed z-50 flex max-w-[calc(100vw-1rem)] flex-col rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
      onPointerDown={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          if (panel) setPanel(null);
          else dismiss();
        }
      }}
    >
      <div className="flex flex-wrap items-center gap-0.5">
        {onCite ? (
          <>
            <Button
              ref={citeButtonRef}
              type="button"
              size="sm"
              variant="ghost"
              disabled={tooLong}
              data-assistant-cite-action={
                hiddenThread ? undefined : tooLong ? "disabled" : "enabled"
              }
              aria-label={
                tooLong
                  ? gt`Selection is too long to cite`
                  : gt`Cite selection in composer. Shift-click edits just this citation. Control-click sends it to a side chat.`
              }
              title={gt`Shift+click: edit just this citation · Ctrl+click: send to side chat`}
              onClick={(event) => {
                if (event.shiftKey) {
                  openQuoteText("once", selection.citation);
                } else if (event.ctrlKey || event.metaKey) {
                  if (!askCurrent()) citeCurrent();
                } else {
                  citeCurrent();
                }
              }}
            >
              <QuoteIcon aria-hidden="true" />
              {tooLong ? gt`Shorten selection` : citeLabel}
            </Button>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label={gt`Edit Cite button label and shortcut`}
              title={gt`Edit this button's label and typed shortcut`}
              onClick={() => setPanel({ type: "action", action: "cite" })}
            >
              <PencilIcon aria-hidden="true" />
            </Button>
          </>
        ) : null}
        {onAskInSideChat ? (
          <>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={tooLong}
              aria-label={gt`Ask in side chat about the selection. Shift-click edits just this citation.`}
              title={gt`Shift+click: edit just this citation, then its Save sends it to the side chat`}
              onClick={(event) => {
                if (event.shiftKey) openQuoteText("once", selection.citation);
                else askCurrent();
              }}
            >
              <MessagesSquareIcon aria-hidden="true" />
              {askLabel}
            </Button>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label={gt`Edit Ask in side chat button label and shortcut`}
              title={gt`Edit this button's label and typed shortcut`}
              onClick={() => setPanel({ type: "action", action: "ask" })}
            >
              <PencilIcon aria-hidden="true" />
            </Button>
          </>
        ) : null}
        {readable ? (
          <Button type="button" size="sm" variant="ghost" onClick={read}>
            <Volume2Icon aria-hidden="true" />
            {gt`Read from here`}
          </Button>
        ) : null}
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={tooLong}
          aria-pressed={currentEntry?.favorite ?? false}
          aria-label={gt`Favorite this quote to keep it at the top of recent quotes`}
          title={gt`Favorite: pin this quote to the top of the recent list`}
          onClick={toggleFavorite}
        >
          <StarIcon
            aria-hidden="true"
            className={currentEntry?.favorite ? "fill-current" : undefined}
          />
          {currentEntry?.favorite ? gt`Favorited` : gt`Favorite`}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={tooLong}
          aria-label={gt`Give this quote a typed shortcut`}
          title={gt`Shortcut: while text is selected, typing the shortcut adds this quote to the composer`}
          onClick={() => setPanel({ type: "shortcut", citation: selection.citation })}
        >
          <KeyboardIcon aria-hidden="true" />
          {currentEntry?.shortcut ?? gt`Shortcut`}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={tooLong}
          aria-label={gt`Bookmark this quote with a symbol`}
          title={gt`Bookmark: save a symbol shown next to this quote in the selection row`}
          onClick={() => setPanel({ type: "bookmark", citation: selection.citation })}
        >
          {currentEntry?.bookmark ? (
            <span aria-hidden="true">{currentEntry.bookmark}</span>
          ) : (
            <BookmarkIcon aria-hidden="true" />
          )}
          {gt`Bookmark`}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={tooLong}
          aria-label={gt`Edit this quote's saved text`}
          title={gt`Edit saved quote text. Saving keeps the new text and does not add a quote.`}
          onClick={() => openQuoteText("store", selection.citation)}
        >
          <SquarePenIcon aria-hidden="true" />
          {gt`Edit text`}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-expanded={panel?.type === "recent"}
          aria-label={gt`Recent quotes`}
          title={gt`Last 10 used quotes. Click adds to the composer, Shift+click edits just that citation, Ctrl+click sends it to a side chat.`}
          onClick={() => setPanel(panel?.type === "recent" ? null : { type: "recent" })}
        >
          <HistoryIcon aria-hidden="true" />
          {entries.length > 0
            ? gt`Recent quotes (${{ count: entries.length }})`
            : gt`Recent quotes`}
        </Button>
      </div>
      {panelNode}
    </div>,
    portalContainer ?? document.body,
  );
}

function PanelShell({
  label,
  onClose,
  children,
}: {
  label: string;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      className="mt-1 w-[min(24rem,calc(100vw-2rem))] border-t border-border pt-2"
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
    >
      {children}
    </div>
  );
}

function RecentQuotesPanel({
  entries,
  onToggleFavorite,
  onRemove,
  onInsert,
  onSendToSideChat,
  onEditOnce,
  onEditStored,
  onEditShortcut,
  onClose,
}: {
  entries: ReadonlyArray<SelectionQuoteEntry>;
  onToggleFavorite: (entry: SelectionQuoteEntry) => void;
  onRemove: (entry: SelectionQuoteEntry) => void;
  onInsert: (entry: SelectionQuoteEntry) => void;
  onSendToSideChat: (entry: SelectionQuoteEntry) => void;
  onEditOnce: (entry: SelectionQuoteEntry) => void;
  onEditStored: (entry: SelectionQuoteEntry) => void;
  onEditShortcut: (entry: SelectionQuoteEntry) => void;
  onClose: () => void;
}) {
  const gt = useGT();
  return (
    <PanelShell label={gt`Recent quotes`} onClose={onClose}>
      <p className="px-1 pb-1 text-xs text-muted-foreground">
        <T>
          Click adds a quote to the composer. Shift+click edits just that citation. Ctrl+click sends
          it to a side chat.
        </T>
      </p>
      {entries.length === 0 ? (
        <p className="px-1 py-2 text-sm text-muted-foreground">
          <T>No quotes yet. Cite a selection to start the list.</T>
        </p>
      ) : (
        <ul className="max-h-64 overflow-y-auto">
          {entries.map((entry) => {
            const preview = (entry.citation.comment?.trim() || entry.citation.text)
              .replace(/\s+/g, " ")
              .trim();
            const kindLabel = citationSourceKindLabel(entry.citation);
            return (
              <li key={entry.id} className="flex items-center gap-0.5 px-0.5">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="min-w-0 flex-1 justify-start"
                  aria-label={gt`Add quote to composer: ${{ preview }}`}
                  title={gt`Click: add to composer · Shift+click: edit just this citation · Ctrl+click: send to side chat`}
                  onClick={(event) => {
                    if (event.shiftKey) onEditOnce(entry);
                    else if (event.ctrlKey || event.metaKey) onSendToSideChat(entry);
                    else onInsert(entry);
                  }}
                >
                  <span className="min-w-0 truncate">{preview}</span>
                  {kindLabel !== "Assistant" ? (
                    <span className="shrink-0 rounded-full border border-border px-1 text-3xs">
                      {kindLabel}
                    </span>
                  ) : null}
                  {entry.bookmark ? (
                    <span className="shrink-0" aria-hidden="true">
                      {entry.bookmark}
                    </span>
                  ) : null}
                  {entry.shortcut ? (
                    <kbd className="shrink-0 rounded border border-border px-1 font-mono text-3xs">
                      {entry.shortcut}
                    </kbd>
                  ) : null}
                </Button>
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-pressed={entry.favorite}
                  aria-label={gt`Favorite quote: ${{ preview }}`}
                  title={gt`Favorite: keep this quote at the top of the list`}
                  onClick={() => onToggleFavorite(entry)}
                >
                  <StarIcon
                    aria-hidden="true"
                    className={entry.favorite ? "fill-current" : undefined}
                  />
                </Button>
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-label={gt`Edit saved text for quote: ${{ preview }}`}
                  title={gt`Edit saved quote text. Saving keeps the new text and does not add a quote.`}
                  onClick={() => onEditStored(entry)}
                >
                  <SquarePenIcon aria-hidden="true" />
                </Button>
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-label={gt`Shortcut for quote: ${{ preview }}`}
                  title={gt`Shortcut: type it while text is selected to add this quote`}
                  onClick={() => onEditShortcut(entry)}
                >
                  <KeyboardIcon aria-hidden="true" />
                </Button>
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-label={gt`Remove quote: ${{ preview }}`}
                  title={gt`Remove this quote from the recent list`}
                  onClick={() => onRemove(entry)}
                >
                  <Trash2Icon aria-hidden="true" />
                </Button>
              </li>
            );
          })}
        </ul>
      )}
    </PanelShell>
  );
}

function QuoteTextEditor({
  mode,
  initialComment,
  onCancel,
  onSubmit,
}: {
  mode: "store" | "once";
  initialComment: string;
  onCancel: () => void;
  onSubmit: (text: string) => void;
}) {
  const gt = useGT();
  const [comment, setComment] = useState(initialComment);
  const tooLong = comment.length > ASSISTANT_CITATION_MAX_COMMENT_LENGTH;
  const submit = () => {
    if (!tooLong) onSubmit(comment);
  };
  return (
    <div>
      <textarea
        autoFocus
        aria-label={gt`Quote text`}
        aria-invalid={tooLong || undefined}
        placeholder={gt`Add text for this quote...`}
        rows={3}
        value={comment}
        onChange={(event) => setComment(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (
            event.key === "Enter" &&
            !event.shiftKey &&
            !event.nativeEvent.isComposing &&
            event.keyCode !== 229
          ) {
            event.preventDefault();
            submit();
          }
        }}
        className="field-sizing-content block max-h-40 min-h-16 w-full resize-none rounded-md border border-border bg-transparent px-2 py-1.5 text-sm outline-none placeholder:text-muted-foreground"
      />
      <p className="pt-1 text-xs text-muted-foreground">
        {mode === "store" ? (
          <T>
            Saving keeps this text on the saved quote. It does not add a quote to the composer.
            Enter saves.
          </T>
        ) : (
          <T>
            Only this citation changes. Save, Ctrl+Enter, or Enter sends it to a side chat; the
            saved quote stays unchanged.
          </T>
        )}
      </p>
      {tooLong ? (
        <p role="status" className="pt-1 text-xs text-destructive">
          <T>Shorten the text to save it.</T>
        </p>
      ) : null}
      <div
        className="mt-2 flex items-center justify-end gap-2"
        onPointerDown={(event) => event.preventDefault()}
      >
        <Button type="button" variant="outline" size="xs" onClick={onCancel}>
          <T>Cancel</T>
        </Button>
        <Button type="button" size="xs" disabled={tooLong} onClick={submit}>
          {mode === "store" ? gt`Save quote text` : gt`Save and send to side chat`}
        </Button>
      </div>
    </div>
  );
}

function EditorButtons({
  onCancel,
  onRemove,
  removeLabel,
  submitLabel,
  onSubmit,
}: {
  onCancel: () => void;
  onRemove?: () => void;
  removeLabel: string;
  submitLabel: string;
  onSubmit: () => void;
}) {
  return (
    <div
      className="mt-2 flex items-center justify-end gap-2"
      onPointerDown={(event) => event.preventDefault()}
    >
      {onRemove ? (
        <Button
          type="button"
          variant="destructive-outline"
          size="xs"
          className="me-auto"
          onClick={onRemove}
        >
          {removeLabel}
        </Button>
      ) : null}
      <Button type="button" variant="outline" size="xs" onClick={onCancel}>
        <T>Cancel</T>
      </Button>
      <Button type="button" size="xs" onClick={onSubmit}>
        {submitLabel}
      </Button>
    </div>
  );
}

function ShortcutEditor({
  initial,
  isTaken,
  onSave,
  onRemove,
  onCancel,
}: {
  initial: string;
  isTaken: (trigger: string) => boolean;
  onSave: (trigger: string) => void;
  onRemove?: () => void;
  onCancel: () => void;
}) {
  const gt = useGT();
  const [value, setValue] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const save = () => {
    const trimmed = value.trim();
    if (!trimmed) {
      setError(gt`Type at least one letter.`);
      return;
    }
    const normalized = normalizeSelectionShortcut(trimmed);
    if (!normalized) {
      setError(gt`Use one short shortcut without spaces.`);
      return;
    }
    if (isTaken(normalized)) {
      setError(gt`That shortcut is already used.`);
      return;
    }
    onSave(normalized);
  };
  return (
    <div>
      <label className="px-1 text-xs font-medium" htmlFor="selection-quote-shortcut-input">
        <T>Typed shortcut</T>
      </label>
      <input
        id="selection-quote-shortcut-input"
        autoFocus
        value={value}
        maxLength={SELECTION_SHORTCUT_MAX_LENGTH}
        aria-invalid={error !== null || undefined}
        placeholder={gt`e.g. qq`}
        onChange={(event) => {
          setValue(event.currentTarget.value);
          setError(null);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing) {
            event.preventDefault();
            save();
          }
        }}
        className="mt-1 block w-full rounded-md border border-border bg-transparent px-2 py-1.5 text-sm outline-none placeholder:text-muted-foreground"
      />
      <p className="pt-1 text-xs text-muted-foreground">
        <T>While text is selected, typing this automatically adds the quote to the composer.</T>
      </p>
      {error ? (
        <p role="status" className="pt-1 text-xs text-destructive">
          {error}
        </p>
      ) : null}
      <EditorButtons
        onCancel={onCancel}
        {...(onRemove ? { onRemove } : {})}
        removeLabel={gt`Remove shortcut`}
        submitLabel={gt`Save`}
        onSubmit={save}
      />
    </div>
  );
}

function BookmarkEditor({
  initial,
  onSave,
  onRemove,
  onCancel,
}: {
  initial: string;
  onSave: (bookmark: string) => void;
  onRemove?: () => void;
  onCancel: () => void;
}) {
  const gt = useGT();
  const [value, setValue] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const save = () => {
    const normalized = normalizeSelectionBookmark(value);
    if (!normalized) {
      setError(gt`Type a symbol first.`);
      return;
    }
    onSave(normalized);
  };
  return (
    <div>
      <label className="px-1 text-xs font-medium" htmlFor="selection-quote-bookmark-input">
        <T>Bookmark symbol</T>
      </label>
      <input
        id="selection-quote-bookmark-input"
        autoFocus
        value={value}
        maxLength={SELECTION_BOOKMARK_MAX_LENGTH}
        aria-invalid={error !== null || undefined}
        placeholder={gt`e.g. ★`}
        onChange={(event) => {
          setValue(event.currentTarget.value);
          setError(null);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing) {
            event.preventDefault();
            save();
          }
        }}
        className="mt-1 block w-full rounded-md border border-border bg-transparent px-2 py-1.5 text-sm outline-none placeholder:text-muted-foreground"
      />
      <p className="pt-1 text-xs text-muted-foreground">
        <T>
          The symbol appears next to this quote in the selection row below the selected text, above
          the recent list.
        </T>
      </p>
      {error ? (
        <p role="status" className="pt-1 text-xs text-destructive">
          {error}
        </p>
      ) : null}
      <EditorButtons
        onCancel={onCancel}
        {...(onRemove ? { onRemove } : {})}
        removeLabel={gt`Remove bookmark`}
        submitLabel={gt`Save`}
        onSubmit={save}
      />
    </div>
  );
}

function ActionEditor({
  action,
  preferences,
  defaultLabel,
  isTaken,
  onSave,
  onRemoveShortcut,
  onCancel,
}: {
  action: "cite" | "ask";
  preferences: SelectionActionPreferences;
  defaultLabel: string;
  isTaken: (trigger: string) => boolean;
  onSave: (label: string, shortcut: string | undefined) => void;
  onRemoveShortcut?: () => void;
  onCancel: () => void;
}) {
  const gt = useGT();
  const [label, setLabel] = useState(
    action === "cite" ? preferences.citeLabel : preferences.askLabel,
  );
  const [shortcut, setShortcut] = useState(
    (action === "cite" ? preferences.citeShortcut : preferences.askShortcut) ?? "",
  );
  const [error, setError] = useState<string | null>(null);
  const save = () => {
    const trimmed = shortcut.trim();
    let normalized: string | undefined;
    if (trimmed) {
      normalized = normalizeSelectionShortcut(trimmed) || undefined;
      if (!normalized) {
        setError(gt`Use one short shortcut without spaces.`);
        return;
      }
      if (isTaken(normalized)) {
        setError(gt`That shortcut is already used.`);
        return;
      }
    }
    onSave(label.trim(), normalized);
  };
  const onEnter = (event: ReactKeyboardEvent) => {
    if (event.key === "Enter" && !event.nativeEvent.isComposing) {
      event.preventDefault();
      save();
    }
  };
  return (
    <div>
      <label className="px-1 text-xs font-medium" htmlFor="selection-action-label-input">
        <T>Button label</T>
      </label>
      <input
        id="selection-action-label-input"
        autoFocus
        value={label}
        maxLength={40}
        placeholder={defaultLabel}
        onChange={(event) => setLabel(event.currentTarget.value)}
        onKeyDown={onEnter}
        className="mt-1 block w-full rounded-md border border-border bg-transparent px-2 py-1.5 text-sm outline-none placeholder:text-muted-foreground"
      />
      <label
        className="mt-2 block px-1 text-xs font-medium"
        htmlFor="selection-action-shortcut-input"
      >
        <T>Typed shortcut</T>
      </label>
      <input
        id="selection-action-shortcut-input"
        value={shortcut}
        maxLength={SELECTION_SHORTCUT_MAX_LENGTH}
        aria-invalid={error !== null || undefined}
        placeholder={gt`e.g. qa`}
        onChange={(event) => {
          setShortcut(event.currentTarget.value);
          setError(null);
        }}
        onKeyDown={onEnter}
        className="mt-1 block w-full rounded-md border border-border bg-transparent px-2 py-1.5 text-sm outline-none placeholder:text-muted-foreground"
      />
      <p className="pt-1 text-xs text-muted-foreground">
        <T>
          While text is selected, typing this runs this button's action on that selection. Leave the
          label empty for the default.
        </T>
      </p>
      {error ? (
        <p role="status" className="pt-1 text-xs text-destructive">
          {error}
        </p>
      ) : null}
      <EditorButtons
        onCancel={onCancel}
        {...(onRemoveShortcut ? { onRemove: onRemoveShortcut } : {})}
        removeLabel={gt`Remove shortcut`}
        submitLabel={gt`Save`}
        onSubmit={save}
      />
    </div>
  );
}
