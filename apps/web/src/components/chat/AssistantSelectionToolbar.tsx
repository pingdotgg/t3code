import { useAtomValue } from "@effect/atom-react";
import {
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  type AssistantCitation,
} from "@t3tools/contracts/assistantCitations";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import { MessagesSquareIcon, QuoteIcon, Volume2Icon } from "lucide-react";
import {
  type MouseEvent,
  use,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useClientSettings } from "~/hooks/useSettings";
import { resolveShortcutCommand, type ShortcutMatchContext } from "~/keybindings";
import {
  captureAssistantTextSelection,
  captureUserTextSelection,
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
import { useOwnerWindow } from "~/lib/ownerWindow";
import { serializeSelectionRangeToMarkdown } from "@t3tools/shared/markdownClipboard";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { Button } from "../ui/button";
import { usePortalContainer } from "../ui/portal-container";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { BackgroundThreadContext, HiddenThreadContext } from "./backgroundThread";

type ToolbarPlacement = Pick<
  Parameters<typeof resolveSelectionToolbarPosition>[0],
  "bounds" | "selection" | "anchorLeft" | "release"
>;

type CapturedSelection =
  | {
      readonly kind: "assistant";
      readonly citation: AssistantCitation;
      readonly placement: ToolbarPlacement;
      readonly sourceAnchor: AssistantCitationSourceAnchor;
    }
  | {
      readonly kind: "user";
      readonly range: Range;
      readonly placement: ToolbarPlacement;
    };

export function AssistantSelectionToolbar({
  viewport,
  isWorking,
  threadRef,
  onCite,
  onQuoteMarkdown,
  getShortcutContext,
  onAskInSideChat,
  readFromHere,
}: {
  viewport: HTMLElement | null;
  isWorking: boolean;
  threadRef: ScopedThreadRef;
  onCite?: (citation: AssistantCitation, sourceAnchor: AssistantCitationSourceAnchor) => boolean;
  onQuoteMarkdown?: (markdown: string) => boolean;
  getShortcutContext?: ((target?: EventTarget | null) => ShortcutMatchContext) | undefined;
  /** Starts a side chat whose unsent draft cites the selection; false keeps the selection. */
  onAskInSideChat?: (citation: AssistantCitation) => boolean;
  /** Reads a reply aloud from the start of the selection. */
  readFromHere?: {
    readonly canRead: (messageId: MessageId) => boolean;
    readonly read: (messageId: MessageId, node: Node, offset: number) => void;
  };
}) {
  const [selection, setSelection] = useState<CapturedSelection | null>(null);
  const selectionQuoteStyle = useClientSettings((settings) => settings.selectionQuoteStyle);
  const quoteAsMarkdown = selectionQuoteStyle === "markdown" && onQuoteMarkdown !== undefined;
  const toolbarRef = useRef<HTMLDivElement>(null);
  const citeButtonRef = useRef<HTMLButtonElement>(null);
  const actionsRef = useRef<ReturnType<typeof observeSelectionActions> | null>(null);
  const backgroundThread = use(BackgroundThreadContext);
  const hiddenThread = use(HiddenThreadContext);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const gt = useGT();
  const view = useOwnerWindow();
  const portalContainer = usePortalContainer();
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
          (viewport !== null &&
            (captureAssistantTextSelection(viewport, view.getSelection()) !== null ||
              (quoteAsMarkdown &&
                captureUserTextSelection(viewport, view.getSelection()) !== null))))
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
    const clear = () => setSelection(null);
    const update = (release: SelectionPoint | null) => {
      const nativeSelection = view.getSelection();
      const assistantCaptured = captureAssistantTextSelection(viewport, nativeSelection);
      const messageId = assistantCaptured?.source.dataset.assistantCitationSource;
      const userCaptured =
        !assistantCaptured && quoteAsMarkdown
          ? captureUserTextSelection(viewport, nativeSelection)
          : null;
      const capturedRange =
        assistantCaptured && messageId ? assistantCaptured.range : (userCaptured?.range ?? null);
      const capturedSource =
        assistantCaptured && messageId ? assistantCaptured.source : (userCaptured?.source ?? null);
      if (!capturedRange || !capturedSource) {
        clear();
        return;
      }
      const rect = capturedRange.getBoundingClientRect();
      const viewportRect = viewport.getBoundingClientRect();
      if (!isSelectionRectVisible(rect, [viewportRect])) {
        clear();
        return;
      }
      // A selection can cross blocks with different clipping ancestors.
      const common = capturedRange.commonAncestorContainer;
      const walker = view.document.createTreeWalker(common, NodeFilter.SHOW_TEXT);
      let node = common.nodeType === Node.TEXT_NODE ? common : walker.nextNode();
      let visible = false;
      for (; node && !visible; node = walker.nextNode()) {
        if (!capturedRange.intersectsNode(node)) continue;
        if (node.parentElement && getComputedStyle(node.parentElement).userSelect === "none")
          continue;
        const fragment = view.document.createRange();
        fragment.selectNodeContents(node);
        if (node === capturedRange.startContainer) {
          fragment.setStart(node, capturedRange.startOffset);
        }
        if (node === capturedRange.endContainer) {
          fragment.setEnd(node, capturedRange.endOffset);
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
      const placement: ToolbarPlacement = {
        bounds: viewportRect,
        selection: rect,
        // The message's own edge, so selections without a release point share one column.
        anchorLeft: capturedSource.getBoundingClientRect().left,
        release,
      };
      if (assistantCaptured && messageId) {
        setSelection({
          kind: "assistant",
          sourceAnchor: {
            source: assistantCaptured.source,
            range: assistantCaptured.range,
            viewport,
          },
          citation: {
            version: 1,
            ...threadRef,
            messageId: MessageId.make(messageId),
            ...assistantCaptured.selector,
          },
          placement,
        });
      } else {
        setSelection({
          kind: "user",
          range: capturedRange,
          placement,
        });
      }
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
  }, [hiddenThread, quoteAsMarkdown, threadRef, view, viewport]);

  if (!selection || (selection.kind === "user" && !quoteAsMarkdown)) return null;
  const citationTooLong =
    selection.kind === "assistant" &&
    selection.citation.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH;
  const citeDisabled = !quoteAsMarkdown && citationTooLong;
  const canSwapToCite = selection.kind === "assistant" && !citationTooLong && Boolean(onCite);
  const canSwapToMarkdown = !citationTooLong && Boolean(onQuoteMarkdown);
  const swapTooltipLabel = quoteAsMarkdown
    ? canSwapToCite
      ? gt`Shift-click to cite`
      : null
    : canSwapToMarkdown
      ? gt`Shift-click to quote as Markdown`
      : null;
  const dismiss = () => {
    actionsRef.current?.cancel();
    setSelection(null);
  };
  const citeOrQuote = (event: MouseEvent<HTMLButtonElement>) => {
    const useMarkdown = quoteAsMarkdown
      ? !(event.shiftKey && canSwapToCite)
      : event.shiftKey && canSwapToMarkdown;
    if (useMarkdown) {
      const range = selection.kind === "assistant" ? selection.sourceAnchor.range : selection.range;
      const markdown = serializeSelectionRangeToMarkdown(range) ?? range.toString().trim();
      if (!markdown || !onQuoteMarkdown?.(markdown)) return false;
      view.getSelection()?.removeAllRanges();
      dismiss();
      return true;
    }
    if (selection.kind !== "assistant" || citationTooLong) return false;
    let { sourceAnchor } = selection;
    // Keyboard activation reports detail 0. Keep the editor clear of a tapping finger.
    if (
      event.detail > 0 &&
      !("pointerType" in event.nativeEvent && event.nativeEvent.pointerType === "touch")
    ) {
      const source = sourceAnchor.source.getBoundingClientRect();
      sourceAnchor = {
        ...sourceAnchor,
        clickedAt: { x: event.clientX - source.left, y: event.clientY - source.top },
      };
    }
    if (!onCite?.(selection.citation, sourceAnchor)) return false;
    view.getSelection()?.removeAllRanges();
    dismiss();
    return true;
  };
  const askInSideChat = () => {
    if (selection.kind !== "assistant" || citationTooLong || !onAskInSideChat?.(selection.citation))
      return;
    view.getSelection()?.removeAllRanges();
    dismiss();
  };
  const readable =
    selection.kind === "assistant" && readFromHere?.canRead(selection.citation.messageId) === true;
  const read = () => {
    if (selection.kind !== "assistant") return;
    const { range } = selection.sourceAnchor;
    readFromHere?.read(selection.citation.messageId, range.startContainer, range.startOffset);
    view.getSelection()?.removeAllRanges();
    dismiss();
  };
  const showPrimaryAction = quoteAsMarkdown
    ? Boolean(onQuoteMarkdown)
    : selection.kind === "assistant" && Boolean(onCite);
  const showAskInSideChat = selection.kind === "assistant" && Boolean(onAskInSideChat);
  if (!showPrimaryAction && !showAskInSideChat && !readable) return null;
  return createPortal(
    <div
      ref={toolbarRef}
      role="toolbar"
      aria-label={gt`Selection actions`}
      className="fixed z-50 flex flex-wrap gap-0.5 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
      onPointerDown={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          dismiss();
        }
      }}
    >
      {showPrimaryAction ? (
        <SharedTooltipTrigger
          label={swapTooltipLabel}
          align="start"
          sideOffset={8}
          disabled={citeDisabled || swapTooltipLabel === null}
          render={
            <Button
              ref={citeButtonRef}
              type="button"
              size="sm"
              variant="ghost"
              disabled={citeDisabled}
              data-assistant-cite-action={
                hiddenThread ? undefined : citeDisabled ? "disabled" : "enabled"
              }
              aria-label={
                quoteAsMarkdown
                  ? gt`Quote selection in composer`
                  : citationTooLong
                    ? gt`Selection is too long to cite`
                    : gt`Cite selection in composer`
              }
              onClick={citeOrQuote}
            />
          }
        >
          <QuoteIcon aria-hidden="true" />
          {quoteAsMarkdown
            ? gt({
                context: "verb, button that inserts the selected text as a Markdown quote",
              })`Quote`
            : citationTooLong
              ? gt`Shorten selection`
              : gt({ context: "verb, button that quotes the selected text" })`Cite`}
        </SharedTooltipTrigger>
      ) : null}
      {showAskInSideChat ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={citationTooLong}
          onClick={askInSideChat}
        >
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
  );
}
