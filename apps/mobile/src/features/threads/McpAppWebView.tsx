import { Button } from "../../components/ui/Button";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import * as Dialog from "../../components/ui/Dialog";
import {
  type EnvironmentId,
  type ThreadId,
  type TurnItemId,
  CommandId,
  MessageId,
} from "@t3tools/contracts/baseSchemas";
import {
  makeMcpAppHost,
  McpAppHostRefusal,
  mcpAppStyleVariables,
  mcpResourceBytes,
  type McpAppCallToolResult,
  type McpAppHost,
  type McpAppHostContext,
} from "@t3tools/client-runtime/mcp-apps";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { WIDGET_COPY } from "@t3tools/client-runtime/thread-widgets/copy";
import {
  makeWidgetExtensions,
  type WidgetHost,
  type WidgetWireEvents,
} from "@t3tools/client-runtime/thread-widgets/features";
import { widgetThreadInfo } from "@t3tools/client-runtime/thread-widgets/pins";
import {
  mcpAppAllowAttribute,
  mcpAppFileName,
  mcpAppReferencesEqual,
  type McpAppReference,
} from "@t3tools/shared/mcpApp";
import { T3_HOST_EVENT, type T3View } from "@t3tools/shared/mcpAppHostApi";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import * as Predicate from "effect/Predicate";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import Constants from "expo-constants";
import { type M, msg, T, useGT, Var, useMessages } from "gt-react-native";
import { useNavigation } from "@react-navigation/native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { type GestureResponderEvent, Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView, type WebViewMessageEvent } from "react-native-webview";

import { AppText as Text } from "../../components/ui/AppText";
import { isAppActive } from "../../lib/appState";
import { shareGeneratedAttachment } from "../../lib/attachmentDownload";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { mobileHtmlRenderTheme } from "../../lib/htmlRenderTheme";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useStableCallback } from "../../lib/useStableCallback";
import { uuidv4 } from "../../lib/uuid";
import { webViewDecelerationRate } from "../../lib/webViewDecelerationRate";
import { useAssetUrlState } from "../../state/assets";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  resolveThreadLink,
  useEnvironmentPreviewTunnelOff,
  useThreadShell,
} from "../../state/entities";
import { mcpAppEnvironment } from "../../state/mcpApps";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { enqueueThreadOutboxMessage } from "../../state/thread-outbox";
import { useAtomCommand } from "../../state/use-atom-command";
import { loopbackUrlForDevice } from "../browser/browserTabs";
import { useOpenLocalPreview } from "../browser/useOpenLocalPreview";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { mcpAppRelayDocument } from "./mcpAppRelayDocument";
import { useOpenLinkedThread } from "./useOpenLinkedThread";
import { MCP_APP_INLINE_MAX_HEIGHT, mcpAppInlineHeight } from "./mcpAppSizing";

const ROW_BOTTOM_MARGIN = 8;
const PRODUCT_NAME = "T3 Code";

const commandFailure = (result: {
  readonly cause: Parameters<typeof squashAtomCommandFailure>[0]["cause"];
}) => {
  const error = squashAtomCommandFailure(result);
  return new McpAppHostRefusal({
    message:
      error instanceof Error && error.message.trim() !== "" ? error.message : "Request failed.",
  });
};

const confirm = (title: string, message: string, action: string, m: M) =>
  new Promise<boolean>((resolve) => {
    Dialog.alert(
      title,
      message,
      [
        { text: m(msg("Cancel")), style: "cancel", onPress: () => resolve(false) },
        { text: action, onPress: () => resolve(true) },
      ],
      // Android dismisses earlier alerts when showing another; decline dismissed requests to release their slots.
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });

// How long a tap in the app stands behind what the app then asks for, and how far a finger may
// slide before it is a scroll instead.
const TAP_MS = 5_000;
const TAP_SLOP = 10;

let inputBesideAppsAt = Number.NEGATIVE_INFINITY;
/** The user moved on to T3's own controls, so an earlier tap in an app no longer counts. */
export const noteInputBesideApps = () => {
  inputBesideAppsAt = Date.now();
};

const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;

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

/** WebViews reload when moved; tear down inline before opening fullscreen and recreate it on return. */
export function ThreadMcpApp(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly conversationThreadId: ThreadId;
  /** Null for a widget an agent published: there is no MCP server behind it. */
  readonly itemId: TurnItemId | null;
  readonly revision: string;
  readonly app: McpAppReference;
  readonly width: number;
  readonly displayMode?: "inline" | "fullscreen";
  readonly onExitFullscreen?: () => void;
  readonly height?: number;
  /** Set for a pinned widget: its page fills the box it is in and can use its icon. */
  readonly widget?: WidgetHost & {
    readonly view: T3View;
    readonly data: WidgetWireEvents["data"];
    readonly send: (text: string) => Promise<void>;
  };
}) {
  const m = useMessages();
  const gt = useGT();
  const [height, setHeight] = useState(MCP_APP_INLINE_MAX_HEIGHT);
  const [documentIdentity, setDocumentIdentity] = useState(() => ({
    id: uuidv4(),
    relaySecret: uuidv4(),
  }));
  // The view keeps its first URL: a re-minted one would reload the app.
  const [appDocument, setAppDocument] = useState<{ uri: string; proof: string } | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [navigatedAway, setNavigatedAway] = useState(false);
  const [bridgeMissing, setBridgeMissing] = useState(false);
  // Equal app content must retain its reference to preserve the live document host.
  // A different app needs a new document even when its asset URL is unchanged,
  // so the WebView key moves on with the document key, not only the URL.
  const [app, setApp] = useState(props.app);
  if (!mcpAppReferencesEqual(app, props.app)) {
    setApp(props.app);
    setHeight(MCP_APP_INLINE_MAX_HEIGHT);
    setAppDocument(null);
    setLoaded(false);
    setNavigatedAway(false);
    setBridgeMissing(false);
    setDocumentIdentity({ id: uuidv4(), relaySecret: uuidv4() });
  }
  const fullscreen = props.displayMode === "fullscreen";
  const fills = fullscreen || props.widget !== undefined;
  const navigation = useNavigation();
  const openThread = useOpenLinkedThread();
  const openLocalPreview = useOpenLocalPreview();
  const previewTunnelOff = useEnvironmentPreviewTunnelOff(props.environmentId);
  const insets = useSafeAreaInsets();
  const [closed, setClosed] = useState(false);
  const [presentedFullscreen, setPresentedFullscreen] = useState(false);

  const { themeId, customThemes, themeAppearance, themeVariables, systemColorsActive } =
    useAppearancePreferences();
  const theme = mobileHtmlRenderTheme({
    themeId,
    customThemes,
    appearance: themeAppearance,
    variables: themeVariables,
    systemColors: systemColorsActive,
    platform: Platform.OS,
  });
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
  if (appDocument === null && asset._tag === "Success" && asset.mcpAppDocumentProof !== undefined) {
    setAppDocument({ uri: asset.url, proof: asset.mcpAppDocumentProof });
  }
  const unsupported =
    bridgeMissing ||
    (appDocument === null && asset._tag === "Success" && asset.mcpAppDocumentProof === undefined);
  const [generation, setGeneration] = useState(0);
  const [crashed, setCrashed] = useState(false);
  const reopenDocument = () => {
    setLoaded(false);
    setHeight(MCP_APP_INLINE_MAX_HEIGHT);
    setNavigatedAway(false);
    setAppDocument(null);
    setBridgeMissing(false);
    setDocumentIdentity({ id: uuidv4(), relaySecret: uuidv4() });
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Navigation focus is outside React; listen only while the app is presented full screen, and stop on unmount.
  useEffect(() => {
    if (!presentedFullscreen) return;
    return navigation.addListener("focus", () => returnedFromFullscreen());
  }, [navigation, presentedFullscreen]);

  const detailAtom =
    props.itemId === null
      ? null
      : orchestrationEnvironment.turnItem({
          environmentId: props.environmentId,
          input: { threadId: props.threadId, itemId: props.itemId, revision: props.revision },
        });
  const toolInfo = useEnvironmentQuery(
    props.itemId === null
      ? null
      : mcpAppEnvironment.toolInfoQuery({
          environmentId: props.environmentId,
          input: { threadId: props.threadId, itemId: props.itemId, name: app.tool },
        }),
  );
  const toolDefinition = toolInfo.data?.tool;

  const callTool = useAtomCommand(mcpAppEnvironment.callTool, { reportFailure: false });
  const toolInfoCommand = useAtomCommand(mcpAppEnvironment.toolInfo, { reportFailure: false });
  const readResource = useAtomCommand(mcpAppEnvironment.readResource, { reportFailure: false });
  const updateModelContext = useAtomCommand(mcpAppEnvironment.updateModelContext, {
    reportFailure: false,
  });
  // Read current context per message without rebuilding the host and losing its session.
  const conversation = useThreadShell(
    scopeThreadRef(props.environmentId, props.conversationThreadId),
  );
  const awaitingUser =
    conversation?.hasPendingApprovals === true || conversation?.hasPendingUserInput === true;
  const thread = conversation === null ? null : widgetThreadInfo(conversation);
  const live = {
    awaitingUser,
    thread,
    theme,
    props,
    callTool,
    toolInfo: toolInfoCommand,
    readResource,
    updateModelContext,
    insets,
    toolDefinition,
    navigation,
    openThread,
    openLocalPreview,
    previewTunnelOff,
  };
  const latest = useRef(live);
  // The attached WebView owns its host; state lets the tool-call effect pair
  // a host only with an atom from a render after that host existed.
  const [host, setHost] = useState<McpAppHost | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resends host context to the MCP app host after commits that change theme, insets, tool or size
  useEffect(() => {
    const previous = latest.current;
    latest.current = live;
    // Building the context is not free, so resend only when one of its inputs changed.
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
  // The host sends the call once the app initializes, so a stored item that
  // lands late still reaches it. A completed call can arrive under a new
  // revision, which is a new atom, so the host follows the current one.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes the MCP host to the current tool call
  useEffect(() => {
    if (host === null || detailAtom === null) return;
    return appAtomRegistry.subscribe(
      detailAtom,
      (result) => {
        const call = AsyncResult.isSuccess(result) ? storedToolCall(result.value.item) : undefined;
        if (call !== undefined) host.setToolCall(call);
      },
      { immediate: true },
    );
  }, [host, detailAtom]);
  const { widget } = props;
  const widgetView = widget?.view;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the app in the WebView where it is now shown
  useEffect(() => {
    if (widgetView !== undefined) host?.notify(T3_HOST_EVENT, { name: "view", value: widgetView });
  }, [host, widgetView]);
  const sharedData = widget?.data.data;
  const sharedVersion = widget?.data.version;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- gives the app in the WebView what an agent changed
  useEffect(() => {
    if (sharedData === undefined || sharedVersion === undefined) return;
    host?.notify(T3_HOST_EVENT, {
      name: "data",
      value: { data: sharedData, version: sharedVersion },
    });
  }, [host, sharedData, sharedVersion]);
  const threadTitle = thread?.title;
  const threadStatus = thread?.status;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the app in the WebView what its thread is doing
  useEffect(() => {
    if (threadTitle === undefined || threadStatus === undefined) return;
    host?.notify(T3_HOST_EVENT, {
      name: "thread",
      value: { title: threadTitle, status: threadStatus },
    });
  }, [host, threadTitle, threadStatus]);
  // The page's own activation proves nothing: on iOS every message T3 injects counts as one. A
  // finger T3 saw on the WebView does.
  const touch = useRef({ at: Number.NEGATIVE_INFINITY, x: 0, y: 0 });
  const onTouchStart = ({ nativeEvent: { pageX, pageY } }: GestureResponderEvent) => {
    touch.current = { at: Date.now(), x: pageX, y: pageY };
  };
  const onTouchMove = ({ nativeEvent: { pageX, pageY } }: GestureResponderEvent) => {
    const { x, y } = touch.current;
    if (Math.hypot(pageX - x, pageY - y) > TAP_SLOP) touch.current.at = Number.NEGATIVE_INFINITY;
  };
  const userActive = useRef(false);
  // Teardown completions check this so a replaced document's late callback is ignored.
  const currentHost = useRef<{ id: string; host: McpAppHost } | null>(null);

  // Each keyed WebView owns its document host and reads changing context through `latest`.
  const attachWebView = useStableCallback((view: WebView<object> | null) => {
    if (view === null) return;
    const pinned = latest.current.props.widget;
    const requireCurrentDocument = () => {
      if (currentHost.current?.host !== documentHost) {
        throw new McpAppHostRefusal({ message: "The app document was closed." });
      }
    };
    const scope = () => {
      const { environmentId, threadId, itemId } = latest.current.props;
      if (itemId === null) {
        throw new McpAppHostRefusal({ message: "This app has no MCP server." });
      }
      return { environmentId, input: { threadId, itemId } };
    };
    const tapped = () =>
      touch.current.at > inputBesideAppsAt && Date.now() - touch.current.at < TAP_MS;
    const requireOpen = () => {
      if (latest.current.props.widget?.view === "hidden") {
        throw new McpAppHostRefusal({ message: m(WIDGET_COPY.closedRefusal) });
      }
    };
    const ask = async (title: string, message: string, action: string) => {
      requireOpen();
      return confirm(title, message, action, m);
    };
    const requireApproval = async (title: string, message: string, action: string) => {
      if (!(await ask(title, message, action))) {
        throw new McpAppHostRefusal({ message: "Declined by the user." });
      }
      requireCurrentDocument();
    };
    const sendMessage = async (text: string) => {
      const { widget } = latest.current.props;
      // The user chose to keep this app, so a tap in it is enough.
      if (widget === undefined || widget.view === "hidden" || !tapped()) {
        await requireApproval(
          m(msg`Send this message from ${{ server: app.server }}?`),
          text,
          m(msg({ context: "verb, sends the message" })`Send`),
        );
      }
      if (widget !== undefined) {
        await widget.send(text);
        return;
      }
      await enqueueThreadOutboxMessage({
        environmentId: latest.current.props.environmentId,
        threadId: latest.current.props.conversationThreadId,
        messageId: MessageId.make(uuidv4()),
        commandId: CommandId.make(uuidv4()),
        text,
        attachments: [],
        dispatchMode: "queue",
        createdAt: new Date().toISOString(),
      });
    };
    const hostContext = (): McpAppHostContext => {
      const current = latest.current;
      const isFullscreen = current.props.displayMode === "fullscreen";
      return {
        theme: current.theme.appearance,
        styles: { variables: mcpAppStyleVariables(current.theme.variables) },
        displayMode: isFullscreen ? "fullscreen" : "inline",
        availableDisplayModes: current.props.widget ? ["inline"] : ["inline", "fullscreen"],
        containerDimensions:
          isFullscreen || current.props.widget
            ? {
                width: current.props.width,
                height: current.props.height ?? MCP_APP_INLINE_MAX_HEIGHT,
              }
            : {
                // A framed row's border sits inside its width.
                width: Math.max(
                  0,
                  current.props.width - (current.props.app.prefersBorder === true ? 2 : 0),
                ),
                maxHeight: MCP_APP_INLINE_MAX_HEIGHT,
              },
        platform: "mobile",
        locale: Intl.DateTimeFormat().resolvedOptions().locale,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        userAgent: `t3-code/${Constants.expoConfig?.version ?? "0.0.0"}`,
        deviceCapabilities: { touch: true, hover: false },
        safeAreaInsets: isFullscreen
          ? { top: 0, right: current.insets.right, bottom: 0, left: current.insets.left }
          : { top: 0, right: 0, bottom: 0, left: 0 },
        ...(current.toolDefinition === undefined
          ? {}
          : { toolInfo: { tool: current.toolDefinition } }),
      };
    };
    const documentHost: McpAppHost = makeMcpAppHost({
      app,
      hostVersion: Constants.expoConfig?.version ?? "0.0.0",
      post: (message) =>
        view.injectJavaScript(
          `window.__t3McpAppReceive&&window.__t3McpAppReceive(${JSON.stringify(message)});true;`,
        ),
      hostContext,
      callTool: async ({ name, arguments: args }) => {
        const { environmentId, input } = scope();
        const info = await latest.current.toolInfo({ environmentId, input: { ...input, name } });
        requireCurrentDocument();
        if (info._tag !== "Success") throw commandFailure(info);
        if (!info.value.callable)
          throw new McpAppHostRefusal({ message: "This app cannot call that tool." });
        if (!info.value.readOnly) {
          await requireApproval(
            m(msg`Allow ${{ server: app.server }} to run ${{ tool: info.value.title ?? name }}?`),
            JSON.stringify(args, null, 2),
            m(msg({ context: "verb, confirm button" })`Allow`),
          );
        }
        const result = await latest.current.callTool({
          environmentId,
          input: { ...input, name, arguments: args },
        });
        if (result._tag !== "Success") throw commandFailure(result);
        return result.value;
      },
      readResource: async ({ uri: resourceUri }) => {
        const { environmentId, input } = scope();
        const result = await latest.current.readResource({
          environmentId,
          input: { ...input, uri: resourceUri },
        });
        if (result._tag !== "Success") throw commandFailure(result);
        return result.value;
      },
      openLink: async (url) => {
        // WebViews cannot prove user activation; confirm links to prevent timer-driven navigation out of T3.
        await requireApproval(
          m(msg`Open a link from ${{ server: app.server }}?`),
          url,
          m(msg({ context: "verb, opens a link" })`Open`),
        );
        const { environmentId, conversationThreadId } = latest.current.props;
        const link = parseThreadLinkHref(url);
        if (link !== null && (link.environmentId ?? environmentId) === environmentId) {
          const ref =
            resolveThreadLink((atom) => appAtomRegistry.get(atom), link, environmentId) ??
            scopeThreadRef(environmentId, link.threadId);
          latest.current.openThread({
            environmentId: String(ref.environmentId),
            threadId: String(ref.threadId),
          });
          return;
        }
        const loopback = latest.current.previewTunnelOff ? null : loopbackUrlForDevice(url);
        if (loopback !== null) {
          latest.current.openLocalPreview(
            { environmentId: String(environmentId), threadId: String(conversationThreadId) },
            loopback,
          );
          return;
        }
        if (!(await tryOpenExternalUrl(url, "mcp-app"))) {
          throw new McpAppHostRefusal({ message: "The link could not be opened." });
        }
      },
      sendMessage,
      extensions: makeWidgetExtensions({
        view: () => latest.current.props.widget?.view ?? "chat",
        watched: () => isAppActive() && latest.current.navigation.isFocused(),
        thread: () => latest.current.thread,
        clicked: tapped,
        send: sendMessage,
        confirm: (question) =>
          ask(m(msg`${{ server: app.server }} asks`), question, m(msg("Confirm"))),
        copy: tryCopyTextWithHaptic,
        newId: uuidv4,
        emit: (name, value) => documentHost.notify(T3_HOST_EVENT, { name, value }),
        running: () => currentHost.current?.host === documentHost,
        widget: pinned,
      }),
      updateModelContext: async (context) => {
        requireOpen();
        const { environmentId, input } = scope();
        const result = await latest.current.updateModelContext({
          environmentId,
          input: {
            ...input,
            ...context,
            conversationThreadId: latest.current.props.conversationThreadId,
          },
        });
        if (result._tag !== "Success") throw commandFailure(result);
      },
      requestDisplayMode: async (mode) => {
        const current = latest.current.props;
        // receive dispatches synchronously; read activation before awaiting teardown.
        if (
          mode === "fullscreen" &&
          (current.widget !== undefined ||
            !userActive.current ||
            latest.current.awaitingUser ||
            !latest.current.navigation.isFocused())
        ) {
          return current.displayMode ?? "inline";
        }
        if (mode === "fullscreen" && current.displayMode !== "fullscreen") {
          await documentHost.teardown();
          // A crash restart or reload during the wait already replaced this document.
          if (currentHost.current?.host !== documentHost) return "inline";
          // Approval arrival or navigation during the wait requires reloading inline.
          const navigation = latest.current.navigation;
          if (latest.current.awaitingUser || !navigation.isFocused()) {
            reopenDocument();
            return "inline";
          }
          setPresentedFullscreen(true);
          navigation.navigate("ThreadMcpApp", {
            environmentId: String(current.environmentId),
            threadId: String(current.threadId),
            conversationThreadId: String(current.conversationThreadId),
            itemId: String(current.itemId),
            revision: current.revision,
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
        await requireApproval(
          m(msg`Save a file from ${{ server: app.server }}?`),
          names,
          m(msg({ context: "verb, confirm button" })`Save`),
        );
        for (const file of files) {
          requireCurrentDocument();
          let bytes: Uint8Array | undefined;
          let mimeType = file.mimeType ?? "application/octet-stream";
          if (file._tag === "embedded") {
            bytes = file.bytes;
          } else {
            const { environmentId, input } = scope();
            const read = await latest.current.readResource({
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
          const shared = await shareGeneratedAttachment({
            bytes,
            attachment: { name: file.name, mimeType },
            signal: new AbortController().signal,
          });
          if (!shared)
            throw new McpAppHostRefusal({ message: "Sharing is not available on this device." });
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
        const { displayMode, widget } = latest.current.props;
        if (displayMode === "fullscreen" || widget !== undefined) return;
        const nextHeight = mcpAppInlineHeight(size.height);
        if (nextHeight !== undefined) setHeight(nextHeight);
      },
    });
    setHost(documentHost);
    currentHost.current = { id: documentIdentity.id, host: documentHost };
    return () => {
      if (currentHost.current?.host === documentHost) currentHost.current = null;
      // An unmount cannot wait: the request goes out before the view does.
      void documentHost.teardown();
      documentHost.dispose();
      setHost((current) => (current === documentHost ? null : current));
      pinned?.onStop();
    };
  });

  const source =
    appDocument === null
      ? null
      : {
          html: mcpAppRelayDocument(
            appDocument.uri,
            mcpAppAllowAttribute(app.permissions),
            documentIdentity.relaySecret,
            appDocument.proof,
          ),
        };

  // React Native draws the border inside the height, so a framed row adds it back.
  const framedHeight = app.prefersBorder === true ? height + 2 : height;

  if (presentedFullscreen) {
    return (
      <View
        style={{ height: framedHeight, marginBottom: ROW_BOTTOM_MARGIN }}
        className="items-center justify-center rounded-lg border border-border"
      >
        <Text className="text-sm text-foreground-muted">
          <T>
            The <Var>{app.server}</Var> app is open full screen
          </T>
        </Text>
      </View>
    );
  }

  if (closed) {
    return (
      <View
        style={{ height: framedHeight, marginBottom: ROW_BOTTOM_MARGIN }}
        className="items-center justify-center gap-2 rounded-lg border border-border"
      >
        <Text className="text-sm text-foreground-muted">
          <T>
            The <Var>{app.server}</Var> app was closed
          </T>
        </Text>
        <View className="items-center">
          <Button
            label={gt`Show app`}
            tone="secondary"
            onPress={() => {
              reopenDocument();
              setClosed(false);
            }}
          />
        </View>
      </View>
    );
  }

  const framed = app.prefersBorder === true && !fills && !unsupported;
  return (
    <View
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
      style={fills ? { flex: 1 } : { height: framedHeight, marginBottom: ROW_BOTTOM_MARGIN }}
      className={framed ? "overflow-hidden rounded-lg border border-border" : undefined}
    >
      {unsupported ? (
        // Only a server that binds the app to its document gets a bridge; without one the app cannot run.
        <View className="flex-1 items-center justify-center rounded-lg border border-border px-4">
          <Text className="text-center text-sm text-foreground-muted">
            <T>
              The <Var>{app.server}</Var> app needs a newer <Var>{PRODUCT_NAME}</Var> server on this
              environment. Update the server to use it.
            </T>
          </Text>
        </View>
      ) : navigatedAway ? (
        <View className="flex-1 items-center justify-center">
          <Text className="text-sm text-foreground-muted">
            <T>
              The <Var>{app.server}</Var> app left its page and was stopped
            </T>
          </Text>
        </View>
      ) : source !== null && !crashed ? (
        <WebView<object>
          key={documentIdentity.id}
          ref={attachWebView}
          onContentProcessDidTerminate={restart}
          onRenderProcessGone={restart}
          source={source}
          accessibilityLabel={gt`${{ server: app.server }} app`}
          style={{ flex: 1, backgroundColor: "transparent" }}
          nestedScrollEnabled
          decelerationRate={webViewDecelerationRate}
          originWhitelist={["*"]}
          // Android misreports nested frames as top-level; rely on iframe sandboxing there and gate navigation elsewhere.
          onShouldStartLoadWithRequest={(request) =>
            Platform.OS === "android" ||
            request.isTopFrame === false ||
            request.url === "about:blank"
          }
          setSupportMultipleWindows={false}
          onLoadEnd={() => setLoaded(true)}
          onError={() => setCrashed(true)}
          onHttpError={() => setCrashed(true)}
          onMessage={(event: WebViewMessageEvent) => {
            let envelope: unknown;
            try {
              envelope = JSON.parse(event.nativeEvent.data);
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
        <View className="flex-1 items-center justify-center">
          <Text className="text-sm text-foreground-muted">
            <T>
              Unable to load the <Var>{app.server}</Var> app
            </T>
          </Text>
        </View>
      ) : null}
      {source !== null && !loaded && !crashed && !navigatedAway && !unsupported ? (
        <View pointerEvents="none" className="absolute inset-0 items-center justify-center">
          <AppActivityIndicator />
        </View>
      ) : null}
    </View>
  );
}
