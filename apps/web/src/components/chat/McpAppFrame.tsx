import type { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  makeMcpAppHost,
  McpAppHostRefusal,
  mcpAppStyleVariables,
  mcpResourceBytes,
  type McpAppCallToolResult,
  type McpAppDisplayMode,
  type McpAppHost,
  type McpAppHostContext,
} from "@t3tools/client-runtime/mcp-apps";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { WIDGET_COPY } from "@t3tools/client-runtime/thread-widgets/copy";
import {
  makeWidgetExtensions,
  type WidgetEmit,
  type WidgetHost,
  type WidgetWireEvents,
} from "@t3tools/client-runtime/thread-widgets/features";
import { widgetThreadInfo } from "@t3tools/client-runtime/thread-widgets/pins";
import {
  clampMcpAppHeight,
  MCP_APP_COLOR_SCHEME_PARAM,
  MCP_APP_DEFAULT_HEIGHT,
  MCP_APP_INPUT_MESSAGE,
  MCP_APP_MAX_HEIGHT,
  mcpAppAllowAttribute,
  mcpAppFileName,
  type McpAppReference,
} from "@t3tools/shared/mcpApp";
import { T3_HOST_EVENT, type T3View } from "@t3tools/shared/mcpAppHostApi";
import { parseThreadLinkHref, threadLinkCandidates } from "@t3tools/shared/threadLinks";
import { useNavigate } from "@tanstack/react-router";
import { useMessages, msg, T, useGT, Var } from "gt-react";
import { Minimize2Icon } from "lucide-react";
import { use, useEffect, useRef, useState, type FocusEvent, type ToggleEvent } from "react";
import { flushSync } from "react-dom";

import { useLongLivedAssetUrl } from "~/assets/longLivedAssetUrls";
import { useOpenLink } from "~/browser/useOpenLink";
import { APP_BASE_NAME, APP_VERSION } from "~/branding";
import { isConfirmDialogActive, requestConfirmDialog } from "~/confirmDialog";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { useHtmlRenderTheme } from "~/hooks/useHtmlRenderTheme";
import { useStableCallback } from "~/hooks/useStableCallback";
import { Button } from "~/components/ui/button";
import { isElectron } from "~/env";

import { cn, randomUUID } from "~/lib/utils";
import { isWindowWatched, useOwnerWindow } from "~/lib/ownerWindow";
import { resolveThreadOpenRoute } from "~/lib/sideChatPane";
import { readThreadShell, useQuietThreadShell } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { useTurnItemDetail } from "~/state/queries";
import { mcpAppEnvironment } from "~/state/mcpApps";
import { useAtomCommand } from "~/state/use-atom-command";
import { observeResize } from "~/lib/observeResize";
import { HiddenThreadContext } from "./backgroundThread";
import { attachMcpAppDocumentLink } from "./mcpAppDocumentLink";
import { useNativeTitlebarHeight } from "~/lib/windowControlsOverlay";
import { buildThreadRouteParams } from "~/threadRoutes";

const commandFailure = (result: {
  readonly cause: Parameters<typeof squashAtomCommandFailure>[0]["cause"];
}) => {
  const error = squashAtomCommandFailure(result);
  return new McpAppHostRefusal({
    message:
      error instanceof Error && error.message.trim() !== "" ? error.message : "Request failed.",
  });
};

const fullscreenSupported =
  typeof HTMLElement !== "undefined" && "popover" in HTMLElement.prototype;

const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;
// Exclude activation left by input elsewhere in T3.
const PAGE_ACTIVATION_MS = 5_000;

// Frame input does not bubble here. An app can refocus itself, so focus
// alone cannot exclude activation from input elsewhere in T3.
let lastPageInputAt = Number.NEGATIVE_INFINITY;
const trackedWindows = new WeakSet<Window>();
function trackPageInput(view: Window) {
  if (trackedWindows.has(view)) return;
  trackedWindows.add(view);
  const note = () => {
    lastPageInputAt = performance.now();
  };
  if (view.navigator.userActivation?.isActive) note();
  for (const type of ["pointerdown", "pointerup", "touchend", "keydown"] as const) {
    view.addEventListener(type, note, true);
  }
}
if (typeof window !== "undefined") trackPageInput(window);

function saveBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  // Browsers may start downloading after the click's task; defer revocation.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export function McpAppFrame(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly conversationThreadId: ThreadId;
  /** Null for a widget an agent published: there is no MCP server behind it. */
  readonly itemId: TurnItemId | null;
  readonly revision: string;
  readonly app: McpAppReference;
  readonly onSendMessage: ((text: string) => Promise<void>) | undefined;
  readonly awaitingUser?: boolean;
  readonly onFullscreenChange?: (fullscreen: boolean) => void;
  /** Set for a pinned widget: its page fills the box it is in and can use the header icon. */
  readonly widget?: WidgetHost & { readonly view: T3View };
  /** Escape pressed inside the app, which left it unused. */
  readonly onEscape?: (() => void) | undefined;
  /** A prop, not a call to `widget.pin()`: React Compiler would keep the first call's result. */
  readonly widgetData?: WidgetWireEvents["data"];
}) {
  const m = useMessages();
  const { app } = props;
  const gt = useGT();
  const theme = useHtmlRenderTheme();
  const nativeTitlebarHeight = useNativeTitlebarHeight();
  const frameRef = useRef<HTMLIFrameElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [height, setHeight] = useState(MCP_APP_DEFAULT_HEIGHT);
  const [navigatedAway, setNavigatedAway] = useState(false);
  const [bridgeMissing, setBridgeMissing] = useState(false);
  const [displayMode, setDisplayMode] = useState<McpAppDisplayMode>("inline");
  const [closed, setClosed] = useState(false);
  const [documentId, setDocumentId] = useState(randomUUID);
  // Closing and reopening replaces the box, which re-attaches this.
  const attachBox = (box: HTMLDivElement) => {
    boxRef.current = box;
    setWidth(box.clientWidth);
    const stopResize = observeResize(box, ([entry]) => {
      if (entry) setWidth(Math.round(entry.contentRect.width));
      // Full screen reports the viewport, which can change height alone.
      if (fill || (fullscreenSupported && box.matches(":popover-open"))) {
        hostRef.current?.updateHostContext();
      }
    });
    return () => {
      stopResize();
      boxRef.current = null;
    };
  };

  const resource = {
    _tag: "attachment" as const,
    attachmentId: app.attachmentId,
    fileName: mcpAppFileName(app),
    mimeType: "text/html",
    disposition: "inline" as const,
    renderIntent: "mcp-app" as const,
    mcpAppDocumentId: documentId,
  };
  // The frame keeps its first URL: a re-minted one would reload the app.
  const [appDocument, setAppDocument] = useState<{ src: string; proof: string } | null>(null);
  const asset = useLongLivedAssetUrl(appDocument === null ? props.environmentId : null, resource);
  if (appDocument === null && asset._tag === "Success" && asset.mcpAppDocumentProof !== undefined) {
    // The app paints before `ui/initialize`, so it reads the initial scheme from its URL.
    const url = new URL(asset.url);
    url.searchParams.set(MCP_APP_COLOR_SCHEME_PARAM, theme.appearance);
    setAppDocument({ src: url.toString(), proof: asset.mcpAppDocumentProof });
  }

  const detail = useTurnItemDetail(
    props.itemId === null
      ? null
      : {
          environmentId: props.environmentId,
          threadId: props.threadId,
          itemId: props.itemId,
          revision: props.revision,
        },
  );
  const storedItem = detail.data?.item;
  // Keep tool-call identity stable for the host's delivery effect.
  const toolCall =
    storedItem?.type === "dynamic_tool"
      ? {
          arguments: storedItem.input,
          result: (storedItem.output as { readonly result?: unknown } | undefined)?.result as
            | McpAppCallToolResult
            | undefined,
        }
      : undefined;

  const callTool = useAtomCommand(mcpAppEnvironment.callTool, { reportFailure: false });
  const toolInfo = useAtomCommand(mcpAppEnvironment.toolInfo, { reportFailure: false });
  const toolDefinition = useEnvironmentQuery(
    props.itemId === null
      ? null
      : mcpAppEnvironment.toolInfoQuery({
          environmentId: props.environmentId,
          input: { threadId: props.threadId, itemId: props.itemId, name: app.tool },
        }),
  ).data?.tool;
  const readResource = useAtomCommand(mcpAppEnvironment.readResource, { reportFailure: false });
  const updateModelContext = useAtomCommand(mcpAppEnvironment.updateModelContext, {
    reportFailure: false,
  });

  const threadShell = useQuietThreadShell(
    scopeThreadRef(props.environmentId, props.conversationThreadId),
  );
  const thread = threadShell === null ? null : widgetThreadInfo(threadShell);
  const threadTitle = thread?.title;
  const threadStatus = thread?.status;
  const widgetView = props.widget?.view ?? "chat";
  const fill = props.widget !== undefined;

  const navigate = useNavigate();
  const view = useOwnerWindow();
  const openLink = useOpenLink(scopeThreadRef(props.environmentId, props.conversationThreadId));
  // Settings and Usage cover the thread, its apps included.
  const hiddenThread = use(HiddenThreadContext);
  // Read live values without rebuilding the host and losing the app session.
  const readLive = useStableCallback(() => ({
    hiddenThread,
    navigate,
    fromPopout: view !== window,
    openLink,
    theme,
    width,
    props,
    callTool,
    toolInfo,
    readResource,
    updateModelContext,
    displayMode,
    toolDefinition,
    widgetView,
    thread,
  }));
  const hostRef = useRef<McpAppHost | null>(null);

  const [stepAsideFor, setStepAsideFor] = useState(props.awaitingUser);
  if (stepAsideFor !== props.awaitingUser) {
    setStepAsideFor(props.awaitingUser);
    if (props.awaitingUser === true) setDisplayMode("inline");
  }
  // The box is in the top layer exactly while its full-screen chrome is
  // mounted, so every way out of full screen (including the step-aside above,
  // decided during render) closes the popover and releases the timeline pin.
  const attachFullscreenChrome = (chrome: HTMLDivElement) => {
    const box = chrome.parentElement;
    if (box === null) return;
    if (!box.matches(":popover-open")) box.showPopover();
    readLive().props.onFullscreenChange?.(true);
    return () => {
      if (box.matches(":popover-open")) box.hidePopover();
      readLive().props.onFullscreenChange?.(false);
    };
  };
  // Light dismiss (Escape) closes the popover without React.
  const onBoxToggle = (event: ToggleEvent<HTMLDivElement>) => {
    if (event.newState === "closed") setDisplayMode("inline");
  };
  const onBoxBlur = (event: FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget;
    if (
      displayMode === "fullscreen" &&
      next instanceof Node &&
      !event.currentTarget.contains(next)
    ) {
      setDisplayMode("inline");
    }
  };

  const attachFrame = useStableCallback((frame: HTMLIFrameElement) => {
    if (appDocument === null) return;
    frameRef.current = frame;
    trackPageInput(view);
    const hostContext = (): McpAppHostContext => {
      const current = readLive();
      return {
        theme: current.theme.appearance,
        styles: { variables: mcpAppStyleVariables(current.theme.variables) },
        displayMode: current.displayMode,
        availableDisplayModes: fullscreenSupported ? ["inline", "fullscreen"] : ["inline"],
        containerDimensions:
          current.displayMode === "fullscreen"
            ? {
                width: frameRef.current?.clientWidth || view.innerWidth,
                height: frameRef.current?.clientHeight || view.innerHeight,
              }
            : current.props.widget
              ? { width: current.width, height: boxRef.current?.clientHeight ?? 0 }
              : { width: current.width, maxHeight: MCP_APP_MAX_HEIGHT },
        platform: isElectron ? "desktop" : "web",
        locale: navigator.language,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        userAgent: `t3-code/${APP_VERSION}`,
        deviceCapabilities: {
          touch: view.matchMedia("(pointer: coarse)").matches,
          hover: view.matchMedia("(hover: hover)").matches,
        },
        safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
        ...(current.toolDefinition === undefined
          ? {}
          : { toolInfo: { tool: current.toolDefinition } }),
      };
    };
    const requireOpen = () => {
      if (readLive().widgetView === "hidden") {
        throw new McpAppHostRefusal({ message: m(WIDGET_COPY.closedRefusal) });
      }
    };
    // Return inline so approvals stay visible above the app.
    const ask = async (message: string) => {
      requireOpen();
      flushSync(() => setDisplayMode("inline"));
      const approved = await requestConfirmDialog(message, undefined, view);
      if (approved === undefined) {
        throw new McpAppHostRefusal({ message: "T3 could not ask for approval here." });
      }
      return approved;
    };
    const scope = () => {
      const { environmentId, threadId, itemId } = readLive().props;
      if (itemId === null) {
        throw new McpAppHostRefusal({ message: "This app has no MCP server." });
      }
      return { environmentId, input: { threadId, itemId } };
    };
    const requireCurrentDocument = () => {
      if (hostRef.current !== host) {
        throw new McpAppHostRefusal({ message: "The app document was closed." });
      }
    };
    const clicked = () =>
      view.document.activeElement === frameRef.current &&
      view.navigator.userActivation?.isActive === true;
    const pageInputIsRecent = () => performance.now() - lastPageInputAt < PAGE_ACTIVATION_MS;
    const pointerIsOver = () => frame.matches(":hover");
    let activatedAt = Number.NEGATIVE_INFINITY;
    // A later click or key in T3 is the user moving on.
    const activatedHere = () =>
      activatedAt >= lastPageInputAt && performance.now() - activatedAt < PAGE_ACTIVATION_MS;
    // Other apps report their input too, and one can be gone by the time this app asks.
    let otherAppInputAt = Number.NEGATIVE_INFINITY;
    const onOtherAppInput = (event: MessageEvent) => {
      if (event.data?.t3 === MCP_APP_INPUT_MESSAGE && event.source !== frame.contentWindow) {
        otherAppInputAt = performance.now();
      }
    };
    view.addEventListener("message", onOtherAppInput);
    // Input in another frame activates the page too and is never seen here. A browser that cannot
    // tell which frame it was in counts it as this app's while no other frame is on screen.
    const clickWasInThisApp = () =>
      activatedHere() ||
      (!("userActivation" in MessageEvent.prototype) &&
        !pageInputIsRecent() &&
        performance.now() - otherAppInputAt >= PAGE_ACTIVATION_MS &&
        Array.from(view.document.querySelectorAll("iframe")).every(
          (other) => other === frame || !other.checkVisibility({ visibilityProperty: true }),
        ));
    const sendMessage = async (text: string) => {
      const { onSendMessage: send, widget } = readLive().props;
      if (send === undefined)
        throw new McpAppHostRefusal({ message: "Messages are not available here." });
      if (widget !== undefined) {
        requireOpen();
        if (!clicked()) {
          throw new McpAppHostRefusal({ message: "Messages send only from a click in the app." });
        }
        // The user chose to keep this app, so a click in it is enough.
        if (clickWasInThisApp()) {
          await send(text);
          return;
        }
      }
      const approved = await ask(
        `${m(msg`Send this message from ${{ server: app.server }}?`)}\n${text}`,
      );
      if (approved !== true) throw new McpAppHostRefusal({ message: "Declined by the user." });
      requireCurrentDocument();
      await send(text);
    };
    const emit: WidgetEmit = (name, value) => host.notify(T3_HOST_EVENT, { name, value });
    const documentLink = attachMcpAppDocumentLink(
      frame,
      appDocument.proof,
      (data) => host.receive(data),
      (reason) => {
        hostRef.current = null;
        host.dispose();
        if (reason === "missing") setBridgeMissing(true);
        else setNavigatedAway(true);
        setDisplayMode("inline");
      },
      ({ activated, escape }) => {
        // The browser says so for some seconds after a click, so if T3 got input since, this may
        // still be about the click before it.
        const old =
          activatedAt < lastPageInputAt && performance.now() - activatedAt < PAGE_ACTIVATION_MS;
        if (activated && !old) activatedAt = performance.now();
        if (escape) readLive().props.onEscape?.();
      },
    );
    const host = makeMcpAppHost({
      app,
      hostVersion: APP_VERSION,
      post: documentLink.post,
      hostContext,
      callTool: async ({ name, arguments: args }) => {
        const { environmentId, input } = scope();
        const info = await readLive().toolInfo({ environmentId, input: { ...input, name } });
        requireCurrentDocument();
        if (info._tag !== "Success") throw commandFailure(info);
        if (!info.value.callable)
          throw new McpAppHostRefusal({ message: "This app cannot call that tool." });
        if (!info.value.readOnly) {
          const approved = await ask(
            `${m(msg`Allow ${{ server: app.server }} to run ${{ tool: info.value.title ?? name }}?`)}\n${JSON.stringify(args, null, 2)}`,
          );
          if (approved !== true) throw new McpAppHostRefusal({ message: "Declined by the user." });
        }
        requireCurrentDocument();
        const result = await readLive().callTool({
          environmentId,
          input: { ...input, name, arguments: args },
        });
        if (result._tag !== "Success") throw commandFailure(result);
        return result.value;
      },
      readResource: async ({ uri }) => {
        const { environmentId, input } = scope();
        const result = await readLive().readResource({
          environmentId,
          input: { ...input, uri },
        });
        if (result._tag !== "Success") throw commandFailure(result);
        return result.value;
      },
      openLink: async (url) => {
        if (!clicked()) {
          throw new McpAppHostRefusal({ message: "Links open only from a click in the app." });
        }
        const { environmentId } = readLive().props;
        const link = parseThreadLinkHref(url);
        if (link !== null && (link.environmentId ?? environmentId) === environmentId) {
          const candidates = threadLinkCandidates(link, environmentId);
          const ref = candidates.find((ref) => readThreadShell(ref) !== null) ?? candidates[0]!;
          const { navigate, fromPopout } = readLive();
          void navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(
              resolveThreadOpenRoute(ref, readThreadShell(ref), fromPopout),
            ),
          });
          return;
        }
        await readLive().openLink(url);
      },
      sendMessage,
      extensions: makeWidgetExtensions({
        view: () => readLive().widgetView,
        watched: () => isWindowWatched(view) && !readLive().hiddenThread,
        thread: () => readLive().thread,
        // The pointer tells a click made here right after typing in T3 from one made in T3.
        clicked: () => clicked() && (activatedHere() || pointerIsOver() || !pageInputIsRecent()),
        send: sendMessage,
        confirm: (question) => ask(m(msg`${{ server: app.server }} asks: ${{ question }}`)),
        copy: async (copied) => (await writeTextToClipboard(copied)) !== false,
        newId: randomUUID,
        emit,
        widget: props.widget,
      }),
      updateModelContext: async (context) => {
        requireOpen();
        const { environmentId, input } = scope();
        const result = await readLive().updateModelContext({
          environmentId,
          input: {
            ...input,
            ...context,
            conversationThreadId: readLive().props.conversationThreadId,
          },
        });
        if (result._tag !== "Success") throw commandFailure(result);
      },
      requestDisplayMode: async (mode) => {
        const otherFullscreen = view.document.querySelector("[data-mcp-app-fullscreen]");
        if (
          mode === "fullscreen" &&
          (!fullscreenSupported ||
            !clicked() ||
            pageInputIsRecent() ||
            readLive().props.awaitingUser === true ||
            isConfirmDialogActive(view) ||
            (otherFullscreen !== null && otherFullscreen !== boxRef.current))
        ) {
          return readLive().displayMode;
        }
        setDisplayMode(mode);
        return mode;
      },
      downloadFile: async (files) => {
        const names = files.map((file) => file.name).join(", ");
        const approved = await ask(m(msg`Save ${{ names }} from ${{ server: app.server }}?`));
        if (approved !== true) throw new McpAppHostRefusal({ message: "Declined by the user." });
        for (const file of files) {
          requireCurrentDocument();
          let bytes: Uint8Array | undefined;
          let mimeType = file.mimeType ?? "application/octet-stream";
          if (file._tag === "embedded") {
            bytes = file.bytes;
          } else {
            const { environmentId, input } = scope();
            const read = await readLive().readResource({
              environmentId,
              input: { ...input, uri: file.uri },
            });
            if (read._tag !== "Success") throw commandFailure(read);
            const content = read.value.contents[0];
            bytes = mcpResourceBytes(content);
            const declared = (content as { readonly mimeType?: unknown } | undefined)?.mimeType;
            if (typeof declared === "string") mimeType = declared;
          }
          if (bytes === undefined)
            throw new McpAppHostRefusal({ message: `${file.name} has no contents.` });
          if (bytes.byteLength > MAX_DOWNLOAD_BYTES) {
            throw new McpAppHostRefusal({ message: `${file.name} is too large to save.` });
          }
          requireCurrentDocument();
          saveBlob(new Blob([bytes.slice()], { type: mimeType }), file.name);
        }
      },
      onRequestTeardown: () => {
        if (readLive().displayMode === "fullscreen") {
          setDisplayMode("inline");
          return;
        }
        // A replacement document may have mounted while this one wound down.
        void host.teardown().then(() => {
          if (hostRef.current === host) setClosed(true);
        });
      },
      onSizeChanged: (size) => {
        // Ignore fullscreen height when restoring inline sizing.
        if (readLive().displayMode === "fullscreen") return;
        if (size.height !== undefined) setHeight(clampMcpAppHeight(size.height));
      },
    });
    hostRef.current = host;
    return () => {
      hostRef.current = null;
      frameRef.current = null;
      view.removeEventListener("message", onOtherAppInput);
      void host.teardown();
      host.dispose();
      documentLink.dispose();
    };
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes theme, width, display mode and tool definition to the MCP app host in the iframe
  useEffect(() => {
    hostRef.current?.updateHostContext();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Context changes trigger a resend.
  }, [theme, width, displayMode, toolDefinition]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the app in the iframe where it is now shown
  useEffect(() => {
    hostRef.current?.notify(T3_HOST_EVENT, { name: "view", value: widgetView });
  }, [widgetView]);

  const sharedData = props.widgetData?.data;
  const sharedVersion = props.widgetData?.version;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- gives the app in the iframe what an agent changed
  useEffect(() => {
    if (sharedData === undefined || sharedVersion === undefined) return;
    hostRef.current?.notify(T3_HOST_EVENT, {
      name: "data",
      value: { data: sharedData, version: sharedVersion },
    });
  }, [sharedData, sharedVersion]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the app in the iframe what its thread is doing
  useEffect(() => {
    if (threadTitle === undefined || threadStatus === undefined) return;
    hostRef.current?.notify(T3_HOST_EVENT, {
      name: "thread",
      value: { title: threadTitle, status: threadStatus },
    });
  }, [threadTitle, threadStatus]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sends the current tool call to the MCP app host, again for each new iframe document
  useEffect(() => {
    if (toolCall !== undefined) hostRef.current?.setToolCall(toolCall);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Each new document needs the call.
  }, [toolCall, appDocument]);

  if (closed) {
    return (
      <div className="flex items-center justify-between gap-2 rounded-lg border border-border px-3 py-2 text-muted-foreground text-xs">
        <span>
          <T>
            The <Var>{app.server}</Var> app was closed
          </T>
        </span>
        <Button
          size="xs"
          variant="ghost"
          onClick={() => {
            setAppDocument(null);
            setDocumentId(randomUUID());
            setClosed(false);
          }}
        >
          <T>Show app</T>
        </Button>
      </div>
    );
  }

  // Only a server that binds the app to its document gets a bridge; without one the app cannot run.
  if (
    bridgeMissing ||
    (appDocument === null && asset._tag === "Success" && asset.mcpAppDocumentProof === undefined)
  ) {
    return (
      <p className="rounded-lg border border-border px-3 py-2 text-muted-foreground text-xs">
        <T>
          The <Var>{app.server}</Var> app needs a newer <Var>{APP_BASE_NAME}</Var> server on this
          environment. Update the server to use it.
        </T>
      </p>
    );
  }

  const fullscreen = displayMode === "fullscreen";
  return (
    // Preserve inline row height during fullscreen to prevent timeline jumps.
    <div
      // Content-box keeps the iframe at the height the app reported.
      className={cn(
        app.prefersBorder === true &&
          !fill &&
          "box-content overflow-hidden rounded-lg border border-border",
        fill && "h-full",
      )}
      style={fill ? undefined : { height }}
    >
      <div
        ref={attachBox}
        // Preserve the frame's parent to avoid reloads; the top layer escapes timeline containment.
        {...(fullscreenSupported
          ? { popover: "auto" as const, onToggle: onBoxToggle, onBlur: onBoxBlur }
          : {})}
        data-mcp-app-fullscreen={fullscreen ? "" : undefined}
        className={cn(
          "relative size-full overflow-hidden",
          fullscreen
            ? "fixed inset-0 m-0 flex h-dvh max-h-none w-dvw max-w-none flex-col border-0 bg-background p-0"
            : "block! static! m-0 border-0 bg-transparent p-0 text-inherit",
        )}
        // Keep the header clear of the native window controls.
        style={fullscreen ? { paddingTop: nativeTitlebarHeight } : undefined}
      >
        {fullscreen ? (
          <div
            ref={attachFullscreenChrome}
            className="flex h-10 shrink-0 items-center justify-between border-border border-b px-3 text-sm"
          >
            <span className="truncate">{app.server}</span>
            <Button
              aria-label={gt`Exit full screen`}
              size="icon-sm"
              variant="ghost"
              onClick={() => setDisplayMode("inline")}
            >
              <Minimize2Icon className="size-4" />
            </Button>
          </div>
        ) : null}
        {navigatedAway ? (
          <p className="flex size-full items-center justify-center text-muted-foreground text-xs">
            <T>
              The <Var>{app.server}</Var> app left its page and was stopped
            </T>
          </p>
        ) : appDocument !== null ? (
          <iframe
            ref={attachFrame}
            src={appDocument.src}
            referrerPolicy="no-referrer"
            title={gt`${{ server: app.server }} app`}
            // Omitting allow-same-origin isolates the app from the session.
            sandbox="allow-scripts allow-forms"
            allow={mcpAppAllowAttribute(app.permissions)}
            className={cn("block w-full border-0", fullscreen ? "min-h-0 flex-1" : "h-full")}
            style={{ colorScheme: theme.appearance }}
          />
        ) : asset._tag === "Failure" ? (
          <p className="flex size-full items-center justify-center text-muted-foreground text-xs">
            <T>
              Unable to load the <Var>{app.server}</Var> app
            </T>
          </p>
        ) : null}
      </div>
    </div>
  );
}
