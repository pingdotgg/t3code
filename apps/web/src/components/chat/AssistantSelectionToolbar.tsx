import {
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  MessageId,
  type AssistantCitation,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { msg, useGT } from "gt-react";
import { m } from "~/i18n/messages";
import { CopyIcon, MessagesSquareIcon, TextQuoteIcon, Volume2Icon } from "lucide-react";
import { use, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { useStableCallback } from "~/hooks/useStableCallback";
import { shortcutLabelForCommand } from "~/keybindings";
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
import { primaryServerKeybindingsAtom } from "~/state/server";
import { Button } from "../ui/button";
import { Kbd } from "../ui/kbd";
import { usePortalContainer } from "../ui/portal-container";
import { toastManager } from "../ui/toast";
import { BackgroundThreadContext } from "./backgroundThread";

// The one visible selection toolbar registers its cite action here so the
// chat.citeSelection shortcut can reach it from the thread's key handler.
let activeCiteSelection: (() => boolean) | null = null;

/** True while an assistant passage is selected and citable; the `assistantSelection` when-context. */
export function hasCitableAssistantSelection(): boolean {
  return activeCiteSelection !== null;
}

/** Cites the selected assistant passage in the composer. Returns false when nothing was cited. */
export function citeAssistantSelection(): boolean {
  return activeCiteSelection?.() ?? false;
}

export function AssistantSelectionToolbar({
  viewport,
  threadRef,
  onCite,
  onAskInSideChat,
  readFromHere,
}: {
  viewport: HTMLElement | null;
  threadRef: ScopedThreadRef;
  onCite?: (citation: AssistantCitation, sourceAnchor: AssistantCitationSourceAnchor) => boolean;
  /** Starts a side chat whose unsent draft cites the selection; false keeps the selection. */
  onAskInSideChat?: (citation: AssistantCitation) => boolean;
  /** Reads a reply aloud from the start of the selection. */
  readFromHere?: {
    readonly canRead: (messageId: MessageId) => boolean;
    readonly read: (messageId: MessageId, node: Node, offset: number) => void;
  };
}) {
  const backgroundThread = use(BackgroundThreadContext);
  const [selection, setSelection] = useState<{
    citation: AssistantCitation;
    placement: Pick<
      Parameters<typeof resolveSelectionToolbarPosition>[0],
      "bounds" | "selection" | "anchorLeft"
    >;
    sourceAnchor: AssistantCitationSourceAnchor;
  } | null>(null);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const actionsRef = useRef<ReturnType<typeof observeSelectionActions> | null>(null);
  const gt = useGT();
  const view = useOwnerWindow();
  const portalContainer = usePortalContainer();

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
    if (!viewport || backgroundThread) return;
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
      const firstAction = toolbar.querySelector<HTMLButtonElement>("button:enabled");
      if (!firstAction) return;
      event.preventDefault();
      event.stopPropagation();
      firstAction.focus({ preventScroll: true });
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

  const tooLong = selection
    ? selection.citation.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH
    : false;
  const dismiss = () => {
    actionsRef.current?.cancel();
    setSelection(null);
  };
  const cite = () => {
    if (!selection || tooLong || !onCite?.(selection.citation, selection.sourceAnchor))
      return false;
    view.getSelection()?.removeAllRanges();
    dismiss();
    return true;
  };
  const citeStable = useStableCallback(cite);
  const citable = selection !== null && !tooLong && !backgroundThread && onCite !== undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the foreground selection's cite action for the chat keyboard shortcut and releases it on cleanup
  useEffect(() => {
    if (!citable) return;
    const action = () => citeStable();
    activeCiteSelection = action;
    return () => {
      if (activeCiteSelection === action) activeCiteSelection = null;
    };
  }, [citable, citeStable]);

  if (!selection || backgroundThread) return null;
  const askInSideChat = () => {
    if (tooLong || !onAskInSideChat?.(selection.citation)) return;
    view.getSelection()?.removeAllRanges();
    dismiss();
  };
  const { messageId } = selection.citation;
  const readable = readFromHere?.canRead(messageId) === true;
  if (!onCite && !onAskInSideChat && !readable) return null;
  const read = () => {
    const { range } = selection.sourceAnchor;
    readFromHere?.read(messageId, range.startContainer, range.startOffset);
    view.getSelection()?.removeAllRanges();
    dismiss();
  };
  const copy = () => {
    const text = view.getSelection()?.toString() || selection.citation.text;
    // The native copy runs the chat's copy handlers, so markdown and citations copy like Mod+C.
    const copied = (() => {
      try {
        return view.document.execCommand("copy");
      } catch {
        return false;
      }
    })();
    const done = () => {
      toastManager.add({ type: "success", title: m(msg("Copied to clipboard")) });
      dismiss();
    };
    if (copied) {
      done();
      return;
    }
    void writeTextToClipboard(text, {
      target: "selection",
      unavailableMessage: msg("Clipboard API is unavailable while copying text."),
      failureMessage: msg("Failed to copy text to the clipboard."),
    }).then(done, (error: unknown) => {
      toastManager.add({
        type: "error",
        title: gt`Could not copy selection`,
        description: error instanceof Error ? error.message : gt`An error occurred.`,
      });
    });
  };
  const citeShortcut = shortcutLabelForCommand(keybindings, "chat.citeSelection", {
    context: { assistantSelection: true },
  });
  return createPortal(
    <div
      ref={toolbarRef}
      role="toolbar"
      aria-label={gt`Selection actions`}
      className="fixed z-50 flex min-h-8 flex-wrap items-center gap-0.5 rounded-project-icon surface-popover p-0.75"
      onPointerDown={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          dismiss();
        }
      }}
    >
      {/* Cite is the toolbar's primary action, so it sits on the selected fill. */}
      {onCite ? (
        <>
          <span className={tooLong ? "flex" : "flex rounded-control surface-selected-soft"}>
            <Button
              variant="ghost"
              size="xs"
              disabled={tooLong}
              aria-label={
                tooLong ? gt`Selection is too long to cite` : gt`Cite selection in composer`
              }
              aria-keyshortcuts={citeShortcut ?? undefined}
              onClick={cite}
            >
              <TextQuoteIcon aria-hidden="true" />
              {tooLong ? gt`Shorten selection` : gt`Cite in composer`}
              {!tooLong && citeShortcut ? <Kbd>{citeShortcut}</Kbd> : null}
            </Button>
          </span>
          <span aria-hidden="true" className="h-4 w-px shrink-0 bg-divider" />
        </>
      ) : null}
      {onAskInSideChat ? (
        <>
          <Button variant="ghost" size="xs" disabled={tooLong} onClick={askInSideChat}>
            <MessagesSquareIcon aria-hidden="true" />
            {gt`Ask in side chat`}
          </Button>
          <span aria-hidden="true" className="h-4 w-px shrink-0 bg-divider" />
        </>
      ) : null}
      <Button variant="ghost" size="xs" onClick={copy}>
        <CopyIcon aria-hidden="true" />
        {gt({ context: "verb, copies text to the clipboard" })`Copy`}
      </Button>
      {readable ? (
        <>
          <span aria-hidden="true" className="h-4 w-px shrink-0 bg-divider" />
          <Button variant="ghost" size="xs" onClick={read}>
            <Volume2Icon aria-hidden="true" />
            {gt`Read from here`}
          </Button>
        </>
      ) : null}
    </div>,
    portalContainer ?? document.body,
  );
}
