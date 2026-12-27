import { isWindowInView, subscribeWindowInView } from "./documentActivity";

interface ObservedAnimation {
  element: HTMLElement | SVGElement;
  document: Document;
  intersecting: boolean;
}

const animations = new Map<Element, ObservedAnimation>();
const documentVisibility = new Map<Document, { count: number; stop: (() => void) | undefined }>();
let observer: IntersectionObserver | null = null;
let reducedMotion: MediaQueryList | null = null;

function updateAnimation(animation: ObservedAnimation) {
  // Null once a pop-out's window has closed.
  const view = animation.document.defaultView;
  const running =
    animation.intersecting && view !== null && isWindowInView(view) && !reducedMotion?.matches;
  animation.element.style.setProperty("--visible-animation-state", running ? "running" : "paused");
  animation.element.style.setProperty(
    "--visible-animation-will-change",
    running ? "transform" : "auto",
  );
}

function updateAnimations() {
  for (const animation of animations.values()) updateAnimation(animation);
}

function retainVisibility(ownerDocument: Document) {
  const visibility = documentVisibility.get(ownerDocument);
  if (visibility) {
    visibility.count += 1;
    return;
  }
  const view = ownerDocument.defaultView;
  // One callback per document: windows share a Set of listeners, so releasing a pop-out would
  // also drop the main window's subscription if they passed the same function.
  const update = () => {
    for (const animation of animations.values()) {
      if (animation.document === ownerDocument) updateAnimation(animation);
    }
  };
  documentVisibility.set(ownerDocument, {
    count: 1,
    stop: view ? subscribeWindowInView(update, view) : undefined,
  });
}

function releaseVisibility(ownerDocument: Document) {
  const visibility = documentVisibility.get(ownerDocument);
  if (!visibility || --visibility.count > 0) return;
  documentVisibility.delete(ownerDocument);
  visibility.stop?.();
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
    retainVisibility(ownerDocument);
  }
  const animation = { element, document: ownerDocument, intersecting: false };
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
