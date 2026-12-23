import { flushSync } from "react-dom";

type ResizeCallback = (entries: readonly ResizeObserverEntry[]) => void;

interface Subscription {
  readonly callback: ResizeCallback;
  active: boolean;
}

interface SharedObserver {
  readonly owner: typeof globalThis;
  readonly observer: ResizeObserver;
  targetCount: number;
}

interface Target {
  readonly shared: SharedObserver;
  readonly subscriptions: Set<Subscription>;
  waiting: Set<Subscription> | null;
  last: ResizeObserverEntry | null;
}

// An observer reports only when its own window draws a frame, so an idle main window would miss
// size changes in a thread pop-out. Each window's observer goes when its last target does.
const observers = new WeakMap<typeof globalThis, SharedObserver>();
const targets = new Map<Element, Target>();

function sharedObserverFor(element: Element): SharedObserver {
  const view = element.ownerDocument?.defaultView;
  // A frame inside a window has no opener and stays with this window's observer.
  const owner = view?.opener === globalThis ? view : globalThis;
  let shared = observers.get(owner);
  if (!shared) {
    shared = { owner, observer: new owner.ResizeObserver(deliver), targetCount: 0 };
    observers.set(owner, shared);
  }
  return shared;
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
      const shared = sharedObserverFor(element);
      const subscriptions = new Set([subscription]);
      targets.set(element, { shared, subscriptions, waiting: null, last: null });
      shared.targetCount += 1;
      shared.observer.observe(element);
      continue;
    }
    target.subscriptions.add(subscription);
    if (!target.last) continue;
    (target.waiting ??= new Set()).add(subscription);
    target.shared.observer.unobserve(element);
    target.shared.observer.observe(element);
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
      const { shared } = target;
      shared.observer.unobserve(element);
      shared.targetCount -= 1;
      if (shared.targetCount > 0) continue;
      shared.observer.disconnect();
      observers.delete(shared.owner);
    }
  };
}
