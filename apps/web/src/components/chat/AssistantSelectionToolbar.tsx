import {
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  MessageId,
  type AssistantCitation,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
<<<<<<< HEAD
import { MessageSquareTextIcon, QuoteIcon } from "lucide-react";
||||||| 163c174803
import { QuoteIcon } from "lucide-react";
=======
import { MessagesSquareIcon, QuoteIcon, Volume2Icon } from "lucide-react";
>>>>>>> 48308f146c
import { use, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  captureAssistantTextSelection,
  type AssistantCitationSourceAnchor,
} from "~/lib/assistantTextSelection";
import {
  isSelectionRectVisible,
  observeSelectionActions,
  resolveSelectionToolbarMaxWidth,
  resolveSelectionToolbarPosition,
} from "~/lib/selectionActions";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { Button } from "../ui/button";
<<<<<<< HEAD
import { Group } from "../ui/group";
||||||| 163c174803
=======
import { usePortalContainer } from "../ui/portal-container";
>>>>>>> 48308f146c
import { BackgroundThreadContext } from "./backgroundThread";

export function AssistantSelectionToolbar({
  viewport,
  threadRef,
  onCite,
  onAskInSideChat,
  readFromHere,
}: {
  viewport: HTMLElement | null;
  threadRef: ScopedThreadRef;
<<<<<<< HEAD
  onCite: (
    citation: AssistantCitation,
    sourceAnchor: AssistantCitationSourceAnchor,
    intent: "cite" | "comment",
  ) => boolean;
||||||| 163c174803
  onCite: (citation: AssistantCitation, sourceAnchor: AssistantCitationSourceAnchor) => boolean;
=======
  onCite?: (citation: AssistantCitation, sourceAnchor: AssistantCitationSourceAnchor) => boolean;
  /** Starts a side chat whose unsent draft cites the selection; false keeps the selection. */
  onAskInSideChat?: (citation: AssistantCitation) => boolean;
  /** Reads a reply aloud from the start of the selection. */
  readFromHere?: {
    readonly canRead: (messageId: MessageId) => boolean;
    readonly read: (messageId: MessageId, node: Node, offset: number) => void;
  };
>>>>>>> 48308f146c
}) {
  const gt = useGT();
  const [selection, setSelection] = useState<{
    citation: AssistantCitation;
    placement: Pick<
      Parameters<typeof resolveSelectionToolbarPosition>[0],
      "bounds" | "selection" | "anchorLeft"
    >;
    sourceAnchor: AssistantCitationSourceAnchor;
  } | null>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const actionsRef = useRef<ReturnType<typeof observeSelectionActions> | null>(null);
  const backgroundThread = use(BackgroundThreadContext);
<<<<<<< HEAD
||||||| 163c174803
  const gt = useGT();
=======
  const gt = useGT();
  const view = useOwnerWindow();
  const portalContainer = usePortalContainer();
>>>>>>> 48308f146c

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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to document selectionchange and keydown to track text selections in the viewport
  useEffect(() => {
    if (!viewport) return;
    const clear = () => setSelection(null);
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
    const focusActions = (event: KeyboardEvent) => {
      const toolbar = toolbarRef.current;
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
<<<<<<< HEAD
      const first = toolbar.querySelector<HTMLButtonElement>("button:not(:disabled)");
      if (!first) return;
||||||| 163c174803
      if (toolbar.disabled) return;
=======
      const action = toolbar.querySelector<HTMLButtonElement>("button:enabled");
      if (!action) return;
>>>>>>> 48308f146c
      event.preventDefault();
      event.stopPropagation();
<<<<<<< HEAD
      first.focus({ preventScroll: true });
||||||| 163c174803
      toolbar.focus({ preventScroll: true });
=======
      action.focus({ preventScroll: true });
>>>>>>> 48308f146c
    };
    // Tab belongs to the foreground chat; a background timeline only follows its selection.
    if (!backgroundThread) view.document.addEventListener("keydown", focusActions, true);
    view.document.addEventListener("selectionchange", actions.selectionChanged);
    return () => {
      view.document.removeEventListener("keydown", focusActions, true);
      view.document.removeEventListener("selectionchange", actions.selectionChanged);
      actions.dispose();
      actionsRef.current = null;
    };
  }, [backgroundThread, threadRef, view, viewport]);

  if (!selection) return null;
  const tooLong = selection.citation.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH;
  const dismiss = () => {
    actionsRef.current?.cancel();
    setSelection(null);
  };
<<<<<<< HEAD
  const choose = (intent: "cite" | "comment") => {
    if (tooLong || !onCite(selection.citation, selection.sourceAnchor, intent)) return;
    window.getSelection()?.removeAllRanges();
||||||| 163c174803
  const cite = () => {
    if (tooLong || !onCite(selection.citation, selection.sourceAnchor)) return false;
    window.getSelection()?.removeAllRanges();
=======
  const cite = () => {
    if (tooLong || !onCite?.(selection.citation, selection.sourceAnchor)) return false;
    view.getSelection()?.removeAllRanges();
>>>>>>> 48308f146c
    dismiss();
  };
  const askInSideChat = () => {
    if (tooLong || !onAskInSideChat?.(selection.citation)) return;
    view.getSelection()?.removeAllRanges();
    dismiss();
  };
  const { messageId } = selection.citation;
  const readable = readFromHere?.canRead(messageId) === true;
  const read = () => {
    const { range } = selection.sourceAnchor;
    readFromHere?.read(messageId, range.startContainer, range.startOffset);
    view.getSelection()?.removeAllRanges();
    dismiss();
  };
  if (!onCite && !onAskInSideChat && !readable) return null;
  return createPortal(
<<<<<<< HEAD
    <Group
||||||| 163c174803
    <Button
=======
    <div
>>>>>>> 48308f146c
      ref={toolbarRef}
<<<<<<< HEAD
      aria-label={gt("Selected text")}
      className="fixed z-50 max-w-[calc(100vw-1rem)]"
      style={{ left: selection.position.x, top: selection.position.y }}
||||||| 163c174803
      type="button"
      size="xs"
      variant="glass"
      disabled={tooLong}
      aria-label={tooLong ? gt("Selection is too long to cite") : gt("Cite selection in composer")}
      className="fixed z-50 max-w-[calc(100vw-1rem)]"
      style={{ left: selection.position.x, top: selection.position.y }}
=======
      role="toolbar"
      aria-label={gt`Selection actions`}
      className="fixed z-50 flex flex-wrap gap-0.5 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
>>>>>>> 48308f146c
      onPointerDown={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          dismiss();
        }
      }}
    >
<<<<<<< HEAD
      <Button
        size="xs"
        variant="glass"
        disabled={tooLong}
        aria-label={
          tooLong ? gt("Selection is too long to cite") : gt("Cite selection in composer")
        }
        onClick={() => choose("cite")}
      >
        <QuoteIcon aria-hidden="true" className="size-3.5" />
        {tooLong
          ? gt("Shorten selection")
          : gt("Cite", { $context: "verb, button that quotes the selected text" })}
      </Button>
      <Button
        size="xs"
        variant="glass"
        disabled={tooLong}
        aria-label={gt("Comment on selection")}
        onClick={() => choose("comment")}
      >
        <MessageSquareTextIcon aria-hidden="true" className="size-3.5" />
        {gt("Comment")}
      </Button>
    </Group>,
    document.body,
||||||| 163c174803
      <QuoteIcon aria-hidden="true" className="size-3.5" />
      {tooLong
        ? gt("Shorten selection")
        : gt("Cite", { $context: "verb, button that quotes the selected text" })}
    </Button>,
    document.body,
=======
      {onCite ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={tooLong}
          aria-label={tooLong ? gt`Selection is too long to cite` : gt`Cite selection in composer`}
          onClick={cite}
        >
          <QuoteIcon aria-hidden="true" />
          {tooLong
            ? gt`Shorten selection`
            : gt({ context: "verb, button that quotes the selected text" })`Cite`}
        </Button>
      ) : null}
      {onAskInSideChat ? (
        <Button type="button" size="sm" variant="ghost" disabled={tooLong} onClick={askInSideChat}>
          <MessagesSquareIcon aria-hidden="true" />
          {gt`Ask in side chat`}
        </Button>
      ) : null}
      {readable ? (
        <Button type="button" size="sm" variant="ghost" onClick={read}>
          <Volume2Icon aria-hidden="true" />
          {gt`Read from here`}
        </Button>
      ) : null}
    </div>,
    portalContainer ?? document.body,
>>>>>>> 48308f146c
  );
}
