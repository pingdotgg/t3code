import { useAtomValue } from "@effect/atom-react";
import {
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  MessageId,
  type AssistantCitation,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { useGT } from "gt-react";
import { LanguagesIcon } from "lucide-react";
import {
  type ContextType,
  type MouseEvent,
  use,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { resolveShortcutCommand, type ShortcutMatchContext } from "~/keybindings";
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
  selectionClipRects,
  type SelectionPoint,
} from "~/lib/selectionActions";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { Button } from "../ui/button";
import { TranslateSelection } from "./ChatTranslation";
import { AssistantSelectionMenu } from "./AssistantSelectionMenu";
import { BackgroundThreadContext, HiddenThreadContext } from "./backgroundThread";

type SelectionToolbarProps = {
  viewport: HTMLElement | null;
  isWorking: boolean;
  threadRef: ScopedThreadRef;
  onCite:
    | ((citation: AssistantCitation, sourceAnchor: AssistantCitationSourceAnchor) => boolean)
    | undefined;
  getShortcutContext?: ((target?: EventTarget | null) => ShortcutMatchContext) | undefined;
};

export function AssistantSelectionToolbar(props: SelectionToolbarProps) {
  const translate = use(TranslateSelection);
  return props.onCite || translate ? (
    <SelectionToolbar key={scopedThreadKey(props.threadRef)} {...props} translate={translate} />
  ) : null;
}

function SelectionToolbar({
  viewport,
  isWorking,
  threadRef,
  onCite,
  getShortcutContext,
  translate,
}: SelectionToolbarProps & { translate: ContextType<typeof TranslateSelection> }) {
  const [selection, setSelection] = useState<{
    citation: AssistantCitation;
    placement: Pick<
      Parameters<typeof resolveSelectionToolbarPosition>[0],
      "bounds" | "selection" | "anchorLeft" | "release"
    >;
    sourceAnchor: AssistantCitationSourceAnchor;
  } | null>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const citeButtonRef = useRef<HTMLButtonElement>(null);
  const actionsRef = useRef<ReturnType<typeof observeSelectionActions> | null>(null);
  const backgroundThread = use(BackgroundThreadContext);
  const hiddenThread = use(HiddenThreadContext);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const gt = useGT();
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
            captureAssistantTextSelection(
              viewport,
              (viewport.ownerDocument.defaultView ?? window).getSelection(),
            )))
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the toolbar DOM node and clamps its position inside the window before paint
  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar || !selection) return;
    const ownerWin = toolbar.ownerDocument.defaultView ?? window;
    const windowViewport = { width: ownerWin.innerWidth, height: ownerWin.innerHeight };
    // Set before measuring: a narrow timeline wraps the actions, which changes the height, and
    // an earlier position near the right edge would wrap them sooner.
    toolbar.style.left = "0px";
    toolbar.style.maxWidth = `${resolveSelectionToolbarMaxWidth({ bounds: selection.placement.bounds, viewport: windowViewport })}px`;
    const position = resolveSelectionToolbarPosition({
      ...selection.placement,
      release: onCite ? (selection.placement.release ?? null) : null,
      size: { width: toolbar.offsetWidth, height: toolbar.offsetHeight },
      viewport: windowViewport,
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
    const ownerDoc = viewport.ownerDocument;
    const ownerWin = ownerDoc.defaultView ?? window;
    const clear = () => setSelection(null);
    const update = (release: SelectionPoint | null) => {
      const nativeSelection = ownerWin.getSelection();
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
      const walker = ownerDoc.createTreeWalker(common, NodeFilter.SHOW_TEXT);
      let node = common.nodeType === Node.TEXT_NODE ? common : walker.nextNode();
      let visible = false;
      for (; node && !visible; node = walker.nextNode()) {
        if (!captured.range.intersectsNode(node)) continue;
        if (
          node.parentElement &&
          ownerWin.getComputedStyle(node.parentElement).userSelect === "none"
        )
          continue;
        const fragment = ownerDoc.createRange();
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
        const clips = [viewportRect, ...selectionClipRects(node.parentElement, viewport)];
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
          // The message's own edge, so selections without a release point share one column.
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
    if (!hiddenThread) ownerDoc.addEventListener("keydown", handleKeyDown, true);
    ownerDoc.addEventListener("selectionchange", actions.selectionChanged);
    return () => {
      ownerDoc.removeEventListener("keydown", handleKeyDown, true);
      ownerDoc.removeEventListener("selectionchange", actions.selectionChanged);
      actions.dispose();
      actionsRef.current = null;
    };
  }, [hiddenThread, threadRef, viewport]);

  if (!selection) return null;
  const tooLong = selection.citation.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH;
  const dismiss = () => {
    actionsRef.current?.cancel();
    setSelection(null);
  };
  const cite = (event: MouseEvent<HTMLButtonElement>) => {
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
    if (tooLong || !onCite?.(selection.citation, sourceAnchor)) return false;
    (viewport?.ownerDocument.defaultView ?? window).getSelection()?.removeAllRanges();
    dismiss();
    return true;
  };
  return createPortal(
    <AssistantSelectionMenu
      ref={toolbarRef}
      citeButtonRef={citeButtonRef}
      tooLong={tooLong}
      onCite={onCite && cite}
      dismiss={dismiss}
    >
      {translate && (
        <Button
          type="button"
          size="xs"
          variant="glass"
          onClick={() => {
            translate.open(selection.citation.text);
            (viewport?.ownerDocument.defaultView ?? window).getSelection()?.removeAllRanges();
            dismiss();
          }}
        >
          <LanguagesIcon aria-hidden="true" className="size-3.5" />
          {translate.google ? gt("Translate with Google") : gt("Translate")}
        </Button>
      )}
    </AssistantSelectionMenu>,
    viewport?.ownerDocument.body ?? document.body,
  );
}
