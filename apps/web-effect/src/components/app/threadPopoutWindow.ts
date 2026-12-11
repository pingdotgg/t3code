import { threadKey } from "@t3tools/client-runtime/state/entities";
import { Head, UiSchema } from "effect/ui";
import { BrowserHost, Html } from "effect/ui/html";
import type * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { registerPopoutWindow } from "../../lib/ownerWindow.ts";
import * as DesktopShell from "../../services/desktop/DesktopShell.ts";
import { Toast } from "../../ui/index.ts";
import { ThreadView, ThreadViewEvents, ThreadViewInEnv } from "../ThreadView.ts";
import { ThreadPopoutArgs, ThreadPopoutResult } from "./threadPopout.ts";

// apps/web/src/threadPopoutStore.ts and ThreadPopoutHost.tsx: the window, and the thread's own root
// in it. The root runs on App's services, so it shares this page's connections and state; it has
// its own language and toasts, as an account page's root does. Dialogs stay in the main window.

const ThreadPopoutRootMessage = UiSchema.TaggedEnum({
  EmittedFromThread: { event: ThreadViewEvents },
});

const ThreadPopoutRoot = Html.component({
  name: "ThreadPopoutRoot",
  props: ThreadPopoutArgs,
  model: Schema.Null,
  message: ThreadPopoutRootMessage,
  events: ThreadViewEvents,
}).make({
  init: () => null,
  update: ($, { event }) => $.emit(event),
  // The window's name in the OS is the thread's title.
  head: ({ props }) => [Head.title(props.view.fallbackThread?.title ?? "")],
  view: (h) => {
    const { view, primary, locale } = h.props;
    const props = { ...view, onScreen: true };
    const onEmit = (event: ThreadViewEvents) =>
      ThreadPopoutRootMessage.EmittedFromThread({ event });
    return I18n(h, {
      key: "i18n",
      props: { locale },
      view: () =>
        Toast.Provider(h, {
          resolve: messagesFor(locale),
          children: (toasts, expanded) => [
            Toast.ScopedOwner(h, {
              props: { scope: threadKey(view), toasts, expanded },
              view: () =>
                h.div
                  .class("flex h-dvh min-h-0 flex-col bg-background text-foreground")
                  .children(
                    primary
                      ? ThreadViewInEnv(h, { props, onEmit })
                      : ThreadView(h, { props, onEmit }),
                  ),
            }),
          ],
        }),
    });
  },
});

/** Copies this page's styles and root attributes into `child`, and keeps them current. */
function mirrorDocumentStyles(child: Document): () => void {
  const copies = new Map<Node, Node>();
  const syncHead = () => {
    const sources = document.head.querySelectorAll('style, link[rel="stylesheet"]');
    const live = new Set<Node>(sources);
    for (const [source, copy] of copies) {
      if (live.has(source)) continue;
      copy.parentNode?.removeChild(copy);
      copies.delete(source);
    }
    for (const source of sources) {
      const previous = copies.get(source);
      if (previous?.textContent === source.textContent) continue;
      const copy = child.importNode(source, true);
      if (previous) previous.parentNode?.replaceChild(copy, previous);
      else child.head.appendChild(copy);
      copies.set(source, copy);
    }
  };
  const syncRoot = () => {
    const source = document.documentElement;
    for (const name of child.documentElement.getAttributeNames()) {
      if (!source.hasAttribute(name)) child.documentElement.removeAttribute(name);
    }
    for (const name of source.getAttributeNames()) {
      child.documentElement.setAttribute(name, source.getAttribute(name) ?? "");
    }
  };
  syncHead();
  syncRoot();
  const headObserver = new MutationObserver(syncHead);
  headObserver.observe(document.head, { childList: true, subtree: true, characterData: true });
  const rootObserver = new MutationObserver(syncRoot);
  rootObserver.observe(document.documentElement, { attributes: true });
  return () => {
    headObserver.disconnect();
    rootObserver.disconnect();
  };
}

/**
 * A node made by another window's document is not an instance of this page's `Element`, which
 * breaks `instanceof` checks, and a custom element made there is not upgraded. The pop-out's
 * document makes its nodes with this page's document, and adopts them when they are inserted.
 */
function makeNodesWithThisDocument(child: Document): void {
  Object.defineProperties(child, {
    createElement: { value: document.createElement.bind(document) },
    createElementNS: { value: document.createElementNS.bind(document) },
    createTextNode: { value: document.createTextNode.bind(document) },
    createComment: { value: document.createComment.bind(document) },
    createDocumentFragment: { value: document.createDocumentFragment.bind(document) },
  });
}

/**
 * The packaged app loads its styles from files. A chat drawn before they arrive is measured
 * unstyled, and the timeline keeps the widest width it has measured.
 */
const stylesLoaded = (child: Document) =>
  Effect.forEach(
    Array.from(child.head.querySelectorAll('link[rel="stylesheet"]')).filter(
      (link) => link instanceof HTMLLinkElement && link.sheet === null,
    ),
    (link) =>
      Effect.callback<void>((resume) => {
        const done = () => resume(Effect.void);
        link.addEventListener("load", done, { once: true });
        link.addEventListener("error", done, { once: true });
        return Effect.sync(() => {
          link.removeEventListener("load", done);
          link.removeEventListener("error", done);
        });
      }),
    { concurrency: "unbounded", discard: true },
  );

// `window.open` reuses a window that has the same name, and a closing window keeps its name for a
// moment. A fresh name for each pop-out always makes a new window.
let openedPopouts = 0;

/** The body of `ThreadPopoutWindow`: the window lives as long as the stream runs. */
export const runThreadPopout = (args: ThreadPopoutArgs, changes: Stream.Stream<ThreadPopoutArgs>) =>
  Stream.callback((queue: Queue.Queue<ThreadPopoutResult, Cause.Done>) =>
    Effect.gen(function* () {
      const shell = yield* DesktopShell.DesktopShell;
      openedPopouts += 1;
      const name = `t3-thread-popout:${openedPopouts}`;
      yield* shell.allowThreadPopout(name);
      const child = window.open("about:blank", name, "popup");
      if (child === null) {
        Queue.offerUnsafe(queue, ThreadPopoutResult.Closed());
        return;
      }
      yield* Effect.addFinalizer(() => Effect.sync(() => child.close()));
      makeNodesWithThisDocument(child.document);
      yield* Effect.acquireRelease(
        Effect.sync(() => registerPopoutWindow(child, threadKey(args.view))),
        (unregister) => Effect.sync(unregister),
      );
      yield* Effect.acquireRelease(
        Effect.sync(() => mirrorDocumentStyles(child.document)),
        (stop) => Effect.sync(stop),
      );
      // The user closing the window returns the thread to the main window.
      const closed = yield* Deferred.make<void>();
      child.addEventListener("pagehide", () => {
        Deferred.doneUnsafe(closed, Effect.void);
        Queue.offerUnsafe(queue, ThreadPopoutResult.Closed());
      });
      yield* Effect.raceFirst(stylesLoaded(child.document), Deferred.await(closed));
      if (child.closed) return;
      const container = document.createElement("div");
      container.className = "contents";
      child.document.body.appendChild(container);
      const root = yield* BrowserHost.mountEffect(ThreadPopoutRoot, args, container, {
        key: name,
        onEmit: (event) => Queue.offerUnsafe(queue, ThreadPopoutResult.Emitted({ event })),
      });
      yield* Effect.forkScoped(
        Stream.runForEach(changes, (next) => Effect.sync(() => root.setProps(next))),
      );
      Queue.offerUnsafe(queue, ThreadPopoutResult.Opened({ name }));
    }),
  );
