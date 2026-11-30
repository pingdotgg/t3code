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
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { turnItemDetailRevision } from "@t3tools/client-runtime/work-log/item-detail";
import { type EnvironmentId, ThreadId, type TurnItemId } from "@t3tools/contracts";
import {
  clampMcpAppHeight,
  MCP_APP_DOCUMENT_MESSAGE,
  mcpAppAllowAttribute,
  mcpAppFileName,
  mcpAppReferencesEqual,
  type McpAppReference,
} from "@t3tools/shared/mcpApp";
import { mcpAppFromToolItem } from "@t3tools/shared/toolOutput";
import * as Predicate from "effect/Predicate";
import { msg } from "gt-i18n";
import { AsyncResult } from "effect/reactivity";
import { useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "react-nitro-navigation";
import { type EdgeInsets, Text, View } from "react-nitro-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { randomUUID, t3Platform } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { useAssetUrlState } from "../../state/assets.ts";
import { mcpAppEnvironment } from "../../state/mcpApps.ts";
import { orchestrationEnvironment } from "../../state/orchestration.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentThreadShells, sendMessage } from "../../state/threads.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirmAlert, shareFile } from "../../ui/uikit.ts";
import { type PostToPage, WebView } from "../../ui/WebView.tsx";
import { useScreenSize, useTimelineEmbedWidth } from "./embedWidth.ts";
import { useHtmlRenderTheme } from "./htmlRenderTheme.ts";
import { useSafeArea } from "../../ui/safeArea.ts";

const ROW_BOTTOM_MARGIN = 8;
const PRODUCT_NAME = "T3 Code";
const INLINE_MAX_HEIGHT = 420;
const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;

function inlineHeight(height: number | undefined): number | undefined {
  if (height === undefined || !Number.isFinite(height)) return undefined;
  return Math.min(INLINE_MAX_HEIGHT, clampMcpAppHeight(height));
}

/**
 * apps/mobile's mcpAppRelayDocument: the sandboxed app frame talks to the host only through this
 * page, which wraps what it relays with a secret and attests activation. Host messages arrive as
 * `{t3Host}` events the native view posts to this window, which no frame can forge.
 */
function relayDocument(src: string, allow: string, secret: string) {
  const attribute = (value: string) =>
    value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
<style>html,body{margin:0;height:100%;background:transparent}iframe{border:0;display:block;width:100%;height:100%}</style></head>
<body><iframe id="app" sandbox="allow-scripts allow-forms" allow="${attribute(allow)}"></iframe>
<script>(function(){var frame=document.getElementById("app"),secret=${JSON.stringify(secret)},loads=0,live=true;
var send=function(m){var u=navigator.userActivation;window.ReactNativeWebView.postMessage(JSON.stringify({secret:secret,active:!!(u&&u.isActive)&&document.activeElement===frame,message:m}));};
frame.addEventListener("load",function(){loads+=1;if(loads>1&&live){live=false;send({t3:"navigated"});}});
var port=null,unconfirmed=Object.create(null),waiting=0,probe=0;
window.addEventListener("message",function(e){if(e.source===window){if(live&&port&&e.data&&typeof e.data==="object"&&"t3Host" in e.data)port.postMessage({message:e.data.t3Host,origin:location.origin});return;}
if(!live||e.source!==frame.contentWindow)return;
if(!port){if(e.data&&e.data.t3===${JSON.stringify(MCP_APP_DOCUMENT_MESSAGE)}&&e.ports[0]){port=e.ports[0];
port.onmessage=function(r){var k=r.data&&r.data.alive;if(live&&k in unconfirmed){var m=unconfirmed[k];delete unconfirmed[k];waiting-=1;send(m);}};}else{live=false;send({t3:"unlinked"});}return;}
if(waiting<256){unconfirmed[probe]=e.data;waiting+=1;port.postMessage({alive:probe++});}});
frame.src=${JSON.stringify(src).replace(/</g, "\\u003c")};})();</script></body></html>`;
}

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
  const [documentKey, setDocumentKey] = useState(0);
  // The view keeps its first URL: a re-minted one would reload the app.
  const [uri, setUri] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [navigatedAway, setNavigatedAway] = useState(false);
  const [bridgeMissing, setBridgeMissing] = useState(false);
  // Equal app content keeps its reference so the live document keeps its host; a different app
  // needs a new document even when its asset URL is unchanged.
  const [app, setApp] = useState(props.app);
  if (!mcpAppReferencesEqual(app, props.app)) {
    setApp(props.app);
    setHeight(INLINE_MAX_HEIGHT);
    setUri(null);
    setLoaded(false);
    setNavigatedAway(false);
    setBridgeMissing(false);
    setDocumentKey((value) => value + 1);
  }
  const fullscreen = props.displayMode === "fullscreen";
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const insets = useSafeArea("bottom", "left", "right", "top");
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
  };
  const asset = useAssetUrlState(props.environmentId, resource);
  if (uri === null && asset._tag === "Success") setUri(asset.url);
  const [generation, setGeneration] = useState(0);
  const [crashed, setCrashed] = useState(false);
  const restart = () => {
    if (generation > 0) {
      setCrashed(true);
      return;
    }
    setLoaded(false);
    setHeight(INLINE_MAX_HEIGHT);
    // A replacement view uses the asset query's refreshed token.
    if (asset._tag === "Success") setUri(asset.url);
    setGeneration(1);
  };
  const [secret] = useState(randomUUID);
  const reopenDocument = () => {
    setLoaded(false);
    setHeight(INLINE_MAX_HEIGHT);
    setNavigatedAway(false);
    if (asset._tag === "Success") setUri(asset.url);
    setDocumentKey((value) => value + 1);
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
  const live = { awaitingUser, theme: htmlTheme, props, asset, insets, toolDefinition, navigation };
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
      previous.props.displayMode !== live.props.displayMode
    ) {
      host?.updateHostContext();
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
  const currentHost = useRef<McpAppHost | null>(null);

  // Each document gets its own host; per-render values are read through `latest`.
  const attach = (post: PostToPage) => {
    const reloadInline = () => {
      setLoaded(false);
      setHeight(INLINE_MAX_HEIGHT);
      setNavigatedAway(false);
      const current = latest.current.asset;
      if (current._tag === "Success") setUri(current.url);
      setDocumentKey((value) => value + 1);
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
          ? { width: current.props.width, height: current.props.height ?? INLINE_MAX_HEIGHT }
          : { width: current.props.width, maxHeight: INLINE_MAX_HEIGHT },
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
    const documentHost: McpAppHost = makeMcpAppHost({
      app,
      hostVersion: hostVersion(),
      post: (message) => post({ t3Host: message }),
      hostContext,
      callTool: async ({ name, arguments: args }) => {
        const { environmentId, input } = scope();
        const info = await run(mcpAppEnvironment.toolInfo, {
          environmentId,
          input: { ...input, name },
        });
        if (!info.callable) {
          throw new McpAppHostRefusal({ message: "This app cannot call that tool." });
        }
        if (
          !info.readOnly &&
          !(await confirm(
            mNow(
              msg("Allow {server} to run {tool}?", {
                server: app.server,
                tool: info.title ?? name,
              }),
            ),
            JSON.stringify(args, null, 2),
            mNow(msg("Allow", { $context: "verb, confirm button" })),
          ))
        ) {
          throw declined();
        }
        return run(mcpAppEnvironment.callTool, {
          environmentId,
          input: { ...input, name, arguments: args },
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
            mNow(msg("Open a link from {server}?", { server: app.server })),
            url,
            mNow(msg("Open", { $context: "verb, opens a link" })),
          ))
        ) {
          throw declined();
        }
        if (!(await t3Platform().openURL(url))) {
          throw new McpAppHostRefusal({ message: "The link could not be opened." });
        }
      },
      sendMessage: async (text) => {
        if (
          !(await confirm(
            mNow(msg("Send this message from {server}?", { server: app.server })),
            text,
            mNow(msg("Send", { $context: "verb, sends the message" })),
          ))
        ) {
          throw declined();
        }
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
          if (currentHost.current !== documentHost) return "inline";
          const navigation = latest.current.navigation;
          if (latest.current.awaitingUser || !navigation.isFocused()) {
            reloadInline();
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
          if (currentHost.current === documentHost) current.onExitFullscreen?.();
          return "inline";
        }
        return current.displayMode ?? "inline";
      },
      downloadFile: async (files) => {
        const names = files.map((file) => file.name).join(", ");
        if (
          !(await confirm(
            mNow(msg("Save a file from {server}?", { server: app.server })),
            names,
            mNow(msg("Save", { $context: "verb, confirm button" })),
          ))
        ) {
          throw declined();
        }
        for (const file of files) {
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
          if (!(await shareFile(bytes, file.name))) {
            throw new McpAppHostRefusal({ message: "The file was not saved." });
          }
        }
      },
      onRequestTeardown: () => {
        const current = latest.current.props;
        void documentHost.teardown().then(() => {
          if (currentHost.current !== documentHost) return;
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
    currentHost.current = documentHost;
    return () => {
      if (currentHost.current === documentHost) currentHost.current = null;
      // An unmount cannot wait: the request goes out before the view does.
      void documentHost.teardown();
      setHost((current) => (current === documentHost ? null : current));
    };
  };

  const frame = fullscreen
    ? { flex: 1 }
    : { height, marginBottom: ROW_BOTTOM_MARGIN, marginLeft: 16, marginRight: 16 };

  if (presentedFullscreen) {
    return (
      <View layout={frame}>
        <CenteredNote
          bordered
          text={m(msg("The {server} app is open full screen", { server: app.server }))}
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
          {m(msg("The {server} app was closed", { server: app.server }))}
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

  return (
    <View layout={frame}>
      {bridgeMissing ? (
        // Only a server that binds the app to its document gives it a bridge.
        <CenteredNote
          bordered
          text={m(
            msg(
              "The {server} app needs a newer {product} server on this environment. Update the server to use it.",
              { server: app.server, product: PRODUCT_NAME },
            ),
          )}
        />
      ) : navigatedAway ? (
        <CenteredNote
          text={m(msg("The {server} app left its page and was stopped", { server: app.server }))}
        />
      ) : uri !== null && !crashed ? (
        <WebView
          key={`${documentKey}:${generation}:${uri}`}
          source={{ html: relayDocument(uri, mcpAppAllowAttribute(app.permissions), secret) }}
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
            if (!Predicate.isObject(envelope) || envelope.secret !== secret) return;
            const message = envelope.message;
            if (Predicate.isObject(message) && message.t3 === "navigated") {
              host?.dispose();
              setNavigatedAway(true);
              return;
            }
            if (Predicate.isObject(message) && message.t3 === "unlinked") {
              host?.dispose();
              setBridgeMissing(true);
              return;
            }
            userActive.current = envelope.active === true;
            host?.receive(message);
            userActive.current = false;
          }}
        />
      ) : asset._tag === "Failure" || crashed ? (
        <CenteredNote text={m(msg("Unable to load the {server} app", { server: app.server }))} />
      ) : null}
      {uri !== null && !loaded && !crashed && !navigatedAway && !bridgeMissing ? (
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
  const insets = useSafeArea("bottom", "left", "right", "top");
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
  const height = Math.max(0, screen.height - insets.top - insets.bottom);
  return (
    <View
      layout={{ flex: 1, paddingTop: insets.top, paddingBottom: insets.bottom }}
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
