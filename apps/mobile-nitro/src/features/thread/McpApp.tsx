import { useAtomValue } from "@effect/atom-react";
import {
  makeMcpAppHost,
  McpAppHostRefusal,
  mcpAppStyleVariables,
  mcpResourceBytes,
  type McpAppCallToolResult,
  type McpAppHost,
  type McpAppHostContext,
} from "@t3tools/client-runtime/mcp-apps";
import type { McpAppToolReview } from "@t3tools/client-runtime/state/mcp-apps";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { turnItemDetailRevision } from "@t3tools/client-runtime/work-log/item-detail";
import { type EnvironmentId, type TurnItemId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  clampMcpAppHeight,
  mcpAppAllowAttribute,
  mcpAppFileName,
  mcpAppReferencesEqual,
  type McpAppReference,
} from "@t3tools/shared/mcpApp";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import { mcpAppFromToolItem } from "@t3tools/shared/toolOutput";
import * as Predicate from "effect/Predicate";
import { msg } from "gt-i18n";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { type EdgeInsets, Text, View, type ViewRef } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { randomUUID, t3Platform } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { useAssetUrlState } from "../../state/assets.ts";
import { mcpAppEnvironment } from "../../state/mcpApps.ts";
import { orchestrationEnvironment } from "../../state/orchestration.ts";
import { readEnvironmentPreviewTunnelOff } from "../../state/preview.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentThreadShells, sendMessage } from "../../state/threads.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirmAlert, shareFile, showAlert } from "../../ui/uikit.ts";
import { type PostToPage, type RunScript, WebView } from "../../ui/WebView.tsx";
import { loopbackUrlForDevice } from "../browser/browserTabs.ts";
import { openLocalPreview } from "../browser/openLocalPreview.ts";
import { TIMELINE_GUTTER, useScreenSize, useTimelineEmbedWidth } from "./embedWidth.ts";
import { useHtmlRenderTheme } from "./htmlRenderTheme.ts";
import { mcpAppRelayDocument } from "./mcpAppRelayDocument.ts";
import { openThreadLink } from "./MessageMarkdown.tsx";
import { useThreadInspectorPreviewOpener } from "./threadInspectorContext.ts";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";

const ROW_BOTTOM_MARGIN = 8;
const PRODUCT_NAME = "T3 Code";
const INLINE_MAX_HEIGHT = 420;
const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;

function inlineHeight(height: number | undefined): number | undefined {
  if (height === undefined || !Number.isFinite(height)) return undefined;
  return Math.min(INLINE_MAX_HEIGHT, clampMcpAppHeight(height));
}

const newDocumentIdentity = () => ({ id: randomUUID(), relaySecret: randomUUID() });

const commandFailure = (result: {
  readonly cause: Parameters<typeof squashAtomCommandFailure>[0]["cause"];
}) => {
  const error = squashAtomCommandFailure(result);
  return new McpAppHostRefusal({
    message:
      error instanceof Error && error.message.trim() !== "" ? error.message : "Request failed.",
  });
};

const confirm = (title: string, message: string, confirmTitle: string) =>
  confirmAlert({ title, message, confirmTitle });

const declined = () => new McpAppHostRefusal({ message: "Declined by the user." });

// The feed omits tool input and output; the app needs both.
function storedToolCall(
  item: { readonly type: string; readonly input?: unknown; readonly output?: unknown } | null,
) {
  if (item?.type !== "dynamic_tool") return undefined;
  const output = item.output as { readonly result?: unknown } | undefined;
  return {
    arguments: item.input,
    result: output?.result as McpAppCallToolResult | undefined,
  };
}

function hostVersion(): string {
  return t3Platform().getAppBuild().version || "0.0.0";
}

function CenteredNote(props: { readonly text: string; readonly bordered?: boolean }) {
  const theme = useTheme();
  return (
    <View
      layout={{
        flex: 1,
        alignItems: "center",
        justifyContent: "center",
        paddingLeft: 16,
        paddingRight: 16,
        ...(props.bordered === true ? { borderWidth: 1 } : {}),
      }}
      style={props.bordered === true ? { borderColor: theme.border, cornerRadius: 8 } : undefined}
    >
      <Text fontSize={14} color={theme.muted} textAlign="center">
        {props.text}
      </Text>
    </View>
  );
}

/**
 * apps/mobile's ThreadMcpApp. A WebView reloads when moved, so the inline app is torn down
 * before it opens full screen and recreated on return.
 */
export function McpAppFrame(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly conversationThreadId: ThreadId;
  readonly itemId: TurnItemId;
  readonly revision: string;
  readonly app: McpAppReference;
  readonly width: number;
  readonly displayMode?: "inline" | "fullscreen";
  readonly onExitFullscreen?: () => void;
  readonly height?: number;
}) {
  const theme = useTheme();
  const m = useMessages();
  const [height, setHeight] = useState(INLINE_MAX_HEIGHT);
  const frameView = useRef<ViewRef | null>(null);
  const [review, setReview] = useState<McpAppToolReview | null>(null);
  const reviewing = useRef(false);
  const [documentIdentity, setDocumentIdentity] = useState(newDocumentIdentity);
  // The view keeps its first relay page: a re-minted URL would reload the app.
  const [source, setSource] = useState<{ readonly html: string } | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [navigatedAway, setNavigatedAway] = useState(false);
  const [bridgeMissing, setBridgeMissing] = useState(false);
  // Equal app content keeps its reference so the live document keeps its host; a different app
  // needs a new document even when its asset URL is unchanged.
  const [app, setApp] = useState(props.app);
  if (!mcpAppReferencesEqual(app, props.app)) {
    setApp(props.app);
    setHeight(INLINE_MAX_HEIGHT);
    setSource(null);
    setLoaded(false);
    setNavigatedAway(false);
    setBridgeMissing(false);
    setDocumentIdentity(newDocumentIdentity());
  }
  const fullscreen = props.displayMode === "fullscreen";
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const openInspectorPreview = useThreadInspectorPreviewOpener();
  const insets = useSafeArea("left", "right", "top");
  const [closed, setClosed] = useState(false);
  const [presentedFullscreen, setPresentedFullscreen] = useState(false);
  const htmlTheme = useHtmlRenderTheme();

  const resource = {
    _tag: "attachment" as const,
    attachmentId: app.attachmentId,
    fileName: mcpAppFileName(app),
    mimeType: "text/html",
    disposition: "inline" as const,
    renderIntent: "mcp-app" as const,
    mcpAppDocumentId: documentIdentity.id,
  };
  const asset = useAssetUrlState(props.environmentId, resource);
  if (source === null && asset._tag === "Success" && asset.mcpAppDocumentProof !== undefined) {
    setSource({
      html: mcpAppRelayDocument(
        asset.url,
        mcpAppAllowAttribute(app.permissions),
        documentIdentity.relaySecret,
        asset.mcpAppDocumentProof,
      ),
    });
  }
  // Only a server that binds the app to its document gives it a bridge.
  const unsupported =
    bridgeMissing ||
    (source === null && asset._tag === "Success" && asset.mcpAppDocumentProof === undefined);
  const [generation, setGeneration] = useState(0);
  const [crashed, setCrashed] = useState(false);
  // Every document gets a new identity, so its proof and secret never outlive it.
  const reopenDocument = () => {
    setLoaded(false);
    setHeight(INLINE_MAX_HEIGHT);
    setNavigatedAway(false);
    setSource(null);
    setBridgeMissing(false);
    setDocumentIdentity(newDocumentIdentity());
  };
  const restart = () => {
    if (generation > 0) {
      setCrashed(true);
      return;
    }
    reopenDocument();
    setGeneration(1);
  };
  const returnedFromFullscreen = useEffectEvent(() => {
    reopenDocument();
    setPresentedFullscreen(false);
  });
  useEffect(() => {
    if (!presentedFullscreen) return;
    return navigation.addListener("focus", () => returnedFromFullscreen());
  }, [navigation, presentedFullscreen]);

  const detailAtom = orchestrationEnvironment.turnItem({
    environmentId: props.environmentId,
    input: { threadId: props.threadId, itemId: props.itemId, revision: props.revision },
  });
  const toolInfo = useAtomValue(
    mcpAppEnvironment.toolInfoQuery({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, itemId: props.itemId, name: app.tool },
    }),
  );
  const toolDefinition = AsyncResult.isSuccess(toolInfo) ? toolInfo.value.tool : undefined;
  // Read per message, so the host and its session are not rebuilt.
  const conversation = useAtomValue(
    environmentThreadShells.threadShellAtom({
      environmentId: props.environmentId,
      threadId: props.conversationThreadId,
    }),
  );
  const awaitingUser =
    conversation?.hasPendingApprovals === true || conversation?.hasPendingUserInput === true;
  const live = {
    awaitingUser,
    theme: htmlTheme,
    props,
    insets,
    toolDefinition,
    navigation,
    openInspectorPreview,
    review,
  };
  const latest = useRef(live);
  const [host, setHost] = useState<McpAppHost | null>(null);
  useEffect(() => {
    const previous = latest.current;
    latest.current = live;
    if (
      previous.theme !== live.theme ||
      previous.insets !== live.insets ||
      previous.toolDefinition !== live.toolDefinition ||
      previous.props.width !== live.props.width ||
      previous.props.height !== live.props.height ||
      previous.props.displayMode !== live.props.displayMode ||
      (fullscreen && previous.review !== live.review)
    ) {
      // Wait for Nitro to lay out the space below the full-screen controls.
      if (fullscreen && host !== null) requestAnimationFrame(host.updateHostContext);
      else host?.updateHostContext();
    }
  });
  // The host sends the stored call once the app initializes, so one that lands late still
  // reaches it; a completed call can arrive under a new revision, a new atom.
  useEffect(() => {
    if (host === null) return;
    return appAtomRegistry.subscribe(
      detailAtom,
      (result) => {
        const call = AsyncResult.isSuccess(result) ? storedToolCall(result.value.item) : undefined;
        if (call !== undefined) host.setToolCall(call);
      },
      { immediate: true },
    );
  }, [host, detailAtom]);
  const userActive = useRef(false);
  // Teardown completions check this so a replaced document's late callback is ignored.
  const currentHost = useRef<{ readonly id: string; readonly host: McpAppHost } | null>(null);
  const currentReviews = useRef<ReturnType<typeof mcpAppEnvironment.attachToolReviews> | null>(
    null,
  );
  // The card stays mounted between a thread and its fork, whose approvals are separate.
  useEffect(() => {
    currentReviews.current?.syncCard();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- The card reads the conversation itself.
  }, [props.conversationThreadId]);

  // Each keyed WebView owns its document host; per-render values are read through `latest`.
  const attach = (_post: PostToPage, runScript: RunScript) => {
    const requireCurrentDocument = () => {
      if (currentHost.current?.host !== documentHost) {
        throw new McpAppHostRefusal({ message: "The app document was closed." });
      }
    };
    const scope = () => {
      const { environmentId, threadId, itemId } = latest.current.props;
      return { environmentId, input: { threadId, itemId } };
    };
    const run = <W, A, E>(
      command: Parameters<typeof runAtomCommand<W, A, E>>[1],
      input: W,
    ): Promise<A> =>
      runAtomCommand(appAtomRegistry, command, input, { reportFailure: false }).then((result) => {
        if (result._tag !== "Success") throw commandFailure(result);
        return result.value;
      });
    const hostContext = (): McpAppHostContext => {
      const current = latest.current;
      const isFullscreen = current.props.displayMode === "fullscreen";
      const insets: EdgeInsets = current.insets;
      return {
        theme: current.theme.appearance,
        styles: { variables: mcpAppStyleVariables(current.theme.variables) },
        displayMode: isFullscreen ? "fullscreen" : "inline",
        availableDisplayModes: ["inline", "fullscreen"],
        containerDimensions: isFullscreen
          ? {
              width: current.props.width,
              height:
                frameView.current?.getFrame().height || current.props.height || INLINE_MAX_HEIGHT,
            }
          : {
              // A framed row's border sits inside its width.
              width: Math.max(0, current.props.width - (app.prefersBorder === true ? 2 : 0)),
              maxHeight: INLINE_MAX_HEIGHT,
            },
        platform: "mobile",
        locale: Intl.DateTimeFormat().resolvedOptions().locale,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        userAgent: `t3-code/${hostVersion()}`,
        deviceCapabilities: { touch: true, hover: false },
        safeAreaInsets: isFullscreen
          ? { top: 0, right: insets.right, bottom: 0, left: insets.left }
          : { top: 0, right: 0, bottom: 0, left: 0 },
        ...(current.toolDefinition === undefined
          ? {}
          : { toolInfo: { tool: current.toolDefinition } }),
      };
    };
    const reviews = mcpAppEnvironment.attachToolReviews(() => latest.current.props, setReview);
    currentReviews.current = reviews;
    const documentHost: McpAppHost = makeMcpAppHost({
      app,
      hostVersion: hostVersion(),
      // Android's postToPage event has no source; the relay only trusts its own window.
      post: (message) =>
        runScript(
          `window.postMessage(JSON.parse(${JSON.stringify(JSON.stringify({ t3Host: message }))}),"*");`,
        ),
      hostContext,
      callTool: async ({ name, arguments: args }) => {
        const { environmentId, input } = scope();
        const lookup = async () => {
          const info = await run(mcpAppEnvironment.toolInfo, {
            environmentId,
            input: { ...input, name },
          });
          requireCurrentDocument();
          return info;
        };
        const call = await reviews.authorize(name, args, lookup, (info) =>
          confirm(
            mNow(msg`Allow ${{ server: app.server }} to run ${{ tool: info.title ?? name }}?`),
            JSON.stringify(args, null, 2),
            mNow(msg({ context: "verb, confirm button" })`Allow`),
          ),
        );
        requireCurrentDocument();
        return run(mcpAppEnvironment.callTool, {
          environmentId,
          input: { ...input, ...call },
        });
      },
      readResource: ({ uri: resourceUri }) => {
        const { environmentId, input } = scope();
        return run(mcpAppEnvironment.readResource, {
          environmentId,
          input: { ...input, uri: resourceUri },
        });
      },
      openLink: async (url) => {
        // WebViews cannot prove user activation; confirm links so a timer cannot leave T3.
        if (
          !(await confirm(
            mNow(msg`Open a link from ${{ server: app.server }}?`),
            url,
            mNow(msg({ context: "verb, opens a link" })`Open`),
          ))
        ) {
          throw declined();
        }
        requireCurrentDocument();
        const { environmentId, conversationThreadId } = latest.current.props;
        const link = parseThreadLinkHref(url);
        if (link !== null && (link.environmentId ?? environmentId) === environmentId) {
          openThreadLink(
            latest.current.navigation,
            { environmentId, threadId: conversationThreadId },
            link,
          );
          return;
        }
        const loopback = readEnvironmentPreviewTunnelOff(environmentId)
          ? null
          : loopbackUrlForDevice(url);
        if (loopback !== null) {
          if (latest.current.openInspectorPreview !== null) {
            latest.current.openInspectorPreview({
              type: "localPreview",
              environmentId,
              url: loopback,
            });
          } else {
            openLocalPreview(
              latest.current.navigation,
              { environmentId, threadId: conversationThreadId },
              loopback,
            );
          }
          return;
        }
        if (!(await t3Platform().openURL(url))) {
          throw new McpAppHostRefusal({ message: "The link could not be opened." });
        }
      },
      sendMessage: async (text) => {
        if (
          !(await confirm(
            mNow(msg`Send this message from ${{ server: app.server }}?`),
            text,
            mNow(msg({ context: "verb, sends the message" })`Send`),
          ))
        ) {
          throw declined();
        }
        requireCurrentDocument();
        const result = await sendMessage({
          environmentId: latest.current.props.environmentId,
          threadId: latest.current.props.conversationThreadId,
          text,
          followUp: "queue",
        });
        if (result === null) throw new McpAppHostRefusal({ message: "Request failed." });
        if (result._tag !== "Success") throw commandFailure(result);
      },
      updateModelContext: async (context) => {
        const { environmentId, input } = scope();
        await run(mcpAppEnvironment.updateModelContext, {
          environmentId,
          input: {
            ...input,
            ...context,
            conversationThreadId: latest.current.props.conversationThreadId,
          },
        });
      },
      requestDisplayMode: async (mode) => {
        const current = latest.current.props;
        // receive dispatches synchronously; read activation before awaiting teardown.
        if (
          mode === "fullscreen" &&
          (!userActive.current ||
            latest.current.awaitingUser ||
            !latest.current.navigation.isFocused())
        ) {
          return current.displayMode ?? "inline";
        }
        if (mode === "fullscreen" && current.displayMode !== "fullscreen") {
          await documentHost.teardown();
          // A crash restart or reload during the wait already replaced this document.
          if (currentHost.current?.host !== documentHost) return "inline";
          const navigation = latest.current.navigation;
          if (latest.current.awaitingUser || !navigation.isFocused()) {
            reopenDocument();
            return "inline";
          }
          setPresentedFullscreen(true);
          navigation.navigate("McpApp", {
            environmentId: current.environmentId,
            threadId: current.threadId,
            conversationThreadId: current.conversationThreadId,
            itemId: current.itemId,
            revision: current.revision,
            title: app.server,
          });
          return "fullscreen";
        }
        if (mode === "inline" && current.displayMode === "fullscreen") {
          await documentHost.teardown();
          if (currentHost.current?.host === documentHost) current.onExitFullscreen?.();
          return "inline";
        }
        return current.displayMode ?? "inline";
      },
      downloadFile: async (files) => {
        const names = files.map((file) => file.name).join(", ");
        if (
          !(await confirm(
            mNow(msg`Save a file from ${{ server: app.server }}?`),
            names,
            mNow(msg({ context: "verb, confirm button" })`Save`),
          ))
        ) {
          throw declined();
        }
        for (const file of files) {
          requireCurrentDocument();
          let bytes: Uint8Array | undefined;
          if (file._tag === "embedded") {
            bytes = file.bytes;
          } else {
            const { environmentId, input } = scope();
            const read = await run(mcpAppEnvironment.readResource, {
              environmentId,
              input: { ...input, uri: file.uri },
            });
            bytes = mcpResourceBytes(read.contents[0]);
          }
          if (bytes === undefined) {
            throw new McpAppHostRefusal({ message: `${file.name} has no contents.` });
          }
          if (bytes.byteLength > MAX_DOWNLOAD_BYTES) {
            throw new McpAppHostRefusal({ message: `${file.name} is too large to save.` });
          }
          requireCurrentDocument();
          if (!(await shareFile(bytes, file.name))) {
            throw new McpAppHostRefusal({ message: "The file was not saved." });
          }
        }
      },
      onRequestTeardown: () => {
        const current = latest.current.props;
        void documentHost.teardown().then(() => {
          if (currentHost.current?.host !== documentHost) return;
          if (current.displayMode === "fullscreen") current.onExitFullscreen?.();
          else setClosed(true);
        });
      },
      onSizeChanged: (size) => {
        if (latest.current.props.displayMode === "fullscreen") return;
        const next = inlineHeight(size.height);
        if (next !== undefined) setHeight(next);
      },
    });
    setHost(documentHost);
    currentHost.current = { id: documentIdentity.id, host: documentHost };
    return () => {
      if (currentHost.current?.host === documentHost) currentHost.current = null;
      if (currentReviews.current === reviews) currentReviews.current = null;
      reviews.dispose();
      // An unmount cannot wait: the request goes out before the view does.
      void documentHost.teardown();
      documentHost.dispose();
      setHost((current) => (current === documentHost ? null : current));
    };
  };

  // Layout borders sit inside a view's height, as in React Native, so a framed row adds it back.
  const framed = app.prefersBorder === true && !fullscreen && !unsupported;
  const margins = fullscreen
    ? undefined
    : { marginLeft: TIMELINE_GUTTER, marginRight: TIMELINE_GUTTER };
  const frame = fullscreen
    ? { flex: 1 }
    : {
        height: app.prefersBorder === true ? height + 2 : height,
        marginBottom: ROW_BOTTOM_MARGIN,
        ...margins,
      };

  if (presentedFullscreen) {
    return (
      <View layout={frame}>
        <CenteredNote
          bordered
          text={m(msg`The ${{ server: app.server }} app is open full screen`)}
        />
      </View>
    );
  }

  if (closed) {
    return (
      <View
        layout={{
          ...frame,
          alignItems: "center",
          justifyContent: "center",
          gap: 8,
          borderWidth: 1,
        }}
        style={{ borderColor: theme.border, cornerRadius: 8 }}
      >
        <Text fontSize={14} color={theme.muted}>
          {m(msg`The ${{ server: app.server }} app was closed`)}
        </Text>
        <Button
          label={m(msg("Show app"))}
          onPress={() => {
            reopenDocument();
            setClosed(false);
          }}
        />
      </View>
    );
  }

  const content = (
    <View
      ref={frameView}
      layout={framed ? { ...frame, overflow: "hidden", borderWidth: 1 } : frame}
      style={framed ? { borderColor: theme.border, cornerRadius: 8 } : undefined}
    >
      {unsupported ? (
        <CenteredNote
          bordered
          text={m(
            msg`The ${{ server: app.server }} app needs a newer ${{ product: PRODUCT_NAME }} server on this environment. Update the server to use it.`,
          )}
        />
      ) : navigatedAway ? (
        <CenteredNote
          text={m(msg`The ${{ server: app.server }} app left its page and was stopped`)}
        />
      ) : source !== null && !crashed ? (
        <WebView
          key={documentIdentity.id}
          source={source}
          allowedURLs={["about:blank"]}
          layout={{ flex: 1 }}
          nested={!fullscreen}
          onAttach={attach}
          onTerminate={restart}
          onLoadEnd={() => setLoaded(true)}
          onLoadError={() => setCrashed(true)}
          onMessage={(data) => {
            let envelope: unknown;
            try {
              envelope = JSON.parse(data);
            } catch {
              return;
            }
            if (!Predicate.isObject(envelope) || envelope.secret !== documentIdentity.relaySecret) {
              return;
            }
            const current = currentHost.current;
            if (current?.id !== documentIdentity.id) return;
            const documentHost = current.host;
            const message = envelope.message;
            if (
              Predicate.isObject(message) &&
              (message.t3 === "navigated" || message.t3 === "unlinked")
            ) {
              currentHost.current = null;
              documentHost.dispose();
              if (message.t3 === "navigated") setNavigatedAway(true);
              else setBridgeMissing(true);
              return;
            }
            userActive.current = envelope.active === true;
            documentHost.receive(message);
            userActive.current = false;
          }}
        />
      ) : asset._tag === "Failure" || crashed ? (
        <CenteredNote text={m(msg`Unable to load the ${{ server: app.server }} app`)} />
      ) : null}
      {source !== null && !loaded && !crashed && !navigatedAway && !unsupported ? (
        <View
          layout={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <ActivityIndicator />
        </View>
      ) : null}
    </View>
  );
  const { request, allowed } = review ?? {};
  return (
    <>
      {review ? (
        <View layout={margins}>
          {request ? (
            <Button
              label={m(msg`Review ${{ tool: request.title }}`)}
              onPress={async () => {
                if (reviewing.current) return;
                reviewing.current = true;
                const choice = await showAlert(
                  m(msg`Allow ${{ server: app.server }} to run ${{ tool: request.name }}?`),
                  `${m(msg("If you allow repeats, this card can run this tool again with any arguments until you reload."))}\n\n${JSON.stringify(request.args, null, 2)}`,
                  [
                    { title: m(msg("Cancel")), style: "cancel" },
                    { title: m(msg("Allow repeats")) },
                    { title: m(msg("Allow once")) },
                  ],
                ).catch(() => -1);
                reviewing.current = false;
                request.respond(choice === 2 ? "once" : choice === 1 ? "repeat" : "deny");
              }}
            />
          ) : null}
          {allowed ? (
            <Button
              label={m(msg`Revoke approval for ${{ tool: allowed.title }}`)}
              tone="text"
              onPress={allowed.revoke}
            />
          ) : null}
        </View>
      ) : null}
      {content}
    </>
  );
}

/** An MCP app timeline row, at the timeline's embed width. */
export function TimelineMcpApp(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly conversationThreadId: ThreadId;
  readonly itemId: TurnItemId;
  readonly revision: string;
  readonly app: McpAppReference;
}) {
  const width = useTimelineEmbedWidth();
  return <McpAppFrame {...props} width={width} />;
}

function useIsFocused(): boolean {
  const navigation = useNavigation();
  return useSyncExternalStore(
    (onChange) => {
      const offFocus = navigation.addListener("focus", onChange);
      const offBlur = navigation.addListener("blur", onChange);
      return () => {
        offFocus();
        offBlur();
      };
    },
    () => navigation.isFocused(),
  );
}

function descendsFrom(
  environmentId: EnvironmentId,
  threadId: string,
  ancestorId: ThreadId,
): boolean {
  let current: string | null = threadId;
  for (let depth = 0; depth < 64 && current !== null; depth += 1) {
    if (current === ancestorId) return true;
    const shell: EnvironmentThreadShell | null = appAtomRegistry.get(
      environmentThreadShells.threadShellAtom({ environmentId, threadId: ThreadId.make(current) }),
    );
    if (shell?.lineage.relationshipToParent !== "fork") return false;
    current = shell.lineage.parentThreadId;
  }
  return false;
}

/**
 * apps/mobile's McpAppFullscreenScreen. The app comes from the stored tool call, so a link cannot
 * supply one the call never produced; the conversation must be the thread or a fork of it.
 */
export function McpAppScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["McpApp"];
  const insets = useSafeArea("left", "right", "top");
  const bottomInset = useBottomInset();
  const screen = useScreenSize();
  const focused = useIsFocused();
  const conversationThreadId =
    params.conversationThreadId !== undefined &&
    descendsFrom(params.environmentId, params.conversationThreadId, params.threadId)
      ? params.conversationThreadId
      : params.threadId;
  const detail = useAtomValue(
    orchestrationEnvironment.turnItem({
      environmentId: params.environmentId,
      input: {
        threadId: params.threadId,
        itemId: params.itemId,
        ...(params.revision === undefined ? {} : { revision: params.revision }),
      },
    }),
  );
  const item = AsyncResult.isSuccess(detail) ? detail.value.item : undefined;
  // One reference per app; refetches must not rebuild the host.
  const derived = item?.type === "dynamic_tool" ? mcpAppFromToolItem(item) : undefined;
  const [app, setApp] = useState(derived);
  if (derived?.attachmentId !== app?.attachmentId) setApp(derived);
  const conversation = useAtomValue(
    environmentThreadShells.threadShellAtom({
      environmentId: params.environmentId,
      threadId: conversationThreadId,
    }),
  );
  const awaitingUser =
    conversation?.hasPendingApprovals === true || conversation?.hasPendingUserInput === true;
  const exitPending = useRef(false);
  const onClose = () => {
    if (navigation.isFocused()) {
      navigation.goBack();
      return;
    }
    // Wait for focus; an exit under another screen must not pop that screen.
    if (exitPending.current) return;
    exitPending.current = true;
    const unsubscribe = navigation.addListener("focus", () => {
      unsubscribe();
      navigation.goBack();
    });
  };
  // A request for the user is server state with no local handler to react in.
  useEffect(() => {
    if (awaitingUser && focused && !exitPending.current) navigation.goBack();
  }, [awaitingUser, focused, navigation]);

  const width = Math.max(0, screen.width);
  const height = Math.max(0, screen.height - insets.top - bottomInset);
  return (
    <View
      layout={{ flex: 1, paddingTop: insets.top, paddingBottom: bottomInset }}
      style={{ background: theme.screen }}
    >
      {app === undefined ? (
        AsyncResult.isInitial(detail) ? null : (
          <CenteredNote text={m(msg("This app cannot be shown."))} />
        )
      ) : width > 0 ? (
        <McpAppFrame
          environmentId={params.environmentId}
          threadId={params.threadId}
          conversationThreadId={conversationThreadId}
          itemId={params.itemId}
          revision={params.revision ?? (item == null ? "" : turnItemDetailRevision(item))}
          app={app}
          width={width}
          height={height}
          displayMode="fullscreen"
          onExitFullscreen={onClose}
        />
      ) : null}
    </View>
  );
}
