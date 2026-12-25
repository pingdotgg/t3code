import { useGT } from "gt-react";
import { MessageSquarePlusIcon } from "lucide-react";
import {
  type CSSProperties,
  type Ref,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { useOwnerWindow } from "~/lib/ownerWindow";
import {
  isSelectionRectVisible,
  observeSelectionActions,
  resolveSelectionToolbarMaxWidth,
  resolveSelectionToolbarPosition,
} from "~/lib/selectionActions";
import { cn } from "~/lib/utils";

import { Button } from "../ui/button";
import { usePortalContainer } from "../ui/portal-container";

interface SelectedText {
  readonly text: string;
  readonly bounds: DOMRect;
  readonly rect: DOMRect;
}

/** The floating button beside a selected part. */
export function AskForChange({
  ref,
  position,
  style,
  onPress,
}: {
  readonly ref?: Ref<HTMLDivElement>;
  readonly position: "fixed" | "absolute";
  readonly style?: CSSProperties;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  return (
    <div
      ref={ref}
      role="toolbar"
      aria-label={gt`Selection actions`}
      className={cn(
        "z-50 flex rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg",
        position,
      )}
      style={style}
      // Keeps the part selected while the button is pressed.
      onPointerDown={(event) => event.preventDefault()}
    >
      <Button size="sm" variant="ghost" onClick={onPress}>
        <MessageSquarePlusIcon aria-hidden />
        {gt`Ask for a change`}
      </Button>
    </div>
  );
}

/** Offers "Ask for a change" on text selected in a rendered artifact. */
export function ArtifactSelectionToolbar(props: {
  readonly container: HTMLElement | null;
  readonly onAsk: (text: string) => void;
}) {
  const { container } = props;
  const view = useOwnerWindow();
  const portalContainer = usePortalContainer();
  const [selected, setSelected] = useState<SelectedText | null>(null);
  const toolbarRef = useRef<HTMLDivElement | null>(null);

  const read = useEffectEvent((): SelectedText | null => {
    const selection = view.getSelection();
    if (!container || !selection || selection.isCollapsed || selection.rangeCount === 0)
      return null;
    const range = selection.getRangeAt(0);
    if (!container.contains(range.commonAncestorContainer)) return null;
    const text = selection.toString().trim();
    const bounds = container.getBoundingClientRect();
    const rect = range.getBoundingClientRect();
    return text !== "" && isSelectionRectVisible(rect, [bounds]) ? { text, bounds, rect } : null;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the browser's text selection inside the artifact
  useEffect(() => {
    if (!container) return;
    const actions = observeSelectionActions({
      element: container,
      getActionElement: () => toolbarRef.current,
      restoreAfterScroll: true,
      immediateMultiClick: true,
      onSelection: () => setSelected(read()),
      onDismiss: () => setSelected(null),
    });
    view.document.addEventListener("selectionchange", actions.selectionChanged);
    return () => {
      view.document.removeEventListener("selectionchange", actions.selectionChanged);
      actions.dispose();
      setSelected(null);
    };
  }, [container, view]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the toolbar and places it beside the selection before paint
  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar || !selected) return;
    const viewport = { width: view.innerWidth, height: view.innerHeight };
    toolbar.style.left = "0px";
    toolbar.style.maxWidth = `${resolveSelectionToolbarMaxWidth({ bounds: selected.bounds, viewport })}px`;
    const position = resolveSelectionToolbarPosition({
      bounds: selected.bounds,
      selection: selected.rect,
      anchorLeft: Math.max(selected.bounds.left, selected.rect.left),
      size: { width: toolbar.offsetWidth, height: toolbar.offsetHeight },
      viewport,
    });
    toolbar.style.left = `${position.x}px`;
    toolbar.style.top = `${position.y}px`;
  });

  if (!selected) return null;
  return createPortal(
    <AskForChange
      ref={toolbarRef}
      position="fixed"
      onPress={() => {
        const { text } = selected;
        view.getSelection()?.removeAllRanges();
        setSelected(null);
        props.onAsk(text);
      }}
    />,
    portalContainer ?? view.document.body,
  );
}
