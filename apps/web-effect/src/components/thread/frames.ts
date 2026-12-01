import { ThreadId, TurnItemId } from "@t3tools/contracts";
import { Component, Mount } from "@effect/ui";
import {
  makeMcpAppHost,
  McpAppHostRefusal,
  mcpAppStyleVariables,
  mcpResourceBytes,
  type McpAppCallToolResult,
  type McpAppHostContext,
} from "@t3tools/client-runtime/mcp-apps";
import {
  HTML_RENDER_CONTAIN_SCROLL_FRAGMENT,
  HTML_RENDER_MAX_FIT_HEIGHT,
  HTML_RENDER_MIN_HEIGHT,
  htmlRenderFileName,
  htmlRenderResult,
  htmlRenderTheme,
  htmlRenderThemeFragment,
  htmlRenderThemeMessage,
  readHtmlRenderContentHeight,
  readHtmlRenderLinkRequest,
} from "@t3tools/shared/htmlRender";
import {
  clampMcpAppHeight,
  MCP_APP_COLOR_SCHEME_PARAM,
  MCP_APP_DEFAULT_HEIGHT,
  MCP_APP_DOCUMENT_MESSAGE,
  MCP_APP_MAX_HEIGHT,
  mcpAppAllowAttribute,
  mcpAppFileName,
  readMcpAppReference,
} from "@t3tools/shared/mcpApp";
import {
  T3_CODE_DARK_THEME_COLORS,
  T3_CODE_LIGHT_THEME_COLORS,
} from "@t3tools/shared/themePalettes";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";

import { messagesFor } from "../../i18n/messages.ts";

import * as ThreadApi from "../../services/ThreadApi.ts";
import { Confirm } from "../../ui/index.ts";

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

/**
 * The page an agent published with `html_render`, in a frame with an opaque origin: never
 * `allow-same-origin`, so the page stays out of the app's session. The page reports its height
 * and asks the host to open links, which only a click inside the frame may do.
 */
export const MountHtmlRender = Mount.make(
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
    },
  },
  (node: HTMLElement, initial, changes) =>
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      node.style.height = `${initial.height}px`;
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
          messagesFor(initial.locale)(msg("Unable to load {title}", { title: initial.title })),
        );
        return Component.noop;
      }
      const frame = document.createElement("iframe");
      frame.title = initial.title;
      frame.setAttribute("sandbox", "allow-scripts allow-forms");
      frame.setAttribute("allow", "fullscreen");
      frame.loading = "lazy";
      frame.className = "block size-full border-0";
      let theme = renderTheme(initial.theme);
      frame.src = `${url.value.split("#", 1)[0]}${htmlRenderThemeFragment(theme)}${HTML_RENDER_CONTAIN_SCROLL_FRAGMENT}`;
      const postTheme = () => frame.contentWindow?.postMessage(htmlRenderThemeMessage(theme), "*");
      frame.addEventListener("load", postTheme);
      const onMessage = (event: MessageEvent) => {
        if (event.source !== frame.contentWindow) return;
        const height = readHtmlRenderContentHeight(event.data);
        if (height !== undefined) {
          node.style.height = `${Math.min(HTML_RENDER_MAX_FIT_HEIGHT, Math.max(HTML_RENDER_MIN_HEIGHT, Math.ceil(height)))}px`;
          return;
        }
        if (document.activeElement !== frame || navigator.userActivation?.isActive === false)
          return;
        const link = readHtmlRenderLinkRequest(event.data);
        if (link !== undefined) {
          window.open(link.url, "_blank", "noopener,noreferrer");
          frame.contentWindow?.postMessage(htmlRenderResult(link.id), "*");
        }
      };
      window.addEventListener("message", onMessage);
      node.replaceChildren(frame);
      yield* Stream.runForEach(changes, (next) =>
        Effect.sync(() => {
          theme = renderTheme(next.theme);
          postTheme();
        }),
      ).pipe(Effect.ensuring(Effect.sync(() => window.removeEventListener("message", onMessage))));
      return Component.noop;
    }),
);

const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;
const MAX_UNCONFIRMED_MESSAGES = 256;

/**
 * Ties the bridge to the frame's first document: its bootstrap hands over a private port, and
 * the host acts on a message only after that document confirms it sent it (mirrors
 * apps/web mcpAppDocumentLink). A frame without the bootstrap gets no bridge.
 */
function attachDocumentLink(
  frame: HTMLIFrameElement,
  deliver: (data: unknown) => void,
  onMissing: () => void,
) {
  let link: MessagePort | false | null = null;
  let nextProbe = 0;
  const unconfirmed = new Map<number, unknown>();
  return {
    receive: (event: MessageEvent) => {
      if (event.source === null || event.source !== frame.contentWindow || link === false) return;
      if (link === null) {
        const port = event.data?.t3 === MCP_APP_DOCUMENT_MESSAGE ? (event.ports[0] ?? null) : null;
        if (port === null) {
          link = false;
          onMissing();
          return;
        }
        link = port;
        port.onmessage = (reply: MessageEvent) => {
          const probe: unknown = reply.data?.alive;
          if (typeof probe !== "number" || !unconfirmed.has(probe)) return;
          const data = unconfirmed.get(probe);
          unconfirmed.delete(probe);
          deliver(data);
        };
        return;
      }
      if (unconfirmed.size >= MAX_UNCONFIRMED_MESSAGES) return;
      unconfirmed.set(nextProbe, event.data);
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- A MessagePort takes no target origin.
      link.postMessage({ alive: nextProbe });
      nextProbe += 1;
    },
    post: (message: unknown) => {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- A MessagePort takes no target origin.
      if (link) link.postMessage({ message, origin: window.location.origin });
    },
  };
}

function saveBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/**
 * An MCP app the tool call returned, hosted inline over the MCP Apps bridge from
 * client-runtime. Tool calls that write, messages and downloads ask first; full screen is not
 * offered here, so the app stays inline.
 */
export const MountMcpApp = Mount.make(
  "MountMcpApp",
  {
    args: {
      threadId: ThreadId,
      conversationThreadId: ThreadId,
      itemId: TurnItemId,
      revision: Schema.String,
      appJson: Schema.String,
      locale: Schema.String,
      theme: Theme,
    },
  },
  (node: HTMLElement, initial, changes) =>
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      const context = yield* Effect.context<ThreadApi.ThreadApi>();
      const m = messagesFor(initial.locale);
      const app = readMcpAppReference(
        yield* decodeJson(initial.appJson).pipe(Effect.orElseSucceed(() => undefined)),
      );
      if (app === undefined) {
        showUnavailable(node, m(msg("This app could not be loaded.")));
        return Component.noop;
      }
      const target = { threadId: initial.threadId, itemId: initial.itemId };
      let theme = renderTheme(initial.theme);
      node.style.height = `${MCP_APP_DEFAULT_HEIGHT}px`;

      // The host from client-runtime takes promise callbacks; each runs one ThreadApi effect.
      const run = <A, E extends { readonly _tag: string; readonly message: string }>(
        effect: Effect.Effect<A, E>,
      ) =>
        Effect.runPromiseWith(context)(
          effect.pipe(
            Effect.mapError(
              (error) => new McpAppHostRefusal({ message: ThreadApi.threadApiErrorText(error) }),
            ),
          ),
        );
      // apps/web asks through its in-app confirm dialog: the question is the title, the rest
      // (a tool's arguments) the description, with the default variant.
      const confirm = async (title: string, description?: string) => {
        const approved = await Effect.runPromiseWith(context)(Confirm.ask({ title, description }));
        if (!approved) throw new McpAppHostRefusal({ message: "Declined by the user." });
      };

      const url = yield* api
        .assetUrl({
          _tag: "attachment",
          attachmentId: app.attachmentId,
          fileName: mcpAppFileName(app),
          mimeType: "text/html",
          disposition: "inline",
          renderIntent: "mcp-app",
        })
        .pipe(Effect.option);
      if (url._tag === "None") {
        showUnavailable(node, m(msg("Unable to load the {server} app", { server: app.server })));
        return Component.noop;
      }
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

      const frame = document.createElement("iframe");
      frame.title = `${app.server} app`;
      frame.setAttribute("sandbox", "allow-scripts allow-forms");
      frame.setAttribute("allow", mcpAppAllowAttribute(app.permissions));
      frame.className = "block size-full border-0";
      const src = new URL(url.value, window.location.href);
      src.searchParams.set(MCP_APP_COLOR_SCHEME_PARAM, theme.appearance);

      const hostContext = (): McpAppHostContext => ({
        theme: theme.appearance,
        styles: { variables: mcpAppStyleVariables(theme.variables) },
        displayMode: "inline",
        availableDisplayModes: ["inline"],
        containerDimensions: { width: node.clientWidth, maxHeight: MCP_APP_MAX_HEIGHT },
        platform: "web",
        locale: navigator.language,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        userAgent: "t3-code",
        deviceCapabilities: {
          touch: window.matchMedia("(pointer: coarse)").matches,
          hover: window.matchMedia("(hover: hover)").matches,
        },
        safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
        ...(toolDefinition === undefined ? {} : { toolInfo: { tool: toolDefinition } }),
      });

      const documentLink = attachDocumentLink(
        frame,
        (data) => host.receive(data),
        () =>
          showUnavailable(
            node,
            m(
              msg(
                "The {server} app needs a newer {app} server on this environment. Update the server to use it.",
                {
                  server: app.server,
                  app: "T3 Code",
                },
              ),
            ),
          ),
      );
      const host = makeMcpAppHost({
        app,
        hostVersion: "web-effect",
        post: documentLink.post,
        hostContext,
        callTool: async ({ name, arguments: args }) => {
          const info = await run(api.mcpToolInfo({ ...target, name }));
          if (!info.callable)
            throw new McpAppHostRefusal({ message: "This app cannot call that tool." });
          if (!info.readOnly) {
            await confirm(
              m(
                msg("Allow {server} to run {tool}?", {
                  server: app.server,
                  tool: info.title ?? name,
                }),
              ),
              JSON.stringify(args, null, 2),
            );
          }
          return run(api.mcpCallTool({ ...target, name, arguments: args }));
        },
        readResource: ({ uri }) => run(api.mcpReadResource({ ...target, uri })),
        openLink: async (link) => {
          if (document.activeElement !== frame || !navigator.userActivation?.isActive) {
            throw new McpAppHostRefusal({ message: "Links open only from a click in the app." });
          }
          window.open(link, "_blank", "noopener,noreferrer");
        },
        sendMessage: async () => {
          throw new McpAppHostRefusal({ message: "Messages are not available here." });
        },
        updateModelContext: (update) =>
          run(
            api.mcpUpdateModelContext({
              ...target,
              conversationThreadId: initial.conversationThreadId,
              ...update,
            }),
          ),
        requestDisplayMode: async () => "inline",
        downloadFile: async (files) => {
          await confirm(
            m(
              msg("Save {names} from {server}?", {
                names: files.map((file) => file.name).join(", "),
                server: app.server,
              }),
            ),
          );
          for (const file of files) {
            let bytes: Uint8Array | undefined;
            let mimeType = file.mimeType ?? "application/octet-stream";
            if (file._tag === "embedded") {
              bytes = file.bytes;
            } else {
              const read = await run(api.mcpReadResource({ ...target, uri: file.uri }));
              const content = read.contents[0];
              bytes = mcpResourceBytes(content);
              const declared = (content as { readonly mimeType?: unknown } | undefined)?.mimeType;
              if (typeof declared === "string") mimeType = declared;
            }
            if (bytes === undefined) {
              throw new McpAppHostRefusal({ message: `${file.name} has no contents.` });
            }
            if (bytes.byteLength > MAX_DOWNLOAD_BYTES) {
              throw new McpAppHostRefusal({ message: `${file.name} is too large to save.` });
            }
            saveBlob(new Blob([bytes.slice()], { type: mimeType }), file.name);
          }
        },
        onRequestTeardown: () => {
          void host.teardown();
          showUnavailable(node, m(msg("The {server} app was closed", { server: app.server })));
        },
        onSizeChanged: (size) => {
          if (size.height !== undefined) node.style.height = `${clampMcpAppHeight(size.height)}px`;
        },
      });
      if (stored?.type === "dynamic_tool") {
        host.setToolCall({
          arguments: stored.input,
          result: (stored.output as { readonly result?: McpAppCallToolResult } | undefined)?.result,
        });
      }
      window.addEventListener("message", documentLink.receive);
      frame.src = src.toString();
      node.replaceChildren(frame);
      yield* Stream.runForEach(changes, (next) =>
        Effect.sync(() => {
          theme = renderTheme(next.theme);
          host.updateHostContext();
        }),
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            window.removeEventListener("message", documentLink.receive);
            void host.teardown();
          }),
        ),
      );
      return Component.noop;
    }),
);
