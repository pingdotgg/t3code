import { threadKey } from "@t3tools/client-runtime/state/entities";
import * as Component from "effect/ui/Component";
import * as Head from "effect/ui/Head";
import * as Router from "effect/ui/Router";
import * as UiSchema from "effect/ui/UiSchema";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import * as Html from "effect/ui/html/Html";
import * as HtmlSubscription from "effect/ui/html/HtmlSubscription";
import type * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { I18n } from "../../i18n/I18n.ts";
import { registerPopoutRoute, routeToPopout, threadPath } from "../../lib/markdown/citations.ts";
import { MaskBroadcastText } from "../../lib/broadcastMode.ts";
import { DesktopBridgeRef, isElectron } from "../../lib/desktop.ts";
import { resolveHandledCommand } from "../../lib/keybindings.ts";
import { registerPopoutWindow } from "../../lib/ownerWindow.ts";
import * as DesktopShell from "../../services/desktop/DesktopShell.ts";
import { Toast } from "../../ui/index.ts";
import { CommandPaletteEvents } from "../palette/commandPaletteSchema.ts";
import { ThreadView, ThreadViewEvents, ThreadViewInEnv } from "../ThreadView.ts";
import { ThreadHandoffDialog, ThreadHandoffDialogEvents } from "../thread/ThreadHandoff.ts";
import { ThreadWorkspaceDialog } from "../thread/threadWorkspace.ts";
import { AppearanceShortcut } from "./AppearanceShortcut.ts";
import { QuitHoldOverlay } from "./QuitHoldOverlay.ts";
import { ThreadPopoutArgs, ThreadPopoutResult } from "./threadPopout.ts";
import { APP_NAME } from "../../lib/appName.ts";
import { trackPenPresses } from "../../lib/pressPointer.ts";

// apps/web/src/threadPopoutStore.ts and ThreadPopoutHost.tsx: the window, and the thread's own root
// in it. The root runs on App's services, so it shares this page's connections and state; it has
// its own language, as an account page's root does. Its toasts and most dialogs show in the main
// window; App's command palette and "Continue without project" show here when asked here.

const CommandPalette = Component.lazy("CommandPalette", () =>
  import("../CommandPalette.ts").then((module) => module.CommandPalette),
);

// apps/web's MAIN_WINDOW_COMMANDS: the app-wide commands a pop-out has no place for. Their keys
// run in the main window, which comes to the front. The sidebar's "new thread without a project"
// listens on the main window's document, so it is not among them.
const MAIN_WINDOW_COMMANDS: ReadonlySet<string> = new Set([
  "commandPalette.toggle",
  "filePicker.toggle",
  "projectSearch.toggle",
  "chat.new",
  "chat.newLocal",
  "usage.open",
  "theme.select",
  "themeEditor.toggle",
]);

const ThreadPopoutRootMessage = UiSchema.TaggedEnum({
  EmittedFromThread: { event: ThreadViewEvents },
  EmittedFromPalette: { event: CommandPaletteEvents },
  PressedMainWindowShortcut: { command: Schema.String },
  ClosedWorkspaceDialog: {},
  EmittedFromHandoffDialog: { event: ThreadHandoffDialogEvents },
});

const ThreadPopoutRootEvents = UiSchema.TaggedEnum({
  Thread: { event: ThreadViewEvents },
  Palette: { event: CommandPaletteEvents },
  WorkspaceDialogClosed: {},
  HandoffDialog: { event: ThreadHandoffDialogEvents },
  MainWindowShortcut: { command: Schema.String },
});
type ThreadPopoutRootEvents = typeof ThreadPopoutRootEvents.Type;

const ThreadPopoutRoot = Html.component({
  name: "ThreadPopoutRoot",
  props: ThreadPopoutArgs,
  model: Schema.Null,
  message: ThreadPopoutRootMessage,
  events: ThreadPopoutRootEvents,
}).make({
  init: () => null,
  update: {
    EmittedFromThread: ($, { event }) => $.emit(ThreadPopoutRootEvents.Thread({ event })),
    EmittedFromPalette: ($, { event }) => $.emit(ThreadPopoutRootEvents.Palette({ event })),
    PressedMainWindowShortcut: ($, { command }) =>
      $.emit(ThreadPopoutRootEvents.MainWindowShortcut({ command })),
    ClosedWorkspaceDialog: ($) => $.emit(ThreadPopoutRootEvents.WorkspaceDialogClosed()),
    EmittedFromHandoffDialog: ($, { event }) =>
      $.emit(ThreadPopoutRootEvents.HandoffDialog({ event })),
  },
  // This window's document: the main window's listeners never hear its keys.
  subscriptions: ({ props }) => [
    HtmlSubscription.onDocument(
      "keydown",
      (press) => {
        if (press.defaultPrevented || press.repeat || press.composing) return undefined;
        const command = resolveHandledCommand(press, MAIN_WINDOW_COMMANDS, {
          keybindings: props.keybindings,
          context: {},
        });
        return command === null
          ? undefined
          : ThreadPopoutRootMessage.PressedMainWindowShortcut({ command });
      },
      { preventDefault: true },
    ),
  ],
  // The window's name in the OS is the thread's title.
  head: ({ props }) => [
    Head.title(props.broadcasting ? APP_NAME : (props.view.fallbackThread?.title ?? "")),
  ],
  view: (h) => {
    const { view, primary, locale, broadcasting, palette, workspaceDialog, handoffDialog } =
      h.props;
    const { keybindings } = h.props;
    const props = { ...view, onScreen: true };
    const onEmit = (event: ThreadViewEvents) =>
      ThreadPopoutRootMessage.EmittedFromThread({ event });
    return I18n(h, {
      key: "i18n",
      props: { locale },
      view: () =>
        Toast.ForwardingOwners(h, () =>
          h.div.class("flex h-dvh min-h-0 flex-col bg-background text-foreground").children(
            primary ? ThreadViewInEnv(h, { props, onEmit }) : ThreadView(h, { props, onEmit }),
            // Cycles in place: the mirrored styles repaint this window, which stays in front.
            AppearanceShortcut(h, { props: { keybindings } }),
            isElectron && QuitHoldOverlay(h, {}),
            broadcasting && h.div.attr("hidden", "").onMount(MaskBroadcastText({})),
            palette !== undefined &&
              CommandPalette(h, {
                key: "command-palette",
                props: palette,
                onEmit: (event) => ThreadPopoutRootMessage.EmittedFromPalette({ event }),
              }),
            workspaceDialog === true &&
              ThreadWorkspaceDialog(h, {
                key: "thread-workspace",
                props: { thread: { environmentId: view.environmentId, threadId: view.threadId } },
                onEmit: () => ThreadPopoutRootMessage.ClosedWorkspaceDialog(),
              }),
            handoffDialog !== undefined &&
              ThreadHandoffDialog(h, {
                key: `thread-handoff:${threadKey(handoffDialog.thread)}`,
                props: handoffDialog,
                onEmit: (event) => ThreadPopoutRootMessage.EmittedFromHandoffDialog({ event }),
              }),
          ),
        ),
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

/**
 * The Router listens for link clicks on this page's document, so a link in the pop-out would load
 * the app in the pop-out instead. As apps/web's pop-out router, an app link there shows in the
 * window of the thread it names, or else navigates this page, which comes to the front.
 */
const followAppLinks = (child: Document, router: Router.Router, revealMain: () => void) => {
  const onClick = (event: MouseEvent) => {
    if (event.defaultPrevented || event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    // Markup parsed in the pop-out is made by its window, so `instanceof` would miss it.
    const anchor = event
      .composedPath()
      .find(
        (node): node is Element =>
          "localName" in node &&
          node.localName === "a" &&
          "hasAttribute" in node &&
          typeof node.hasAttribute === "function" &&
          node.hasAttribute("href"),
      );
    if (anchor === undefined || anchor.hasAttribute("download")) return;
    const target = anchor.getAttribute("target");
    if (target !== null && target !== "" && target.toLowerCase() !== "_self") return;
    const url = new URL(anchor.getAttribute("href") ?? "", document.baseURI);
    if (url.origin !== window.location.origin) return;
    event.preventDefault();
    const path = `${url.pathname}${url.search}${url.hash}`;
    if (routeToPopout(path)) return;
    Effect.runFork(router.navigate(path));
    revealMain();
  };
  child.addEventListener("click", onClick);
  return () => child.removeEventListener("click", onClick);
};

// The desktop's preload only guards the main window; Blink pastes PRIMARY on an uncancelled
// middle mouseup.
const suppressPrimaryPaste = (event: MouseEvent) => {
  if (event.button === 1) event.preventDefault();
};

// `window.open` reuses a window that has the same name, and a closing window keeps its name for a
// moment. A fresh name for each pop-out always makes a new window.
let openedPopouts = 0;

/** The body of `ThreadPopoutWindow`: the window lives as long as the stream runs. */
export const runThreadPopout = (args: ThreadPopoutArgs, changes: Stream.Stream<ThreadPopoutArgs>) =>
  Stream.callback((queue: Queue.Queue<ThreadPopoutResult, Cause.Done>) =>
    Effect.gen(function* () {
      const shell = yield* DesktopShell.DesktopShell;
      const router = yield* Router.Router;
      const runFork = Effect.runForkWith(yield* Effect.context<never>());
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
      trackPenPresses(child.document);
      if ((yield* DesktopBridgeRef)?.getPrimaryPasteEnabled?.() === false) {
        child.addEventListener("mouseup", suppressPrimaryPaste, true);
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => registerPopoutWindow(child, threadKey(args.view))),
        (unregister) => Effect.sync(unregister),
      );
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          registerPopoutRoute(threadPath(args.view.environmentId, args.view.threadId), () =>
            runFork(shell.revealThreadPopout(name)),
          ),
        ),
        (unregister) => Effect.sync(unregister),
      );
      yield* Effect.acquireRelease(
        Effect.sync(() => mirrorDocumentStyles(child.document)),
        (stop) => Effect.sync(stop),
      );
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          followAppLinks(child.document, router, () => runFork(shell.revealWindow)),
        ),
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
        onEmit: (emitted: ThreadPopoutRootEvents) => {
          if (emitted._tag === "Thread") {
            Queue.offerUnsafe(queue, ThreadPopoutResult.Emitted({ event: emitted.event }));
            return;
          }
          if (emitted._tag === "Palette") {
            Queue.offerUnsafe(
              queue,
              ThreadPopoutResult.EmittedFromPalette({ event: emitted.event }),
            );
            return;
          }
          if (emitted._tag === "WorkspaceDialogClosed") {
            Queue.offerUnsafe(queue, ThreadPopoutResult.ClosedWorkspaceDialog());
            return;
          }
          if (emitted._tag === "HandoffDialog") {
            Queue.offerUnsafe(
              queue,
              ThreadPopoutResult.EmittedFromHandoffDialog({ event: emitted.event }),
            );
            return;
          }
          Queue.offerUnsafe(
            queue,
            ThreadPopoutResult.PressedMainWindowShortcut({ command: emitted.command }),
          );
          runFork(shell.revealWindow);
        },
      });
      let seq = args.view.request?.seq;
      yield* Effect.forkScoped(
        Stream.runForEach(changes, (next) => {
          const asked = next.view.request != null && next.view.request.seq !== seq;
          seq = next.view.request?.seq;
          root.setProps(next);
          // What the main window asks of this thread, such as a file to open, shows here.
          return asked && !child.document.hasFocus() ? shell.revealThreadPopout(name) : Effect.void;
        }),
      );
      Queue.offerUnsafe(queue, ThreadPopoutResult.Opened({ name }));
    }),
  );
