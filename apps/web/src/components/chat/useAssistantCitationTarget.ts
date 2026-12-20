import { use, useEffect, useRef, useState } from "react";
import { isElementOfAnyWindow, useOwnerWindow } from "../../lib/ownerWindow";
import { isInSideChatPane } from "../../lib/sideChatPane";
import type { AssistantCitationRequest, AssistantCitationTarget } from "./AssistantCitationSource";
import { HiddenThreadContext } from "./backgroundThread";
import type { CitationPhase } from "./citationProcedure";

const CITATION_SCROLL_KEYS = new Set([
  "ArrowUp",
  "ArrowDown",
  "PageUp",
  "PageDown",
  "Home",
  "End",
  " ",
]);

/** One activation of a citation; virtual row remounts and listeners share it. */
interface CitationNavigation {
  readonly target: AssistantCitationTarget;
  /** Takes over from the live follow for this activation. */
  readonly activate: () => void;
  /** Stops this activation for good once another one (or none) replaces it. */
  readonly retire: () => void;
  /** Listens in `doc`, the chat's own window, for navigation that stops the pending scroll. */
  readonly attachDismissal: (viewport: HTMLElement | null, doc: Document) => () => void;
}

interface CitationSettlement {
  /** Per activation, not per key: Back/Forward can restore an earlier key. */
  readonly target: AssistantCitationTarget;
  /** Dismissed citations also drop their highlight; completed ones keep it. */
  readonly dismissed: boolean;
}

export function useAssistantCitationTarget({
  request,
  phase,
  viewport,
  onManualNavigation,
}: {
  request: AssistantCitationRequest | null;
  phase: CitationPhase | null;
  viewport: HTMLElement | null;
  onManualNavigation: () => void;
}) {
  const view = useOwnerWindow();
  const [settlement, setSettlement] = useState<CitationSettlement | null>(null);
  const [listLoaded, setListLoaded] = useState(false);
  const onListLoad = () => setListLoaded(true);

  // Rows and listeners mutate the activation, so it lives as long as its
  // request; a target belongs to one request, so returning to an earlier key
  // never reuses it.
  const [navigation, setNavigation] = useState<CitationNavigation | null>(null);
  let current = navigation;
  if ((request?.key ?? null) !== (navigation?.target.key ?? null)) {
    current = request ? createCitationNavigation(request) : null;
    setNavigation(current);
  }
  function createCitationNavigation(next: AssistantCitationRequest): CitationNavigation {
    let done = false;
    const activationRef: AssistantCitationTarget["activationRef"] = {
      current: { scrolled: false, dismissed: false },
    };
    const target: AssistantCitationTarget = {
      ...next,
      activationRef,
      onComplete: () => {
        done = true;
        // The thread-open follow can run after the scroll started.
        onManualNavigation();
        setSettlement({ target, dismissed: false });
      },
    };
    const activate = () => {
      // The follow must yield before the citation row starts scrolling.
      if (!done) onManualNavigation();
    };
    const retire = () => {
      activationRef.current.dismissed = true;
      activationRef.current.cancelScroll?.();
    };
    const attachDismissal = (citationViewport: HTMLElement | null, doc: Document) => {
      // User navigation stops a pending citation scroll; Escape dismisses it outright.
      const dismiss = (onlyPending: boolean) => {
        const activation = activationRef.current;
        if (activation.dismissed || (onlyPending && (activation.scrolled || done))) return false;
        activation.dismissed = true;
        activation.cancelScroll?.();
        if (!activation.scrolled && !done) onManualNavigation();
        done = true;
        setSettlement({ target, dismissed: true });
        return true;
      };
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.isComposing || event.keyCode === 229) return;
        if (event.key === "Escape") {
          // Find in Thread closes on window bubble after this document listener.
          if (!event.defaultPrevented) {
            const inSideChat = isInSideChatPane(event.target);
            const findBars = doc.querySelectorAll("[data-thread-find-bar]:not([inert] *)");
            if (Array.from(findBars).some((bar) => isInSideChatPane(bar) === inSideChat)) return;
          }
          const bareEscape = !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
          if (dismiss(false) && bareEscape) {
            event.preventDefault();
          }
        } else if (
          CITATION_SCROLL_KEYS.has(event.key) &&
          isElementOfAnyWindow(event.target) &&
          citationViewport?.contains(event.target)
        ) {
          dismiss(true);
        }
      };
      const onWheel = (event: WheelEvent) => {
        if (event.deltaY !== 0) dismiss(true);
      };
      const onNavigation = () => {
        dismiss(true);
      };
      doc.addEventListener("keydown", onKeyDown);
      doc.addEventListener("pointerdown", onNavigation, true);
      citationViewport?.addEventListener("wheel", onWheel, { passive: true });
      citationViewport?.addEventListener("touchmove", onNavigation, { passive: true });
      return () => {
        doc.removeEventListener("keydown", onKeyDown);
        doc.removeEventListener("pointerdown", onNavigation, true);
        citationViewport?.removeEventListener("wheel", onWheel);
        citationViewport?.removeEventListener("touchmove", onNavigation);
      };
    };
    return { target, activate, retire, attachDismissal };
  }

  // Retiring is one-way, so it runs when the activation is replaced rather than
  // in a cleanup: StrictMode and <Activity> replay cleanups on a live activation.
  // Unmounting needs no retire; the rows observing it unmount with the list.
  const activatedRef = useRef<CitationNavigation | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retires the replaced citation scroll and activates the new one, releasing the timeline follow
  useEffect(() => {
    if (activatedRef.current === current) return;
    activatedRef.current?.retire();
    activatedRef.current = current;
    current?.activate();
  }, [current]);
  const settled = current !== null && settlement?.target === current.target ? settlement : null;
  const phaseFailed = phase?._tag === "failed";
  const canDismiss = !use(HiddenThreadContext) && !phaseFailed && settled?.dismissed !== true;
  // Escape and pointerdown dismiss before the viewport mounts; the viewport
  // listeners join once it exists.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes document and viewport listeners that dismiss the pending citation scroll
  useEffect(
    () => (canDismiss ? current?.attachDismissal(viewport, view.document) : undefined),
    [canDismiss, current, view, viewport],
  );

  const target =
    current !== null && phase?._tag === "ready" && listLoaded && settled?.dismissed !== true
      ? current.target
      : null;
  const positioning = current !== null && !phaseFailed && settled === null;

  return {
    target,
    positioning,
    onListLoad,
    alwaysRender:
      target && positioning && phase?._tag === "ready" ? { keys: [phase.rowId] } : undefined,
  };
}
