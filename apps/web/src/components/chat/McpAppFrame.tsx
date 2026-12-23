import type { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts";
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
import {
  createMcpAppToolReviews,
  mcpAppToolApprovals,
  type McpAppToolReview,
} from "@t3tools/client-runtime/mcp-apps/approvals";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  clampMcpAppHeight,
  MCP_APP_COLOR_SCHEME_PARAM,
  MCP_APP_DEFAULT_HEIGHT,
  MCP_APP_MAX_HEIGHT,
  mcpAppAllowAttribute,
  mcpAppFileName,
  type McpAppReference,
} from "@t3tools/shared/mcpApp";
import { parseThreadLinkHref, threadLinkCandidates } from "@t3tools/shared/threadLinks";
import { useNavigate } from "@tanstack/react-router";
import { useMessages, msg, T, useGT, Var } from "gt-react";
import { Minimize2Icon } from "lucide-react";
import { useEffect, useRef, useState, type FocusEvent, type ToggleEvent } from "react";
import { flushSync } from "react-dom";

import { useLongLivedAssetUrl } from "~/assets/longLivedAssetUrls";
import { useOpenLink } from "~/browser/useOpenLink";
import { APP_BASE_NAME, APP_VERSION } from "~/branding";
import { isConfirmDialogActive, requestConfirmDialog } from "~/confirmDialog";
import { useHtmlRenderTheme } from "~/hooks/useHtmlRenderTheme";
import { useStableCallback } from "~/hooks/useStableCallback";
import { Button } from "~/components/ui/button";
import { isElectron } from "~/env";

import { cn, randomUUID } from "~/lib/utils";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { resolveThreadOpenRoute } from "~/lib/sideChatPane";
import { readThreadShell } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { useTurnItemDetail } from "~/state/queries";
import { mcpAppEnvironment } from "~/state/mcpApps";
import { useAtomCommand } from "~/state/use-atom-command";
import { observeResize } from "~/lib/observeResize";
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

// Room to read a question's arguments on a card shorter than this.
const REVIEW_MIN_HEIGHT = 240;
const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;
// Exclude activation left by input elsewhere in T3.
const PAGE_ACTIVATION_MS = 5_000;

// Frame input does not bubble here. An app can refocus itself, so focus
// alone cannot exclude activation from input elsewhere in T3.
let lastPageInputAt = Number.NEGATIVE_INFINITY;
if (typeof window !== "undefined") {
  const note = () => {
    lastPageInputAt = performance.now();
  };
  if (navigator.userActivation?.isActive) note();
  for (const type of ["pointerdown", "pointerup", "touchend", "keydown"] as const) {
    window.addEventListener(type, note, true);
  }
}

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
  readonly itemId: TurnItemId;
  readonly revision: string;
  readonly app: McpAppReference;
  readonly onSendMessage: ((text: string) => Promise<void>) | undefined;
  readonly awaitingUser?: boolean;
  readonly onFullscreenChange?: (fullscreen: boolean) => void;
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
  const [review, setReview] = useState<McpAppToolReview | null>(null);
  const [documentId, setDocumentId] = useState(randomUUID);
  // Closing and reopening replaces the box, which re-attaches this.
  const attachBox = (box: HTMLDivElement) => {
    boxRef.current = box;
    setWidth(box.clientWidth);
    const stopResize = observeResize(box, ([entry]) => {
      if (entry) setWidth(Math.round(entry.contentRect.width));
      // Full screen reports the viewport, which can change height alone.
      if (fullscreenSupported && box.matches(":popover-open")) {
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

  const detail = useTurnItemDetail({
    environmentId: props.environmentId,
    threadId: props.threadId,
    itemId: props.itemId,
    revision: props.revision,
  });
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
    mcpAppEnvironment.toolInfoQuery({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, itemId: props.itemId, name: app.tool },
    }),
  ).data?.tool;
  const readResource = useAtomCommand(mcpAppEnvironment.readResource, { reportFailure: false });
  const updateModelContext = useAtomCommand(mcpAppEnvironment.updateModelContext, {
    reportFailure: false,
  });

  const navigate = useNavigate();
  const view = useOwnerWindow();
  const openLink = useOpenLink(scopeThreadRef(props.environmentId, props.conversationThreadId));
  // Read live values without rebuilding the host and losing the app session.
  const readLive = useStableCallback(() => ({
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
  }));
  const hostRef = useRef<McpAppHost | null>(null);
  // Keys must not reach an app hidden behind a question: the iframe is inert meanwhile and the
  // question takes the focus, which goes back to the app once it is answered.
  const attachReview = useStableCallback((question: HTMLDivElement) => {
    const frame = frameRef.current;
    const restoreFocus = frame !== null && document.activeElement === frame;
    question.focus();
    return () => {
      if (restoreFocus && frameRef.current === frame) frame.focus();
    };
  });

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
                width: frameRef.current?.clientWidth || window.innerWidth,
                height: frameRef.current?.clientHeight || window.innerHeight,
              }
            : { width: current.width, maxHeight: MCP_APP_MAX_HEIGHT },
        platform: isElectron ? "desktop" : "web",
        locale: navigator.language,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        userAgent: `t3-code/${APP_VERSION}`,
        deviceCapabilities: {
          touch: window.matchMedia("(pointer: coarse)").matches,
          hover: window.matchMedia("(hover: hover)").matches,
        },
        safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
        ...(current.toolDefinition === undefined
          ? {}
          : { toolInfo: { tool: current.toolDefinition } }),
      };
    };
    // Return inline so approvals stay visible above the app.
    const ask = async (message: string) => {
      flushSync(() => setDisplayMode("inline"));
      const approved = await requestConfirmDialog(message);
      if (approved === undefined) {
        throw new McpAppHostRefusal({ message: "T3 could not ask for approval here." });
      }
      return approved;
    };
    // Asked on the card itself, so the app stays full screen and the chat stays usable.
    const reviews = createMcpAppToolReviews(setReview);
    const scope = () => {
      const { environmentId, threadId, itemId } = readLive().props;
      return { environmentId, input: { threadId, itemId } };
    };
    const requireCurrentDocument = () => {
      if (hostRef.current !== host) {
        throw new McpAppHostRefusal({ message: "The app document was closed." });
      }
    };
    const documentLink = attachMcpAppDocumentLink(
      frame,
      appDocument.proof,
      (data) => host.receive(data),
      (reason) => {
        hostRef.current = null;
        reviews.close();
        host.dispose();
        if (reason === "missing") setBridgeMissing(true);
        else setNavigatedAway(true);
        setDisplayMode("inline");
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
        const question = m(
          msg`Allow ${{ server: app.server }} to run ${{ tool: info.value.title ?? name }}?`,
        );
        // Only formatted when the user is asked: read-only and remembered calls skip it.
        const detail = () => JSON.stringify(args, null, 2);
        const approval = await mcpAppToolApprovals.approve({
          card: {
            environmentId,
            conversationThreadId: readLive().props.conversationThreadId,
            itemId: input.itemId,
          },
          name,
          info: info.value,
          ask: async (canRemember) =>
            canRemember
              ? reviews.ask(question, detail())
              : (await ask(`${question}\n${detail()}`))
                ? "once"
                : "deny",
        });
        if (approval === "denied") {
          throw new McpAppHostRefusal({ message: "Declined by the user." });
        }
        requireCurrentDocument();
        const result = await readLive().callTool({
          environmentId,
          input: {
            ...input,
            name,
            arguments: args,
            ...(approval === "reused" ? { repeatApprovalTitle: info.value.title ?? name } : {}),
          },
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
        if (document.activeElement !== frameRef.current || !navigator.userActivation?.isActive) {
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
      sendMessage: async (text) => {
        const send = readLive().props.onSendMessage;
        if (send === undefined)
          throw new McpAppHostRefusal({ message: "Messages are not available here." });
        const approved = await ask(
          `${m(msg`Send this message from ${{ server: app.server }}?`)}\n${text}`,
        );
        if (approved !== true) throw new McpAppHostRefusal({ message: "Declined by the user." });
        requireCurrentDocument();
        await send(text);
      },
      updateModelContext: async (context) => {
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
        const otherFullscreen = document.querySelector("[data-mcp-app-fullscreen]");
        if (
          mode === "fullscreen" &&
          (!fullscreenSupported ||
            document.activeElement !== frameRef.current ||
            !navigator.userActivation?.isActive ||
            performance.now() - lastPageInputAt < PAGE_ACTIVATION_MS ||
            readLive().props.awaitingUser === true ||
            isConfirmDialogActive() ||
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
      reviews.close();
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
      // Positioned so an inline question covers exactly the card.
      className={cn(
        "relative",
        app.prefersBorder === true && "box-content overflow-hidden rounded-lg border border-border",
      )}
      style={{
        height: review === null || fullscreen ? height : Math.max(height, REVIEW_MIN_HEIGHT),
      }}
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
            inert={review !== null}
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
        {review === null ? null : (
          <div
            ref={attachReview}
            tabIndex={-1}
            role="group"
            aria-label={review.title}
            className="absolute inset-x-0 bottom-0 z-10 flex scrollbar-gutter-both flex-col overflow-auto bg-background p-3 text-sm outline-none"
            // Full screen keeps its header, with the way out, above the question.
            style={{ top: fullscreen ? nativeTitlebarHeight + 40 : 0 }}
          >
            {/* The arguments scroll by themselves until they are 4rem short; then the question scrolls. */}
            <div className="mx-auto my-auto flex max-h-full w-full max-w-2xl shrink-0 flex-col gap-2">
              <p className="shrink-0 font-medium">{review.title}</p>
              <pre className="min-h-16 overflow-auto rounded-md border border-border p-2 text-muted-foreground text-xs">
                {review.detail}
              </pre>
              <div className="flex shrink-0 flex-wrap justify-end gap-2">
                <Button size="sm" variant="outline" onClick={() => review.answer("deny")}>
                  <T>Cancel</T>
                </Button>
                <Button size="sm" variant="outline" onClick={() => review.answer("always")}>
                  {m(msg("Allow on this card"))}
                </Button>
                <Button size="sm" onClick={() => review.answer("once")}>
                  {m(msg({ context: "verb, confirm button" })`Allow`)}
                </Button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
