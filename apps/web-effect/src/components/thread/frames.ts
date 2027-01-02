import * as HtmlFiles from "effect/ui/html/HtmlFiles";
import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import * as Mount from "effect/ui/Mount";
import * as UiSchema from "effect/ui/UiSchema";
import {
  makeMcpAppHost,
  McpAppHostRefusal,
  mcpAppStyleVariables,
  mcpResourceBytes,
  type McpAppCallToolResult,
  type McpAppHost,
  type McpAppHostContext,
} from "@t3tools/client-runtime/mcp-apps";
import {
  clampHtmlRenderFitHeight,
  HTML_RENDER_CONTAIN_SCROLL_FRAGMENT,
  HTML_RENDER_MAX_FIT_HEIGHT,
  HTML_RENDER_INERT_LINKS_FRAGMENT,
  HTML_RENDER_SELECTION_PARAM,
  htmlRenderFileName,
  htmlRenderResult,
  htmlRenderShortcutsMessage,
  htmlRenderTheme,
  htmlRenderThemeFragment,
  htmlRenderThemeMessage,
  htmlRenderHeightFollower,
  readHtmlRenderContentSize,
  readHtmlRenderImageRequest,
  readHtmlRenderKeyDown,
  readHtmlRenderSelection,
  isHtmlRenderSelectionScrolled,
  readHtmlRenderLinkRequest,
} from "@t3tools/shared/htmlRender";
import {
  clampMcpAppHeight,
  MCP_APP_COLOR_SCHEME_PARAM,
  MCP_APP_DEFAULT_HEIGHT,
  MCP_APP_MAX_HEIGHT,
  mcpAppAllowAttribute,
  mcpAppFileName,
  readMcpAppReference,
} from "@t3tools/shared/mcpApp";
import {
  T3_CODE_DARK_THEME_COLORS,
  T3_CODE_LIGHT_THEME_COLORS,
} from "@t3tools/shared/themePalettes";
import { EnvironmentServers } from "@t3tools/client-runtime/state/server";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import { createElement, Minimize2 } from "lucide";

import { messagesFor } from "../../i18n/messages.ts";
import { isElectron } from "../../lib/desktop.ts";
import { unreachableLoopbackMessage } from "../../lib/loopbackLinks.ts";
import { nativeTitlebarHeight } from "../../lib/nativeTitlebar.ts";
import { openWebLink } from "../../lib/openWebLink.ts";
import * as EnvironmentServices from "../../services/EnvironmentServices.ts";
import * as ServerConfig from "../../services/ServerConfig.ts";
import * as ThreadApi from "../../services/ThreadApi.ts";
import {
  awaitCiteRelease,
  type HtmlRenderShortcuts,
  htmlRenderShortcuts,
  isCiteShortcut,
  isHtmlRenderShortcut,
} from "./htmlRenderShortcuts.ts";
import {
  rememberedRenderHeight,
  rememberRenderHeight,
  renderHeightKey,
} from "./htmlRenderHeights.ts";
import { buttonClass } from "../../ui/Button.ts";
import { Confirmations } from "../../ui/Confirmations.ts";
import { ImageLightbox } from "../../ui/ImageLightbox.ts";
import { mergeClasses } from "../../ui/internal.ts";
import { attachMcpAppDocumentLink } from "./mcpAppDocumentLink.ts";

const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

const Theme = Schema.Literals(["dark", "light"]);
type Theme = typeof Theme.Type;

const renderTheme = (theme: Theme) =>
  htmlRenderTheme(theme === "dark" ? T3_CODE_DARK_THEME_COLORS : T3_CODE_LIGHT_THEME_COLORS, theme);

function showUnavailable(node: HTMLElement, text: string) {
  node.replaceChildren();
  const note = document.createElement("p");
  note.className = "flex size-full items-center justify-center text-xs text-muted-foreground";
  note.textContent = text;
  node.append(note);
}

const popoutPosters = new WeakMap<Window, (target: Window, message: unknown) => void>();

/**
 * apps/web's postMessageFrom: a page takes HTML render shortcuts only from its parent, and a
 * message's source is the window whose code sent it. A pop-out runs no code of its own, so it gets
 * a one-line script that posts for this page.
 */
function postMessageFrom(view: Window, target: Window, message: unknown) {
  let post = view === window ? undefined : popoutPosters.get(view);
  if (view !== window && post === undefined) {
    const script = view.document.createElement("script");
    script.textContent = "window.t3PostMessage=function(t,m){t.postMessage(m,'*')}";
    view.document.head.append(script);
    script.remove();
    const posted: unknown = Reflect.get(view, "t3PostMessage");
    if (typeof posted === "function") {
      post = (to, data) => Reflect.apply(posted, undefined, [to, data]);
      popoutPosters.set(view, post);
    }
  }
  if (post === undefined) target.postMessage(message, "*");
  else post(target, message);
}

const HTML_RENDER_REVEAL_TIMEOUT = "5 seconds";

export const HtmlRenderSelection = Schema.Struct({
  text: Schema.String,
  /** The selection's box in the page's own pixels. */
  left: Schema.Number,
  top: Schema.Number,
  bottom: Schema.Number,
});
export type HtmlRenderSelection = typeof HtmlRenderSelection.Type;

/** Marks the host's menu for a page's selection: focus in it keeps the selection's menu up. */
export const HTML_RENDER_SELECTION_MENU = "data-html-render-selection-menu";

export const HtmlRenderEvent = UiSchema.TaggedEnum({
  /** The full-screen page left an Escape unhandled, so the viewer closes. */
  PressedUnhandledEscape: {},
  /** With `selectable`: the text selected in the page, or none. */
  ChangedSelection: { selection: Schema.NullOr(HtmlRenderSelection) },
});
export type HtmlRenderEvent = typeof HtmlRenderEvent.Type;

/**
 * The page an agent published with `html_render`, in a frame with an opaque origin: never
 * `allow-same-origin`, so the page stays out of the app's session. The page reports its height
 * and asks the host to open links, which only a click inside the frame may do.
 */
export const MountHtmlRender = Mount.makeStream(
  "MountHtmlRender",
  {
    args: {
      /** A ready URL, such as the guest render route; "" mints an asset URL for `attachmentId`. */
      src: Schema.String,
      locale: Schema.String,
      attachmentId: Schema.String,
      title: Schema.String,
      height: Schema.Number,
      theme: Theme,
      /** False in the full-screen viewer, whose card scrolls the whole page. */
      containScroll: Schema.optional(Schema.Boolean),
      /** The page reports its selection, for the host's Cite and Ask in side chat. */
      selectable: Schema.optional(Schema.Boolean),
      /** The host shows a selection it can cite: the Cite Selection shortcut reaches its menu. */
      citeShortcut: Schema.optional(Schema.Boolean),
      /** The full-screen viewer's page: it takes focus and hands back the Escapes it leaves alone. */
      fullscreen: Schema.optional(Schema.Boolean),
      /** The thread's machine; an inline page there remembers the height it measured at its width. */
      environmentId: Schema.optional(Schema.String),
    },
  },
  (node: HTMLElement, initial, changes) =>
    Stream.callback<
      HtmlRenderEvent,
      never,
      ThreadApi.ThreadApi | ImageLightbox | ServerConfig.ServerConfig
    >((queue) =>
      Effect.gen(function* () {
        const api = yield* ThreadApi.ThreadApi;
        const serverConfig = yield* ServerConfig.ServerConfig;
        const lightbox = yield* ImageLightbox;
        const runFork = Effect.runForkWith(yield* Effect.context<never>());
        const fullscreen = initial.fullscreen === true;
        // A thread pop-out draws this into another window, whose frames post to that window.
        const view = node.ownerDocument.defaultView ?? window;
        const environmentId = fullscreen ? undefined : initial.environmentId;
        const heightKey = (width: number) =>
          environmentId === undefined
            ? undefined
            : renderHeightKey(environmentId, initial.attachmentId, width);
        const openingKey = heightKey(node.getBoundingClientRect().width);
        const remembered =
          openingKey === undefined ? undefined : rememberedRenderHeight(openingKey);
        node.style.height = `${remembered ?? initial.height}px`;
        const url =
          initial.src.length > 0
            ? Option.some(initial.src)
            : yield* api
                .assetUrl({
                  _tag: "attachment",
                  attachmentId: initial.attachmentId,
                  fileName: htmlRenderFileName(initial.title),
                  mimeType: "text/html",
                  disposition: "inline",
                })
                .pipe(Effect.option);
        if (url._tag === "None") {
          showUnavailable(
            node,
            messagesFor(initial.locale)(msg`Unable to load ${{ title: initial.title }}`),
          );
          return;
        }
        const frame = document.createElement("iframe");
        frame.title = initial.title;
        frame.setAttribute("sandbox", "allow-scripts allow-forms");
        frame.setAttribute("allow", "fullscreen");
        frame.loading = fullscreen ? "eager" : "lazy";
        frame.className = mergeClasses("block size-full border-0", fullscreen && "outline-none");
        // apps/web's useHtmlRenderReveal: a page at an estimated height stays hidden until it
        // reports its own or loads, so it never paints clipped first.
        let revealed = remembered !== undefined;
        let revealTimer: Fiber.Fiber<void> | undefined;
        const reveal = () => {
          if (revealed) return;
          revealed = true;
          if (revealTimer !== undefined) runFork(Fiber.interrupt(revealTimer));
          frame.classList.remove("opacity-0");
          frame.classList.add("transition-opacity", "delay-50", "duration-0");
        };
        if (!revealed) {
          frame.classList.add("opacity-0");
          // A page can report no height and never load, so it shows after its time on screen.
          if (typeof IntersectionObserver !== "undefined") {
            yield* Effect.acquireRelease(
              Effect.sync(() => {
                const observer = new IntersectionObserver((entries) => {
                  if (revealed) return;
                  if (revealTimer !== undefined) runFork(Fiber.interrupt(revealTimer));
                  revealTimer = entries.at(-1)?.isIntersecting
                    ? runFork(
                        Effect.sleep(HTML_RENDER_REVEAL_TIMEOUT).pipe(
                          Effect.andThen(Effect.sync(reveal)),
                        ),
                      )
                    : undefined;
                });
                observer.observe(frame);
                return observer;
              }),
              (observer) => Effect.sync(() => observer.disconnect()),
            );
          }
        }
        let theme = renderTheme(initial.theme);
        const pageUrl = new URL(url.value.split("#", 1)[0]!, view.location.href);
        // The server adds the script that reports the page's selection to the host.
        if (initial.selectable === true) pageUrl.searchParams.set(HTML_RENDER_SELECTION_PARAM, "");
        frame.src = `${initial.selectable === true ? pageUrl.href : url.value.split("#", 1)[0]}${htmlRenderThemeFragment(theme)}${HTML_RENDER_INERT_LINKS_FRAGMENT}${initial.containScroll === false ? "" : HTML_RENDER_CONTAIN_SCROLL_FRAGMENT}`;
        const postTheme = () =>
          frame.contentWindow?.postMessage(htmlRenderThemeMessage(theme), "*");
        // apps/web forwards app shortcuts the focused page would otherwise keep.
        let shortcuts: HtmlRenderShortcuts = { shortcuts: [], blocked: [] };
        let keybindings: {
          readonly primary: ResolvedKeybindingsConfig;
          readonly own: ResolvedKeybindingsConfig;
        } = { primary: [], own: [] };
        let citeShortcut = initial.citeShortcut === true;
        const refreshShortcuts = () => {
          shortcuts = htmlRenderShortcuts(
            keybindings.primary,
            view.navigator.platform,
            keybindings.own,
            citeShortcut,
          );
          postShortcuts();
        };
        const postShortcuts = () => {
          const page = frame.contentWindow;
          if (page !== null) {
            postMessageFrom(
              view,
              page,
              htmlRenderShortcutsMessage(shortcuts.shortcuts, shortcuts.blocked),
            );
          }
        };
        frame.addEventListener("load", () => {
          reveal();
          if (initial.selectable === true) {
            Queue.offerUnsafe(queue, HtmlRenderEvent.ChangedSelection({ selection: null }));
          }
          // A navigation can leave the frame element focused while keys still go to the old document.
          if (fullscreen && view.document.activeElement === frame) frame.contentWindow?.focus();
          postTheme();
          postShortcuts();
        });
        const followHeight = htmlRenderHeightFollower();
        // Focus given to a frame before its page arrives stays with the blank document the page
        // replaces, so the dialog holds it until the first height. A fast page sends that while
        // focus is still where it was before the dialog opened.
        const opener = view.document.activeElement;
        let awaitingHeight = fullscreen;
        const onMessage = (event: MessageEvent) => {
          if (event.source !== frame.contentWindow) return;
          const size = readHtmlRenderContentSize(event.data);
          if (size !== undefined) {
            if (awaitingHeight) {
              awaitingHeight = false;
              const active = view.document.activeElement;
              if (
                active === node.closest('[role="dialog"]') ||
                active === opener ||
                active === view.document.body
              ) {
                frame.focus({ preventScroll: true });
              }
            }
            // Older published pages only send a height.
            const key = heightKey(size.width ?? node.getBoundingClientRect().width);
            // A paused height can land after the frame is gone, and must not be saved for its next mount.
            followHeight(size.height, frame.clientWidth, (height) => {
              if (!node.isConnected) return;
              // A held page asks for more than it gets, so its height would reopen it taller.
              const held = height < clampHtmlRenderFitHeight(size.height);
              if (key !== undefined) {
                rememberRenderHeight(key, held ? HTML_RENDER_MAX_FIT_HEIGHT : size.height);
              }
              node.style.height = `${height}px`;
            });
            reveal();
            return;
          }
          const active = view.document.activeElement;
          if (initial.selectable === true) {
            const selection = readHtmlRenderSelection(event.data);
            if (selection !== undefined) {
              // Leaving the page for the host's menu clears its selection report, not the menu;
              // the page scrolling does.
              if (
                active === frame ||
                (selection === null &&
                  (active?.closest(`[${HTML_RENDER_SELECTION_MENU}]`) == null ||
                    isHtmlRenderSelectionScrolled(event.data)))
              ) {
                Queue.offerUnsafe(queue, HtmlRenderEvent.ChangedSelection({ selection }));
              }
              return;
            }
          }
          if (active !== frame) return;
          const key = readHtmlRenderKeyDown(event.data);
          // Escape does not grant transient user activation.
          if (key?.key === "Escape") {
            // A modified Escape is another shortcut, which leaves the full-screen page open.
            const plain = !key.metaKey && !key.ctrlKey && !key.altKey && !key.shiftKey;
            if (fullscreen && plain) {
              Queue.offerUnsafe(queue, HtmlRenderEvent.PressedUnhandledEscape());
            }
            return;
          }
          if (view.navigator.userActivation?.isActive === false) return;
          if (key !== undefined) {
            if (isHtmlRenderShortcut(key, shortcuts, view.navigator.platform)) {
              if (citeShortcut && isCiteShortcut(key, keybindings.primary)) {
                const menu = node.parentElement?.querySelector<HTMLElement>(
                  `[${HTML_RENDER_SELECTION_MENU}]`,
                );
                if (menu != null) awaitCiteRelease(menu, key, keybindings.primary);
                return;
              }
              frame.dispatchEvent(
                new view.KeyboardEvent("keydown", {
                  ...key,
                  view,
                  bubbles: true,
                  cancelable: true,
                }),
              );
            }
            return;
          }
          const link = readHtmlRenderLinkRequest(event.data);
          if (link !== undefined) {
            view.open(link.url, "_blank", "noopener,noreferrer");
            frame.contentWindow?.postMessage(htmlRenderResult(link.id), "*");
            return;
          }
          // A pressed image opens the viewer with the page's other images, as apps/web.
          const image = readHtmlRenderImageRequest(event.data);
          if (image !== undefined) {
            runFork(
              lightbox.show({
                items: image.images.map(({ src, name }) => ({
                  src,
                  name,
                  kind: "image",
                  remote: /^https?:/i.test(src),
                })),
                index: image.index,
              }),
            );
          }
        };
        yield* Effect.acquireRelease(
          Effect.sync(() => view.addEventListener("message", onMessage)),
          () => Effect.sync(() => view.removeEventListener("message", onMessage)),
        );
        node.replaceChildren(frame);
        if (fullscreen) {
          // Safari types at the text cursor, not at the focus, so a cursor left in the message box
          // would take the keys pressed here. It goes back on close, unless something else was
          // selected since.
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              const selection = view.document.getSelection();
              const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
              selection?.removeAllRanges();
              return { selection, range };
            }),
            ({ selection, range }) =>
              Effect.sync(() => {
                if (range && selection?.rangeCount === 0) selection.addRange(range);
              }),
          );
        }
        // apps/web: the app's shortcuts are the primary's; the thread's own environment's chords
        // are blocked too, so a page on a linked machine forwards neither machine's.
        const servers = yield* Effect.serviceOption(EnvironmentServers.EnvironmentServers);
        const environments = yield* Effect.serviceOption(EnvironmentServices.EnvironmentServices);
        const primaryConfig =
          Option.isSome(servers) && Option.isSome(environments)
            ? Stream.unwrap(
                Effect.map(environments.value.primaryId, (primaryId) =>
                  servers.value.config(primaryId).pipe(Stream.filter((config) => config !== null)),
                ),
              )
            : serverConfig.config;
        yield* Stream.runForEach(
          Stream.zipLatest(primaryConfig, serverConfig.config),
          ([primary, own]) =>
            Effect.sync(() => {
              keybindings = { primary: primary.keybindings, own: own.keybindings };
              refreshShortcuts();
            }),
        ).pipe(Effect.forkScoped);
        yield* Stream.runForEach(changes, (next) =>
          Effect.sync(() => {
            theme = renderTheme(next.theme);
            postTheme();
            if ((next.citeShortcut === true) !== citeShortcut) {
              citeShortcut = next.citeShortcut === true;
              refreshShortcuts();
            }
          }),
        ).pipe(Effect.forkScoped);
      }),
    ),
);

const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;
/**
 * The promise callbacks client-runtime's MCP Apps host takes, run in the mount's scope: when the
 * row goes, a tool call or confirm still in flight is interrupted and its promise rejects.
 */
export const makeHostCallbacks = Effect.gen(function* () {
  const confirmations = yield* Confirmations;
  const runPromise = yield* FiberSet.makeRuntimePromise();
  const run = <A, E extends { readonly _tag: string; readonly message: string }>(
    effect: Effect.Effect<A, E>,
  ) =>
    runPromise(
      effect.pipe(
        Effect.mapError(
          (error) => new McpAppHostRefusal({ message: ThreadApi.threadApiErrorText(error) }),
        ),
      ),
    );
  // apps/web asks through its in-app confirm dialog: the question is the title, the rest
  // (a tool's arguments) the description, with the default variant.
  const confirm = async (title: string, description?: string) => {
    const approved = await runPromise(confirmations.ask({ title, description }));
    if (!approved) throw new McpAppHostRefusal({ message: "Declined by the user." });
  };
  return { run, confirm };
});

const fullscreenSupported =
  typeof HTMLElement !== "undefined" && "popover" in HTMLElement.prototype;
// Activation left by input elsewhere in T3 must not open full screen.
const PAGE_ACTIVATION_MS = 5_000;

/** What an MCP app asks of the thread that shows it. */
export const McpAppEvent = UiSchema.TaggedEnum({
  /** The user approved a message the app wrote; the thread sends it as theirs, queued. */
  RequestedSendMessage: { text: Schema.String },
  /** The app entered or left full screen; its row must stay rendered while it is full screen. */
  ChangedFullscreen: { fullscreen: Schema.Boolean },
});
export type McpAppEvent = typeof McpAppEvent.Type;

/**
 * An MCP app the tool call returned, hosted over the MCP Apps bridge from client-runtime. Tool
 * calls that write, messages and downloads ask first. Full screen is a popover over the box that
 * holds the frame, so the frame never moves and the app keeps running; the row keeps its inline
 * height meanwhile.
 */
export const MountMcpApp = Mount.makeStream(
  "MountMcpApp",
  {
    args: {
      /** The environment the thread runs on; its own thread links open in T3. */
      environmentId: Schema.optional(EnvironmentId),
      threadId: ThreadId,
      conversationThreadId: ThreadId,
      itemId: TurnItemId,
      revision: Schema.String,
      appJson: Schema.String,
      locale: Schema.String,
      theme: Theme,
      /**
       * False while its thread stays mounted but hidden: the app is closed, keeping its height,
       * and opens again when the thread shows.
       */
      onScreen: Schema.Boolean,
      /** The thread waits on the user, so the app leaves full screen and may not enter it. */
      awaitingUser: Schema.optional(Schema.Boolean),
    },
  },
  (node: HTMLElement, initial, changes) =>
    Stream.callback<McpAppEvent, never, ThreadApi.ThreadApi | Confirmations>((queue) =>
      Effect.gen(function* () {
        const api = yield* ThreadApi.ThreadApi;
        const m = messagesFor(initial.locale);
        // A thread pop-out draws this into another window, whose frames post to that window.
        const view = node.ownerDocument.defaultView ?? window;
        const emit = (event: McpAppEvent) => Queue.offerUnsafe(queue, event);
        const app = readMcpAppReference(
          yield* decodeJson(initial.appJson).pipe(Effect.orElseSucceed(() => undefined)),
        );
        if (app === undefined) {
          showUnavailable(node, m(msg("This app could not be loaded.")));
          return;
        }
        const target = { threadId: initial.threadId, itemId: initial.itemId };
        let theme = renderTheme(initial.theme);
        let awaitingUser = initial.awaitingUser === true;
        let height = MCP_APP_DEFAULT_HEIGHT;
        node.style.height = `${height}px`;
        // apps/web frames the height-holding box; content-box keeps the iframe at the reported height.
        const frameApp = (framed: boolean) => {
          if (app.prefersBorder !== true) return;
          for (const name of [
            "box-content",
            "overflow-hidden",
            "rounded-lg",
            "border",
            "border-border",
          ])
            node.classList.toggle(name, framed);
        };
        frameApp(true);

        const { run, confirm: ask } = yield* makeHostCallbacks;
        const runFork = yield* FiberSet.makeRuntime();

        // Each document gets its own id, so its proof binds the bridge to that document alone.
        const mintDocument = Effect.suspend(() =>
          api.mintedAsset({
            _tag: "attachment",
            attachmentId: app.attachmentId,
            fileName: mcpAppFileName(app),
            mimeType: "text/html",
            disposition: "inline",
            renderIntent: "mcp-app",
            mcpAppDocumentId: SecureRandom.uuidV4Unsafe(),
          }),
        ).pipe(Effect.option);
        const unableToLoad = () =>
          showUnavailable(node, m(msg`Unable to load the ${{ server: app.server }} app`));
        // Only a server that binds the app to its document gets a bridge.
        const needsNewerServer = () =>
          showUnavailable(
            node,
            m(
              msg`The ${{ server: app.server }} app needs a newer ${{ app: "T3 Code" }} server on this environment. Update the server to use it.`,
            ),
          );
        const minted = yield* mintDocument;
        if (minted._tag === "None") {
          unableToLoad();
          return;
        }
        if (minted.value.mcpAppDocumentProof === undefined) {
          needsNewerServer();
          return;
        }
        let appDocument = { url: minted.value.url, proof: minted.value.mcpAppDocumentProof };
        const toolDefinition = yield* api.mcpToolInfo({ ...target, name: app.tool }).pipe(
          Effect.map((info) => info.tool),
          Effect.orElseSucceed(() => undefined),
        );
        const stored = yield* api
          .turnItem({
            threadId: initial.threadId,
            itemId: initial.itemId,
            revision: initial.revision,
          })
          .pipe(Effect.orElseSucceed(() => null));

        // Input inside the frame never reaches this document, so only page input counts here.
        let lastPageInputAt = view.navigator.userActivation?.isActive
          ? performance.now()
          : Number.NEGATIVE_INFINITY;
        const notePageInput = () => {
          lastPageInputAt = performance.now();
        };
        const pageInputTypes = ["pointerdown", "pointerup", "touchend", "keydown"] as const;
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            for (const type of pageInputTypes) view.addEventListener(type, notePageInput, true);
          }),
          () =>
            Effect.sync(() => {
              for (const type of pageInputTypes)
                view.removeEventListener(type, notePageInput, true);
            }),
        );

        let host: McpAppHost | null = null;
        let frame: HTMLIFrameElement | null = null;
        let chrome: HTMLElement | null = null;
        let displayMode: "inline" | "fullscreen" = "inline";
        let asking = 0;
        // The app closed itself and shows "Show app" until the user opens it again.
        let closed = false;
        // The app left its page, or its document never proved itself; it stays stopped.
        let stopped = false;

        const box = document.createElement("div");
        const styleBox = () => {
          const fullscreen = displayMode === "fullscreen";
          box.className = mergeClasses(
            "relative size-full overflow-hidden",
            fullscreen
              ? "fixed inset-0 m-0 flex h-dvh max-h-none w-dvw max-w-none flex-col border-0 bg-background p-0"
              : "block! static! m-0 border-0 bg-transparent p-0 text-inherit",
          );
          // Keeps the header clear of the native window controls.
          box.style.paddingTop = fullscreen ? `${nativeTitlebarHeight()}px` : "";
          box.toggleAttribute("data-mcp-app-fullscreen", fullscreen);
          if (frame !== null) {
            frame.className = mergeClasses(
              "block w-full border-0",
              fullscreen ? "min-h-0 flex-1" : "h-full",
            );
          }
        };

        const leaveFullscreen = () => {
          if (displayMode !== "fullscreen") return;
          displayMode = "inline";
          chrome?.remove();
          chrome = null;
          styleBox();
          if (box.matches(":popover-open")) box.hidePopover();
          emit(McpAppEvent.ChangedFullscreen({ fullscreen: false }));
          host?.updateHostContext();
        };

        const fullscreenChrome = () => {
          const bar = document.createElement("div");
          bar.className =
            "flex h-10 shrink-0 items-center justify-between border-border border-b px-3 text-sm";
          const name = document.createElement("span");
          name.className = "truncate";
          name.textContent = app.server;
          const exit = document.createElement("button");
          exit.type = "button";
          exit.setAttribute("data-slot", "button");
          exit.className = buttonClass({ size: "icon-sm", variant: "ghost" });
          exit.setAttribute("aria-label", m(msg("Exit full screen")));
          exit.append(createElement(Minimize2, { class: "size-4", "aria-hidden": "true" }));
          exit.addEventListener("click", leaveFullscreen);
          bar.append(name, exit);
          return bar;
        };

        const enterFullscreen = () => {
          displayMode = "fullscreen";
          chrome = fullscreenChrome();
          box.prepend(chrome);
          styleBox();
          if (!box.matches(":popover-open")) box.showPopover();
          emit(McpAppEvent.ChangedFullscreen({ fullscreen: true }));
          host?.updateHostContext();
        };

        if (fullscreenSupported) {
          // The top layer escapes the timeline's containment without moving the frame.
          box.popover = "auto";
          // Light dismiss (Escape) closes the popover on its own.
          box.addEventListener("toggle", (event) => {
            if (event.newState === "closed") leaveFullscreen();
          });
          box.addEventListener("focusout", (event) => {
            const next = event.relatedTarget;
            if (next instanceof Node && !box.contains(next)) leaveFullscreen();
          });
        }

        let width = 0;
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            // A pop-out's own window reports its resizes; the main window's reports them late.
            const observer = new (box.ownerDocument.defaultView ?? window).ResizeObserver(
              ([entry]) => {
                const next = Math.round(entry?.contentRect.width ?? 0);
                // Full screen reports the viewport, which can change height alone.
                if (next === width && displayMode !== "fullscreen") return;
                width = next;
                host?.updateHostContext();
              },
            );
            observer.observe(box);
            return observer;
          }),
          (observer) => Effect.sync(() => observer.disconnect()),
        );

        // Approvals show inline, above the app.
        const confirm = async (title: string, description?: string) => {
          leaveFullscreen();
          asking += 1;
          try {
            await ask(title, description);
          } finally {
            asking -= 1;
          }
        };

        const showClosed = () => {
          close?.();
          close = null;
          closed = true;
          node.style.height = "";
          frameApp(false);
          const row = document.createElement("div");
          row.className =
            "flex items-center justify-between gap-2 rounded-lg border border-border px-3 py-2 text-muted-foreground text-xs";
          const text = document.createElement("span");
          text.textContent = m(msg`The ${{ server: app.server }} app was closed`);
          const show = document.createElement("button");
          show.type = "button";
          show.setAttribute("data-slot", "button");
          show.className = buttonClass({ size: "xs", variant: "ghost" });
          show.textContent = m(msg("Show app"));
          show.addEventListener("click", () => {
            show.disabled = true;
            // A fresh document gets a fresh URL.
            runFork(
              mintDocument.pipe(
                Effect.flatMap((next) =>
                  Effect.sync(() => {
                    if (!closed) return;
                    closed = false;
                    node.style.height = `${height}px`;
                    frameApp(true);
                    if (next._tag === "None") {
                      unableToLoad();
                      return;
                    }
                    if (next.value.mcpAppDocumentProof === undefined) {
                      needsNewerServer();
                      return;
                    }
                    appDocument = { url: next.value.url, proof: next.value.mcpAppDocumentProof };
                    close = open();
                  }),
                ),
              ),
            );
          });
          row.append(text, show);
          node.replaceChildren(row);
        };

        // Opens the app in a fresh frame; the returned close tears it down and removes the frame.
        const open = () => {
          const appFrame = document.createElement("iframe");
          frame = appFrame;
          appFrame.title = m(msg`${{ server: app.server }} app`);
          // Omitting allow-same-origin isolates the app from the session.
          appFrame.setAttribute("sandbox", "allow-scripts allow-forms");
          appFrame.setAttribute("allow", mcpAppAllowAttribute(app.permissions));
          appFrame.referrerPolicy = "no-referrer";
          appFrame.style.colorScheme = theme.appearance;
          // The app paints before `ui/initialize`, so it reads the initial scheme from its URL.
          const src = new URL(appDocument.url, window.location.href);
          src.searchParams.set(MCP_APP_COLOR_SCHEME_PARAM, theme.appearance);

          const hostContext = (): McpAppHostContext => ({
            theme: theme.appearance,
            styles: { variables: mcpAppStyleVariables(theme.variables) },
            displayMode,
            availableDisplayModes: fullscreenSupported ? ["inline", "fullscreen"] : ["inline"],
            containerDimensions:
              displayMode === "fullscreen"
                ? {
                    width: appFrame.clientWidth || view.innerWidth,
                    height: appFrame.clientHeight || view.innerHeight,
                  }
                : { width: node.clientWidth, maxHeight: MCP_APP_MAX_HEIGHT },
            platform: isElectron ? "desktop" : "web",
            locale: navigator.language,
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            userAgent: "t3-code",
            deviceCapabilities: {
              touch: view.matchMedia("(pointer: coarse)").matches,
              hover: view.matchMedia("(hover: hover)").matches,
            },
            safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
            ...(toolDefinition === undefined ? {} : { toolInfo: { tool: toolDefinition } }),
          });

          const documentLink = attachMcpAppDocumentLink(
            appFrame,
            appDocument.proof,
            (data) => appHost.receive(data),
            (reason) => {
              leaveFullscreen();
              stopped = true;
              host = null;
              frame = null;
              close = null;
              appHost.dispose();
              if (reason === "missing") needsNewerServer();
              else
                showUnavailable(
                  node,
                  m(msg`The ${{ server: app.server }} app left its page and was stopped`),
                );
            },
            view,
          );
          const requireCurrentDocument = () => {
            if (host !== appHost) {
              throw new McpAppHostRefusal({ message: "The app document was closed." });
            }
          };
          const appHost = makeMcpAppHost({
            app,
            hostVersion: "web-effect",
            post: documentLink.post,
            hostContext,
            callTool: async ({ name, arguments: args }) => {
              const info = await run(api.mcpToolInfo({ ...target, name }));
              requireCurrentDocument();
              if (!info.callable)
                throw new McpAppHostRefusal({ message: "This app cannot call that tool." });
              if (!info.readOnly) {
                await confirm(
                  m(msg`Allow ${{ server: app.server }} to run ${{ tool: info.title ?? name }}?`),
                  JSON.stringify(args, null, 2),
                );
              }
              requireCurrentDocument();
              return run(api.mcpCallTool({ ...target, name, arguments: args }));
            },
            readResource: ({ uri }) => run(api.mcpReadResource({ ...target, uri })),
            openLink: async (link) => {
              if (
                view.document.activeElement !== appFrame ||
                !view.navigator.userActivation?.isActive
              ) {
                throw new McpAppHostRefusal({
                  message: "Links open only from a click in the app.",
                });
              }
              // apps/web: a link to a thread on this environment opens it here, not in a browser tab.
              const environmentId = initial.environmentId;
              const thread = parseThreadLinkHref(link);
              if (
                environmentId !== undefined &&
                thread !== null &&
                (thread.environmentId ?? environmentId) === environmentId
              ) {
                const here = encodeURIComponent(environmentId);
                const path = `/linked/${here}/${here}/${encodeURIComponent(thread.threadId)}`;
                window.history.pushState(null, "", path);
                window.dispatchEvent(new PopStateEvent("popstate"));
                return;
              }
              // apps/web's useOpenLink: the thread's in-app browser where it can, and a loopback
              // link by its route to the environment or a refusal naming the port.
              const opened = await run(
                openWebLink(link, initial.conversationThreadId).pipe(
                  Effect.mapError(
                    (error) =>
                      new McpAppHostRefusal({
                        message: unreachableLoopbackMessage(error.port, m),
                      }),
                  ),
                ),
              );
              if (!opened) throw new McpAppHostRefusal({ message: "Unable to open link." });
            },
            sendMessage: async (text) => {
              await confirm(m(msg`Send this message from ${{ server: app.server }}?`), text);
              requireCurrentDocument();
              emit(McpAppEvent.RequestedSendMessage({ text }));
            },
            updateModelContext: (update) =>
              run(
                api.mcpUpdateModelContext({
                  ...target,
                  conversationThreadId: initial.conversationThreadId,
                  ...update,
                }),
              ),
            requestDisplayMode: async (mode) => {
              if (mode !== "fullscreen") {
                leaveFullscreen();
                return "inline";
              }
              const otherFullscreen = view.document.querySelector("[data-mcp-app-fullscreen]");
              if (
                !fullscreenSupported ||
                view.document.activeElement !== appFrame ||
                !view.navigator.userActivation?.isActive ||
                performance.now() - lastPageInputAt < PAGE_ACTIVATION_MS ||
                awaitingUser ||
                asking > 0 ||
                (otherFullscreen !== null && otherFullscreen !== box)
              ) {
                return displayMode;
              }
              if (displayMode !== "fullscreen") enterFullscreen();
              return "fullscreen";
            },
            downloadFile: async (files) => {
              await confirm(
                m(
                  msg`Save ${{ names: files.map((file) => file.name).join(", ") }} from ${{ server: app.server }}?`,
                ),
              );
              for (const file of files) {
                requireCurrentDocument();
                let bytes: Uint8Array | undefined;
                let mimeType = file.mimeType ?? "application/octet-stream";
                if (file._tag === "embedded") {
                  bytes = file.bytes;
                } else {
                  const read = await run(api.mcpReadResource({ ...target, uri: file.uri }));
                  const content = read.contents[0];
                  bytes = mcpResourceBytes(content);
                  const declared = (content as { readonly mimeType?: unknown } | undefined)
                    ?.mimeType;
                  if (typeof declared === "string") mimeType = declared;
                }
                if (bytes === undefined) {
                  throw new McpAppHostRefusal({ message: `${file.name} has no contents.` });
                }
                if (bytes.byteLength > MAX_DOWNLOAD_BYTES) {
                  throw new McpAppHostRefusal({ message: `${file.name} is too large to save.` });
                }
                requireCurrentDocument();
                await run(
                  HtmlFiles.download(new File([bytes.slice()], file.name, { type: mimeType })),
                );
              }
            },
            onRequestTeardown: () => {
              if (displayMode === "fullscreen") {
                leaveFullscreen();
                return;
              }
              // A replacement document may have opened while this one wound down.
              void appHost.teardown().then(() => {
                if (host === appHost) showClosed();
              });
            },
            onSizeChanged: (size) => {
              // Full screen reports the viewport, not the inline height to restore.
              if (displayMode === "fullscreen" || size.height === undefined) return;
              height = clampMcpAppHeight(size.height);
              node.style.height = `${height}px`;
            },
          });
          if (stored?.type === "dynamic_tool") {
            appHost.setToolCall({
              arguments: stored.input,
              result: (stored.output as { readonly result?: McpAppCallToolResult } | undefined)
                ?.result,
            });
          }
          host = appHost;
          appFrame.src = src.toString();
          box.replaceChildren(appFrame);
          styleBox();
          node.replaceChildren(box);
          return () => {
            leaveFullscreen();
            host = null;
            frame = null;
            void appHost.teardown();
            appHost.dispose();
            documentLink.dispose();
            if (box.parentNode === node) node.replaceChildren();
          };
        };
        let close: (() => void) | null = initial.onScreen ? open() : null;
        yield* Stream.runForEach(changes, (next) =>
          Effect.sync(() => {
            theme = renderTheme(next.theme);
            if (frame !== null) frame.style.colorScheme = theme.appearance;
            const stepAside = next.awaitingUser === true && !awaitingUser;
            awaitingUser = next.awaitingUser === true;
            if (stepAside) leaveFullscreen();
            if (next.onScreen && close === null && !closed && !stopped) close = open();
            else if (!next.onScreen && close !== null) {
              close();
              close = null;
            } else host?.updateHostContext();
          }),
        ).pipe(Effect.ensuring(Effect.sync(() => close?.())), Effect.forkScoped);
      }),
    ),
);
