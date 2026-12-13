import { useAtomValue } from "@effect/atom-react";
import { resolveShortcutCommand, type ShortcutMatchContext } from "~/keybindings";
import { isEditableFocused } from "~/lib/editableFocus";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { acceptSnapshot } from "~/lib/citationSnapshots";
import { stageMessage } from "~/lib/messageSnapshot";
import { subscribeExternalSelection } from "~/lib/externalSelection";
import { selectionActions } from "~/lib/quoteActions";
import {
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  MessageId,
  type AssistantCitation,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { withAssistantCitationComment } from "@t3tools/shared/assistantCitations";
import { useGT } from "gt-react";
import {
  EllipsisIcon,
  HeartIcon,
  ThumbsDownIcon,
  BookmarkPlusIcon,
  MessageCircleIcon,
  MessagesSquareIcon,
  QuoteIcon,
  ThumbsUpIcon,
  Trash2Icon,
  Volume2Icon,
  type LucideIcon,
} from "lucide-react";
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
import {
  captureAssistantTextSelection,
  type AssistantCitationSourceAnchor,
} from "~/lib/assistantTextSelection";
import { useOwnerWindow } from "~/lib/ownerWindow";
import {
  type SelectionReleasePoint,
  isSelectionRectVisible,
  observeSelectionActions,
  resolveSelectionToolbarMaxWidth,
  resolveSelectionToolbarPosition,
} from "~/lib/selectionActions";
import { useSnippetBoxStore } from "~/state/snippetBoxStore";
import { observeAssistantCitationCommentSource } from "./AssistantCitationSource";
import { usePassageFeedbackStore, type Rating } from "~/state/passageFeedbackStore";
import { Menu, MenuTrigger, MenuItem, MenuPopup, MenuSeparator } from "../ui/menu";
import { PortalContainerContext, usePortalContainer } from "../ui/portal-container";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipProvider, TooltipTrigger } from "../ui/tooltip";
import { SnippetTitleField } from "./SnippetTitleField";
import { nearbySnippetHeading } from "~/lib/snippetTitle";
import { AssistantCitationCommentEditor } from "./AssistantCitationCommentEditor";
import { BackgroundThreadContext, HiddenThreadContext } from "./backgroundThread";

function SelectionIconAction({
  icon: Icon,
  label,
  tooltip,
  disabled = false,
  citeAction,
  onClick,
}: {
  readonly icon: LucideIcon;
  readonly label: string;
  readonly tooltip: ReactNode;
  readonly disabled?: boolean;
  readonly citeAction?: "enabled" | "disabled" | undefined;
  readonly onClick: () => void;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        disabled={disabled}
        render={
          <button
            type="button"
            disabled={disabled}
            data-assistant-cite-action={citeAction}
            aria-label={label}
            onClick={onClick}
            className="flex h-full w-[25px] cursor-pointer items-center justify-center text-foreground outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-64"
          >
            <Icon aria-hidden="true" className="size-3.5 text-muted-foreground" />
          </button>
        }
      />
      <TooltipPopup side="bottom" sideOffset={6}>
        {tooltip}
      </TooltipPopup>
    </Tooltip>
  );
}

export function AssistantSelectionToolbar({
  viewport,
  threadRef,
  onCite,
  getShortcutContext,
  onAskInSideChat,
  readFromHere,
}: {
  viewport: HTMLElement | null;
  threadRef: ScopedThreadRef;
  getShortcutContext?: (target?: EventTarget | null) => ShortcutMatchContext;
  onCite?: (citation: AssistantCitation, sourceAnchor?: AssistantCitationSourceAnchor) => boolean;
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
    sourceAnchor?: AssistantCitationSourceAnchor;
    external?: HTMLElement;
    lineComment?: (() => void) | undefined;
  } | null>(null);
  const [customTitle, setCustomTitle] = useState("");
  const [editor, setEditor] = useState<Rating | "snippet" | null>(null);
  const saveEditorOpen = editor !== null;
  const [menuHost, setMenuHost] = useState<HTMLDivElement | null>(null);
  const [menuSide, setMenuSide] = useState<"top" | "bottom">("top");
  const saveEditorOpenRef = useRef(false);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const commentInputRef = useRef<HTMLTextAreaElement>(null);
  const actionsRef = useRef<ReturnType<typeof observeSelectionActions> | null>(null);
  const backgroundThread = use(BackgroundThreadContext);
  const hiddenThread = use(HiddenThreadContext);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const gt = useGT();
  const view = useOwnerWindow();
  const portalContainer = usePortalContainer();
  const handleCiteShortcut = useEffectEvent((event: KeyboardEvent) => {
    if (event.isComposing || event.defaultPrevented || event.keyCode === 229) return;
    const button = toolbarRef.current?.querySelector<HTMLButtonElement>(
      '[data-assistant-cite-action="enabled"]',
    );
    if (!button) return;
    const context = getShortcutContext?.(event.target) ?? {
      editableFocus: isEditableFocused(event.target),
    };
    if (resolveShortcutCommand(event, keybindings, { context }) !== "chat.citeSelection") return;
    // A screen reader can select a passage while focus stays in the composer.
    if (
      context.editableFocus &&
      !selection?.external?.isConnected &&
      !(viewport && captureAssistantTextSelection(viewport, view.getSelection()))
    )
      return;
    event.preventDefault();
    event.stopPropagation();
    button.click();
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves DOM focus into the editor when the save action opens it
  useEffect(() => {
    if (saveEditorOpen) commentInputRef.current?.focus({ preventScroll: true });
  }, [saveEditorOpen]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to document selectionchange and keydown to track text selections in the viewport
  useEffect(() => {
    if (!viewport) return;
    let external: HTMLElement | null = null;
    const clear = () => {
      external = null;
      saveEditorOpenRef.current = false;
      setEditor(null);
      setSelection(null);
    };
    const update = (release?: SelectionReleasePoint) => {
      if (saveEditorOpenRef.current || external) return;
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
      saveEditorOpenRef.current = false;
      setEditor(null);
      setSelection({
        sourceAnchor: { source: captured.source, range: captured.range, viewport },
        citation: stageMessage(
          {
            version: 1,
            ...threadRef,
            messageId: MessageId.make(messageId),
            ...captured.selector,
          },
          captured.source,
          captured.range,
        ),
        placement: {
          bounds: viewportRect,
          selection: rect,
          anchorLeft: release?.x ?? captured.source.getBoundingClientRect().left,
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
    const unsubscribe = subscribeExternalSelection(
      viewport,
      threadRef,
      ({ element, citation, rect, bounds: sourceBounds, placementBounds, lineComment }) => {
        if (saveEditorOpenRef.current) return;
        if (!citation || !rect) {
          if (external === element) clear();
          return;
        }
        const bounds = sourceBounds ?? new DOMRect(0, 0, view.innerWidth, view.innerHeight);
        if (!isSelectionRectVisible(rect, [bounds])) return;
        actions.cancel();
        external = element;
        setEditor(null);
        setSelection({
          citation,
          external: element,
          lineComment,
          placement: { bounds: placementBounds ?? bounds, selection: rect, anchorLeft: rect.left },
        });
      },
    );
    const focusActions = (event: KeyboardEvent) => {
      handleCiteShortcut(event);
      if (backgroundThread || event.defaultPrevented) return;
      const toolbar = toolbarRef.current;
      // Read the live range: the first keystroke can precede the toolbar's scheduled paint.
      if (
        onCite &&
        !saveEditorOpenRef.current &&
        !event.defaultPrevented &&
        !event.isComposing &&
        event.keyCode !== 229 &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.repeat &&
        event.key.trim() &&
        Array.from(event.key).length === 1 &&
        !event
          .composedPath()
          .some((node) =>
            (node as HTMLElement).matches?.(
              "input, textarea, select, button, [role=textbox], [role=dialog], [contenteditable]:not([contenteditable=false])",
            ),
          )
      ) {
        const captured = captureAssistantTextSelection(viewport, view.getSelection());
        const id = captured?.source.dataset.assistantCitationSource;
        if (
          captured &&
          id &&
          captured.selector.text.length <= ASSISTANT_CITATION_MAX_TEXT_LENGTH &&
          acceptSnapshot(
            stageMessage(
              {
                version: 1,
                ...threadRef,
                messageId: MessageId.make(id),
                ...captured.selector,
              },
              captured.source,
              captured.range,
            ),
            (value) =>
              onCite(
                { ...value, comment: event.key },
                { source: captured.source, range: captured.range, viewport },
              ),
          )
        ) {
          event.preventDefault();
          event.stopPropagation();
          view.getSelection()?.removeAllRanges();
          actions.cancel();
          clear();
          return;
        }
      }
      if (
        event.key !== "Tab" ||
        event.shiftKey ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.isComposing ||
        event.defaultPrevented ||
        !toolbar ||
        toolbar.contains(event.target as Node)
      ) {
        return;
      }
      const action = toolbar.querySelector<HTMLButtonElement>("button:enabled");
      if (!action) return;
      event.preventDefault();
      event.stopPropagation();
      action.focus({ preventScroll: true });
    };
    // Visible side chats own Cite, but only the foreground chat handles typing and Tab.
    if (!hiddenThread) view.document.addEventListener("keydown", focusActions, true);
    view.document.addEventListener("selectionchange", actions.selectionChanged);
    return () => {
      view.document.removeEventListener("keydown", focusActions, true);
      view.document.removeEventListener("selectionchange", actions.selectionChanged);
      unsubscribe();
      actions.dispose();
      actionsRef.current = null;
    };
  }, [backgroundThread, hiddenThread, onCite, threadRef, view, viewport]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- paint the source range while focus is in the feedback editor
  useLayoutEffect(() => {
    if (!selection?.sourceAnchor || !editor || editor === "snippet") return;
    return observeAssistantCitationCommentSource({
      anchor: selection.sourceAnchor,
      citation: selection.citation,
      onUnavailable: () => {
        saveEditorOpenRef.current = false;
        setEditor(null);
        setSelection(null);
      },
    });
  }, [editor, selection]);
  if (!selection) return null;
  const { tooLong, supports } = selectionActions(selection.citation, {
    composer: !!onCite,
    sideChat: !!onAskInSideChat,
    speech:
      !!selection.sourceAnchor &&
      !selection.citation.source &&
      readFromHere?.canRead(selection.citation.messageId) === true,
  });
  const accept = () => selection.external?.dispatchEvent(new Event("t3-citation-accepted"));
  const dismiss = () => {
    saveEditorOpenRef.current = false;
    setEditor(null);
    actionsRef.current?.cancel();
    setSelection(null);
  };
  const addFeedback = (comment: string) => {
    if (
      tooLong ||
      !onCite ||
      !acceptSnapshot(selection.citation, (value) =>
        onCite(withAssistantCitationComment(value, comment)),
      )
    )
      return;
    accept();
    if (viewport?.contains(view.getSelection()?.anchorNode ?? null))
      view.getSelection()?.removeAllRanges();
    dismiss();
  };
  const openSaveEditor = (kind: Rating | "snippet") => {
    saveEditorOpenRef.current = true;
    setCustomTitle("");
    setEditor(kind);
  };
  const closeSaveEditor = () => {
    saveEditorOpenRef.current = false;
    setEditor(null);
  };
  const cite = () => {
    if (
      tooLong ||
      !onCite ||
      !acceptSnapshot(selection.citation, (value) => onCite(value, selection.sourceAnchor))
    )
      return false;
    accept();
    view.getSelection()?.removeAllRanges();
    dismiss();
    return true;
  };
  const askInSideChat = () => {
    if (tooLong || !onAskInSideChat || !acceptSnapshot(selection.citation, onAskInSideChat)) return;
    accept();
    view.getSelection()?.removeAllRanges();
    dismiss();
  };
  const { messageId } = selection.citation;
  const readable = supports("read");
  const overflow = Number(supports("sideChat")) + Number(readable) + (supports("rate") ? 2 : 0);
  const read = () => {
    if (!selection.sourceAnchor) return;
    const { range } = selection.sourceAnchor;
    readFromHere?.read(messageId, range.startContainer, range.startOffset);
    view.getSelection()?.removeAllRanges();
    dismiss();
  };
  const heading =
    editor === "snippet" && selection.sourceAnchor
      ? nearbySnippetHeading(selection.sourceAnchor.source, selection.sourceAnchor.range)
      : selection.citation.source?.title;
  const saveSnippet = (comment: string) => {
    const added = acceptSnapshot(selection.citation, (value) => {
      const citation = withAssistantCitationComment(value, comment);
      return !!useSnippetBoxStore.getState().addSnippet(threadRef, {
        text: citation.text,
        source: "chat",
        ...(heading ? { heading } : {}),
        ...(customTitle ? { title: customTitle } : {}),
        citation,
      });
    });
    if (!added) return false;
    toastManager.add({
      title: gt`Saved snippet to session box`,
      type: "success",
    });
    view.getSelection()?.removeAllRanges();
    dismiss();
    return true;
  };
  return createPortal(
    <div
      data-selection-actions=""
      ref={toolbarRef}
      className="fixed z-50 flex max-w-[calc(100vw-1rem)] items-center gap-1"
      onPointerDown={
        saveEditorOpen
          ? undefined
          : (event) => {
              if (
                !(event.target as Element).closest(
                  "[data-slot=menu-trigger], [data-slot=menu-popup]",
                )
              )
                event.preventDefault();
            }
      }
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape" && !event.defaultPrevented && !event.nativeEvent.isComposing) {
          event.preventDefault();
          dismiss();
        }
      }}
    >
      {saveEditorOpen ? (
        <div className="dropdown-glass w-80 max-w-[calc(100vw-2rem)] rounded-lg px-3 py-2 shadow-xl">
          <AssistantCitationCommentEditor
            citation={selection.citation}
            footerStart={
              editor === "snippet" && (
                <SnippetTitleField
                  title={customTitle || heading || gt`Message`}
                  onCommit={setCustomTitle}
                />
              )
            }
            inputRef={commentInputRef}
            onSubmit={
              editor === "snippet"
                ? saveSnippet
                : (comment) => {
                    if (!editor) return false;
                    const saved = acceptSnapshot(
                      selection.citation,
                      (value) =>
                        !!usePassageFeedbackStore
                          .getState()
                          .save(withAssistantCitationComment(value, comment), editor),
                    );
                    if (!saved) {
                      toastManager.add({ type: "error", title: gt`Could not save feedback` });
                      return false;
                    }
                    view.getSelection()?.removeAllRanges();
                    dismiss();
                    return true;
                  }
            }
            onCancel={closeSaveEditor}
          />
        </div>
      ) : (
        <TooltipProvider delay={250} closeDelay={0} timeout={400}>
          <div
            role="toolbar"
            aria-label={gt`Selection actions`}
            className="surface-glass flex h-7 overflow-hidden rounded-full border border-border/60 shadow-sm sm:h-6"
          >
            {supports("cite") ? (
              <SelectionIconAction
                icon={QuoteIcon}
                citeAction={hiddenThread ? undefined : tooLong ? "disabled" : "enabled"}
                disabled={tooLong}
                label={tooLong ? gt`Selection is too long to cite` : gt`Cite selection`}
                tooltip={tooLong ? gt`Shorten selection` : gt`Cite selection`}
                onClick={cite}
              />
            ) : null}
            {selection.lineComment ? (
              <SelectionIconAction
                icon={MessageCircleIcon}
                label={gt`Comment on selected lines`}
                tooltip={gt`Comment on selected lines`}
                onClick={() => {
                  accept();
                  dismiss();
                  selection.lineComment?.();
                }}
              />
            ) : null}
            <SelectionIconAction
              icon={BookmarkPlusIcon}
              disabled={tooLong}
              label={gt`Save snippet`}
              tooltip={gt`Save snippet`}
              onClick={() => openSaveEditor("snippet")}
            />
            {supports("comment") ? (
              <>
                <SelectionIconAction
                  icon={HeartIcon}
                  disabled={tooLong}
                  label={gt`This part is good`}
                  tooltip={gt`This part is good`}
                  onClick={() => addFeedback(gt`This part is good.`)}
                />
                <SelectionIconAction
                  icon={Trash2Icon}
                  disabled={tooLong}
                  label={gt`Request deletion`}
                  tooltip={gt`Request deletion`}
                  onClick={() => addFeedback(gt`Delete this part.`)}
                />
              </>
            ) : null}
            {overflow === 1 &&
              (readable ? (
                <SelectionIconAction
                  icon={Volume2Icon}
                  label={gt`Read from here`}
                  tooltip={gt`Read from here`}
                  onClick={read}
                />
              ) : (
                <SelectionIconAction
                  icon={MessagesSquareIcon}
                  disabled={tooLong}
                  label={gt`Ask in side chat`}
                  tooltip={gt`Ask in side chat`}
                  onClick={askInSideChat}
                />
              ))}
            {overflow > 1 && (
              <PortalContainerContext value={menuHost ?? undefined}>
                <Menu
                  modal={false}
                  onOpenChange={(open) => {
                    if (open && toolbarRef.current)
                      setMenuSide(
                        toolbarRef.current.getBoundingClientRect().bottom <=
                          selection.placement.selection.top
                          ? "top"
                          : "bottom",
                      );
                  }}
                >
                  <MenuTrigger
                    aria-label={gt`More actions`}
                    className="flex h-full w-[25px] items-center justify-center"
                  >
                    <EllipsisIcon className="size-3.5 text-muted-foreground" />
                  </MenuTrigger>
                  <MenuPopup
                    width="content"
                    side={menuSide}
                    align="end"
                    collisionBoundary={selection.external ? undefined : (viewport ?? undefined)}
                  >
                    {supports("sideChat") && (
                      <MenuItem disabled={tooLong} onClick={askInSideChat}>
                        <MessagesSquareIcon />
                        {gt`Ask in side chat`}
                      </MenuItem>
                    )}
                    {readable && (
                      <MenuItem onClick={read}>
                        <Volume2Icon />
                        {gt`Read from here`}
                      </MenuItem>
                    )}
                    {supports("rate") && (
                      <>
                        {(onAskInSideChat || readable) && <MenuSeparator />}
                        <MenuItem disabled={tooLong} onClick={() => openSaveEditor("helpful")}>
                          <ThumbsUpIcon />
                          {gt`Mark as helpful`}
                        </MenuItem>
                        <MenuItem disabled={tooLong} onClick={() => openSaveEditor("unhelpful")}>
                          <ThumbsDownIcon />
                          {gt`Mark as unhelpful`}
                        </MenuItem>
                      </>
                    )}
                  </MenuPopup>
                </Menu>
              </PortalContainerContext>
            )}
          </div>
        </TooltipProvider>
      )}
      <div ref={setMenuHost} className="contents" />
    </div>,
    selection.external?.closest<HTMLElement>("[data-citation-portal]") ??
      portalContainer ??
      view.document.body,
  );
}
