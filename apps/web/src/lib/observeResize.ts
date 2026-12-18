import { flushSync } from "react-dom";

type ResizeCallback = (entries: readonly ResizeObserverEntry[]) => void;

interface Subscription {
  readonly callback: ResizeCallback;
  active: boolean;
}

interface Owner {
  readonly view: Window;
  readonly observer: ResizeObserver;
  targets: number;
}

interface Target {
  readonly owner: Owner;
  readonly subscriptions: Set<Subscription>;
  waiting: Set<Subscription> | null;
  last: ResizeObserverEntry | null;
}

const owners = new Map<Window, Owner>();
const targets = new Map<Element, Target>();

/**
 * An observer reports when the window that made it draws a frame. An element in a pop-out is
 * observed from that pop-out, which draws when the element changes; the main window may not.
 */
function ownerOf(element: Element): Owner {
  const view = element.ownerDocument.defaultView ?? window;
  let owner = owners.get(view);
  if (!owner) {
    const Observer = view === window ? ResizeObserver : view.ResizeObserver;
    owner = { view, observer: new Observer(deliver), targets: 0 };
    owners.set(view, owner);
  }
  return owner;
}

function deliver(entries: readonly ResizeObserverEntry[]) {
  const batches = new Map<Subscription, ResizeObserverEntry[]>();
  for (const entry of entries) {
    const target = targets.get(entry.target);
    if (!target) continue;
    let recipients = target.subscriptions;
    if (target.waiting) {
      // Re-observing for a new subscriber redelivers an unchanged size to everyone else too.
      const previous = target.last?.contentRect;
      if (
        previous?.width === entry.contentRect.width &&
        previous.height === entry.contentRect.height
      ) {
        recipients = target.waiting;
      }
      target.waiting = null;
    }
    target.last = entry;
    for (const subscription of recipients) {
      const batch = batches.get(subscription);
      if (batch) batch.push(entry);
      else batches.set(subscription, [entry]);
    }
  }
  if (batches.size === 0) return;
  flushSync(() => {
    for (const [subscription, batch] of batches) {
      if (!subscription.active) continue;
      try {
        subscription.callback(batch);
      } catch (error) {
        queueMicrotask(() => {
          throw error;
        });
      }
    }
  });
}

/** Flushes callbacks together before paint; ordinary React updates would leave a stale frame. */
export function observeResize(
  elements: Element | readonly Element[],
  callback: ResizeCallback,
): () => void {
  if (typeof ResizeObserver === "undefined") return () => {};
  const subscription: Subscription = { callback, active: true };
  const observed: readonly Element[] = Array.isArray(elements) ? elements : [elements as Element];
  for (const element of observed) {
    const target = targets.get(element);
    if (!target) {
      const owner = ownerOf(element);
      owner.targets += 1;
      targets.set(element, {
        owner,
        subscriptions: new Set([subscription]),
        waiting: null,
        last: null,
      });
      owner.observer.observe(element);
      continue;
    }
    target.subscriptions.add(subscription);
    if (!target.last) continue;
    (target.waiting ??= new Set()).add(subscription);
    target.owner.observer.unobserve(element);
    target.owner.observer.observe(element);
  }
  return () => {
    if (!subscription.active) return;
    subscription.active = false;
    for (const element of observed) {
      const target = targets.get(element);
      if (!target?.subscriptions.delete(subscription)) continue;
      target.waiting?.delete(subscription);
      if (target.subscriptions.size > 0) continue;
      targets.delete(element);
      const { owner } = target;
      owner.targets -= 1;
      if (owner.targets > 0) {
        owner.observer.unobserve(element);
      } else {
        owner.observer.disconnect();
        owners.delete(owner.view);
      }
    }
  };
}
