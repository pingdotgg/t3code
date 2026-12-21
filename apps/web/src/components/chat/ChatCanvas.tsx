import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
} from "react";
import { useStore } from "zustand";
import { ChatCanvasContext, ChatCanvasTimelineContext } from "./ChatCanvasContext";
import type { ChatCanvasPreview } from "./chatCanvasLayout";
import {
  resolveCardLaneAnchor,
  resolveChatCanvasModel,
  selectCanvasMeasurements,
  type ChatCanvasMeasurements,
  type ChatCanvasStore,
} from "./canvasStore";
import { selectThreadPanelOpen, useRightPanelStore } from "../../rightPanelStore";
import { observeResize } from "../../lib/observeResize";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";

// Covers the glide's 200 ms transition before checking what still runs.
const LANE_GLIDE_MIN_MS = 300;

// The canvas's own lane insets and offset, plus the HTML preview lane's width, while they transition.
function laneTransitions(canvas: HTMLElement) {
  return canvas.getAnimations({ subtree: true }).filter((animation): animation is CSSTransition => {
    if (!(animation instanceof CSSTransition) || animation.playState !== "running") return false;
    const target = animation.effect instanceof KeyframeEffect ? animation.effect.target : null;
    return target === canvas
      ? animation.transitionProperty.startsWith("--")
      : target instanceof Element &&
          target.classList.contains("html-preview-lane") &&
          animation.transitionProperty === "width";
  });
}

function panelWidthTransitions(element: HTMLElement) {
  const panels = element
    .closest("[data-panel-animations]")
    ?.querySelectorAll('[data-slot="sidebar-gap"], [data-preview-panel-mode="inline"]');
  return Array.from(panels ?? []).flatMap((panel) =>
    panel
      .getAnimations()
      .filter(
        (animation): animation is CSSTransition =>
          animation instanceof CSSTransition &&
          animation.transitionProperty === "width" &&
          animation.playState === "running",
      ),
  );
}

// Sample only the layout panels; seeking unrelated transitions can change their lifecycle.
function measureTransitionWidths(element: HTMLElement, transitions: CSSTransition[]) {
  if (transitions.length === 0) return null;
  const times = transitions.map((animation) => animation.currentTime);
  const endTimes = transitions.map((animation) =>
    Number(animation.effect?.getComputedTiming().endTime ?? 0),
  );
  // Opposite panel transitions can reach their narrowest points at different times.
  transitions.forEach((animation, index) => {
    animation.currentTime = 0;
    const startWidth = element.clientWidth;
    animation.currentTime = endTimes[index] ?? 0;
    if (startWidth < element.clientWidth) animation.currentTime = 0;
  });
  const narrowestWidth = element.clientWidth;
  transitions.forEach((animation, index) => {
    animation.currentTime = endTimes[index] ?? 0;
  });
  const endWidth = element.clientWidth;
  transitions.forEach((animation, index) => {
    animation.currentTime = times[index] ?? null;
  });
  return { transitions, narrowestWidth, endWidth };
}

export function ChatCanvas({
  store,
  threadRef,
  preview,
  composerOverlayElement,
  detailsCardTopInset = 0,
  rightPanelOpen,
  children,
  ...props
}: Omit<ComponentProps<"div">, "className" | "style" | "ref"> & {
  store: ChatCanvasStore;
  /** Beside the canvas, so it decides which remembered width the first layout uses. */
  rightPanelOpen: boolean;
  /** The thread whose details card sits on the canvas; other threads' measurements are stale. */
  threadRef: ScopedThreadRef | null;
  /** The thread's mini player while it renders on this canvas. */
  preview: ChatCanvasPreview | null;
  composerOverlayElement: HTMLElement | null;
  detailsCardTopInset?: number;
}) {
  const view = useOwnerWindow();
  const elementRef = useRef<HTMLDivElement | null>(null);
  const widthProbeRef = useRef<HTMLDivElement | null>(null);
  const htmlPreviewWidthProbeRef = useRef<HTMLDivElement | null>(null);
  const detailsCardWidthProbeRef = useRef<HTMLDivElement | null>(null);
  const [timelineElement, registerTimeline] = useState<HTMLElement | null>(null);
  const measurements = useStore(store, (state) => selectCanvasMeasurements(state, rightPanelOpen));
  const detailsCardMeasurement = useStore(store, (state) => state.detailsCardMeasurement);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes canvas, find bar and timeline resizes and writes the measurements to the canvas store
  useLayoutEffect(() => {
    const element = elementRef.current;
    const probe = widthProbeRef.current;
    const htmlPreviewProbe = htmlPreviewWidthProbeRef.current;
    const detailsCardProbe = detailsCardWidthProbeRef.current;
    if (!element || !probe || !htmlPreviewProbe || !detailsCardProbe) return;
    const findBar =
      detailsCardTopInset > 0 ? element.querySelector<HTMLElement>("[data-thread-find-bar]") : null;
    let disposed = false;
    // Seeking forces layout, so it runs once when a transition starts, not every frame.
    let transitionWidths:
      | (NonNullable<ReturnType<typeof measureTransitionWidths>> &
          NonNullable<ChatCanvasMeasurements["transition"]>)
      | null = null;
    const measure = () => {
      const width = element.clientWidth;
      const transitions = panelWidthTransitions(element);
      if (
        transitions.length !== (transitionWidths?.transitions.length ?? 0) ||
        transitions.some((animation, index) => animation !== transitionWidths?.transitions[index])
      ) {
        const sampled = measureTransitionWidths(element, transitions);
        // Toggling the right panel restarts this effect, so what a replaced transition was doing
        // comes from the store. The new one starts from the frame it interrupted.
        const previous = store.getState().measurements;
        const settling = sampled && {
          ...sampled,
          narrowestWidth: previous.transition
            ? Math.min(sampled.narrowestWidth, previous.narrowestWidth ?? previous.width)
            : sampled.narrowestWidth,
          // A canvas that mounts mid-transition has no earlier frame; it starts where it will end.
          from: resolveCardLaneAnchor(
            previous.width > 0 ? previous : { ...previous, width: sampled.endWidth },
          ),
        };
        transitionWidths = settling;
        // The last resize can arrive while the transitions still count as running.
        if (settling) {
          void Promise.allSettled(settling.transitions.map((animation) => animation.finished)).then(
            () => {
              if (disposed || transitionWidths !== settling) return;
              measure();
            },
          );
        }
      }
      const canvasBounds = element.getBoundingClientRect();
      const findBarBounds = findBar?.getBoundingClientRect();
      const styles = getComputedStyle(probe);
      store.getState().setMeasurements(
        {
          findBar:
            detailsCardTopInset > 0
              ? {
                  left: findBarBounds ? findBarBounds.left - canvasBounds.left : 0,
                  right: findBarBounds ? findBarBounds.right - canvasBounds.left : 0,
                  bottom: findBarBounds ? findBarBounds.bottom - canvasBounds.top : 0,
                }
              : null,
          width,
          narrowestWidth: transitionWidths?.narrowestWidth ?? width,
          ...(transitionWidths && {
            transition: { from: transitionWidths.from, endWidth: transitionWidths.endWidth },
          }),
          height: element.clientHeight,
          padding: Number.parseFloat(styles.paddingLeft),
          maxChatWidth: Number.parseFloat(styles.width),
          maxHtmlPreviewWidth: Number.parseFloat(getComputedStyle(htmlPreviewProbe).width),
          minChatWidth: Number.parseFloat(styles.minWidth),
          detailsCardWidth: Number.parseFloat(getComputedStyle(detailsCardProbe).width),
          composerHeight: composerOverlayElement?.getBoundingClientRect().height ?? 0,
          timelineGutter: timelineElement
            ? (timelineElement.offsetWidth - timelineElement.clientWidth) / 2
            : 0,
        },
        rightPanelOpen,
      );
    };
    measure();
    const observed: Element[] = [element, probe, htmlPreviewProbe, detailsCardProbe];
    if (findBar) observed.push(findBar);
    if (timelineElement) observed.push(timelineElement);
    const stopObserving = observeResize(observed, measure);
    const stopObservingComposer = composerOverlayElement
      ? observeResize([composerOverlayElement], () => {
          store
            .getState()
            .setComposerHeight(
              composerOverlayElement.getBoundingClientRect().height,
              rightPanelOpen,
            );
        })
      : null;
    return () => {
      disposed = true;
      stopObserving();
      stopObservingComposer?.();
    };
  }, [store, composerOverlayElement, timelineElement, detailsCardTopInset, rightPanelOpen]);
  const detailsCardInlineOpen = useRightPanelStore((state) =>
    threadRef === null
      ? false
      : selectThreadPanelOpen(state.threadPanelVisibilityByThreadKey, threadRef, "inline"),
  );
  const model = resolveChatCanvasModel({
    measurements,
    detailsCardMeasurement,
    threadRef,
    preview,
    detailsCardInlineOpen,
  });
  const context = {
    container: model.container,
    lane: model.lane,
    layout: model.layout,
    previewKey: preview?.key ?? null,
    measureDetailsCard: store.getState().measureDetailsCard,
    detailsCardTopInset: model.detailsCardTopInset,
    preferredDetailsCard: model.preferredDetailsCard,
    detailsCardPlacement: model.detailsCardPlacement,
  };
  const { layout } = context;
  const toggle = useRightPanelStore((state) => state.threadPanelToggle);
  const threadKey = threadRef === null ? null : scopedThreadKey(threadRef);
  const toggleRevision =
    threadKey !== null && toggle?.threadKey === threadKey ? toggle.revision : null;
  // Chat glides only for the user's own toggle of this thread's card; the revision at mount counts as settled.
  const [settledRevision, setSettledRevision] = useState(toggleRevision);
  // Opening mounts the card in the same commit, and that frame can run long. The lane waits where
  // it was until the card has painted, so the glide starts on the next frame with none of it lost.
  const [cardPaintedRevision, setCardPaintedRevision] = useState(toggleRevision);
  // The canvas outlives thread switches, so arriving on a thread counts as a mount: a toggle left
  // mid-glide on it must not replay when the user comes back.
  const [glideThreadKey, setGlideThreadKey] = useState(threadKey);
  if (glideThreadKey !== threadKey) {
    setGlideThreadKey(threadKey);
    setSettledRevision(toggleRevision);
    setCardPaintedRevision(toggleRevision);
  }
  const gliding = toggleRevision !== null && toggleRevision !== settledRevision;
  const laneThreadKeyRef = useRef(threadKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stops the browser's lane transitions on a thread switch; one begun on the last thread would carry on past it
  useLayoutEffect(() => {
    if (laneThreadKeyRef.current === threadKey) return;
    laneThreadKeyRef.current = threadKey;
    const canvas = elementRef.current;
    if (canvas) for (const transition of laneTransitions(canvas)) transition.cancel();
  }, [threadKey]);
  const holdingForCard = gliding && detailsCardInlineOpen && cardPaintedRevision !== toggleRevision;
  const laneModel = holdingForCard
    ? resolveChatCanvasModel({
        measurements,
        detailsCardMeasurement,
        threadRef,
        preview,
        detailsCardInlineOpen: false,
      })
    : model;
  const laneLayout = laneModel.layout;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases the lane after the card's first paint; React renders an update made in a frame callback after that frame paints
  useEffect(() => {
    if (!holdingForCard) return;
    const frame = view.requestAnimationFrame(() => setCardPaintedRevision(toggleRevision));
    return () => view.cancelAnimationFrame(frame);
  }, [view, holdingForCard, toggleRevision]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the glide window once the lane's transitions end; one a resize retargeted mid-glide must finish first or later targets snap
  useEffect(() => {
    if (!gliding) return;
    let cancelled = false;
    const settle = () => {
      if (cancelled) return;
      const running = elementRef.current ? laneTransitions(elementRef.current) : [];
      if (running.length === 0) setSettledRevision(toggleRevision);
      else void Promise.allSettled(running.map((transition) => transition.finished)).then(settle);
    };
    const timer = view.setTimeout(settle, LANE_GLIDE_MIN_MS);
    return () => {
      cancelled = true;
      view.clearTimeout(timer);
    };
  }, [view, gliding, toggleRevision]);
  const frame = layout.overlapsChat ? layout.frame : null;
  const height = model.container.height;
  // A floating preview over the lower half of the chat covers the timeline's last rows.
  const previewEndInset =
    !frame || frame.y + frame.height / 2 < height / 2 ? null : Math.ceil(height - frame.y);
  const timelineContext = { previewEndInset, registerTimeline };
  const htmlPreviewLane =
    laneLayout.htmlPreview.width > laneLayout.chat.width
      ? {
          "--html-preview-lane-offset": `${laneLayout.htmlPreview.left - laneLayout.chat.left}px`,
          "--html-preview-lane-width": `${laneLayout.htmlPreview.width}px`,
        }
      : null;
  return (
    <ChatCanvasContext value={context}>
      <div
        {...props}
        ref={elementRef}
        data-chat-canvas
        data-preview-overlaps-chat={layout.overlapsChat || undefined}
        data-lane-glide={gliding ? (detailsCardInlineOpen ? "open" : "close") : undefined}
        className="relative flex min-h-0 min-w-0 flex-1 flex-col"
        style={
          {
            "--chat-timeline-gutter": `${measurements.timelineGutter}px`,
            "--chat-lane-inset-start": `${laneLayout.chat.insetStart}px`,
            "--chat-lane-inset-end": laneModel.chatLaneInsetEnd,
            ...htmlPreviewLane,
          } as CSSProperties
        }
      >
        <div
          ref={widthProbeRef}
          aria-hidden
          className="pointer-events-none invisible absolute h-0 w-(--chat-content-max-width) min-w-[40rem] box-content ps-3 sm:ps-12"
        />
        <div
          ref={htmlPreviewWidthProbeRef}
          aria-hidden
          className="pointer-events-none invisible absolute h-0 w-(--html-preview-max-width)"
        />
        <div
          ref={detailsCardWidthProbeRef}
          aria-hidden
          className="pointer-events-none invisible absolute h-0 w-(--thread-details-panel-width)"
        />
        <ChatCanvasTimelineContext value={timelineContext}>{children}</ChatCanvasTimelineContext>
      </div>
    </ChatCanvasContext>
  );
}
