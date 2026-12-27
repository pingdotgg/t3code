import { isWindowInView, subscribeWindowInView } from "./documentActivity";

/**
 * Pauses looping animations (index.css) while the desktop window is hidden but its page still
 * reads visible. The flag is on the body because thread pop-outs copy the root's attributes.
 */
export function syncDocumentAnimationsPausedAttribute(): () => void {
  return subscribeWindowInView(() => {
    document.body.toggleAttribute(
      "data-animations-paused",
      document.visibilityState === "visible" && !isWindowInView(window),
    );
  }, window);
}

interface ObservedAnimation {
  element: HTMLElement | SVGElement;
  document: Document;
  intersecting: boolean;
}

const animations = new Map<Element, ObservedAnimation>();
const visibilityCounts = new Map<Document, number>();
let observer: IntersectionObserver | null = null;
let reducedMotion: MediaQueryList | null = null;

function updateAnimation(animation: ObservedAnimation) {
  const running =
    animation.intersecting &&
    animation.document.visibilityState === "visible" &&
    !reducedMotion?.matches;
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
  const remaining = (visibilityCounts.get(ownerDocument) ?? 1) - 1;
  if (remaining > 0) {
    visibilityCounts.set(ownerDocument, remaining);
    return;
  }
  visibilityCounts.delete(ownerDocument);
  ownerDocument.removeEventListener("visibilitychange", updateAnimations);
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
    const count = visibilityCounts.get(ownerDocument) ?? 0;
    if (count === 0) ownerDocument.addEventListener("visibilitychange", updateAnimations);
    visibilityCounts.set(ownerDocument, count + 1);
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
