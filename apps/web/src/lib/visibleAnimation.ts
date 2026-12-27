import { isWindowInView, subscribeWindowInView } from "./documentActivity";

interface ObservedAnimation {
  element: HTMLElement | SVGElement;
  document: Document;
  intersecting: boolean;
  running: boolean;
}

interface ObservedDocument {
  count: number;
  stop: () => void;
}

const animations = new Map<Element, ObservedAnimation>();
const documents = new Map<Document, ObservedDocument>();
let observer: IntersectionObserver | null = null;
let reducedMotion: MediaQueryList | null = null;

function updateAnimation(animation: ObservedAnimation) {
  // Desktop can keep a hidden window's page reading visible, so the page's own state is not enough.
  const running =
    animation.intersecting &&
    isWindowInView(animation.document.defaultView ?? window) &&
    !reducedMotion?.matches;
  if (running === animation.running) return;
  animation.running = running;
  animation.element.style.setProperty("--visible-animation-state", running ? "running" : "paused");
  animation.element.style.setProperty(
    "--visible-animation-will-change",
    running ? "transform" : "auto",
  );
}

function updateAnimations() {
  for (const animation of animations.values()) updateAnimation(animation);
}

function releaseVisibility(ownerDocument: Document) {
  const observed = documents.get(ownerDocument);
  if (observed === undefined) return;
  observed.count -= 1;
  if (observed.count > 0) return;
  documents.delete(ownerDocument);
  observed.stop();
}

export function observeVisibleAnimation(element: HTMLElement | SVGElement | null) {
  if (element === null) return;
  element.style.setProperty("--visible-animation-state", "paused");
  element.style.setProperty("--visible-animation-will-change", "auto");
  if (typeof IntersectionObserver === "undefined") return;

  if (observer === null) {
    reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    reducedMotion.addEventListener("change", updateAnimations);
    observer = new IntersectionObserver((entries, source) => {
      if (source !== observer) return;
      for (const entry of entries) {
        const animation = animations.get(entry.target);
        if (!animation) continue;
        animation.intersecting = entry.isIntersecting;
        updateAnimation(animation);
      }
    });
  }

  const ownerDocument = element.ownerDocument;
  const previous = animations.get(element);
  if (previous?.document !== ownerDocument) {
    if (previous) releaseVisibility(previous.document);
    const observed = documents.get(ownerDocument);
    if (observed) observed.count += 1;
    else {
      documents.set(ownerDocument, {
        count: 1,
        stop: subscribeWindowInView(() => {
          for (const animation of animations.values()) {
            if (animation.document === ownerDocument) updateAnimation(animation);
          }
        }, ownerDocument.defaultView ?? window),
      });
    }
  }
  const animation = { element, document: ownerDocument, intersecting: false, running: false };
  animations.set(element, animation);
  observer.observe(element);

  return () => {
    if (animations.get(element) !== animation) return;
    animations.delete(element);
    releaseVisibility(animation.document);
    observer?.unobserve(element);
    element.style.setProperty("--visible-animation-state", "paused");
    element.style.setProperty("--visible-animation-will-change", "auto");
    if (animations.size === 0) {
      observer?.disconnect();
      observer = null;
      reducedMotion?.removeEventListener("change", updateAnimations);
      reducedMotion = null;
    }
  };
}
