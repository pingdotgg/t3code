import { useAtomValue } from "@effect/atom-react";
import {
  StackActions,
  useIsFocused,
  useNavigation,
  type StaticScreenProps,
} from "@react-navigation/native";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  findPluginById,
  findPluginPanel,
  pluginAssetResource,
} from "@t3tools/client-runtime/plugins";
import {
  createMemoryPluginPanelStorage,
  makePluginPanelHost,
  type PluginPanelHost,
} from "@t3tools/client-runtime/plugins/host";
import {
  AuthOrchestrationOperateScope,
  CommandId,
  EnvironmentId,
  MessageId,
  PluginId,
  PluginPanelId,
  ThreadId,
  type PluginDescriptor,
  type PluginPanelDescriptor,
  type ProjectId,
} from "@t3tools/contracts";
import { MCP_APP_COLOR_SCHEME_PARAM } from "@t3tools/shared/mcpApp";
import { isAbsolutePath } from "@t3tools/shared/path";
import {
  isAllowedPluginExternalUrl,
  type PluginBridgeHostContext,
  type PluginBridgeThemeSnapshot,
} from "@t3tools/shared/pluginBridge";
import { buildPluginRelayHtml } from "@t3tools/shared/pluginSandbox";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import Constants from "expo-constants";
import { msg, T, useGT, useMessages, Var } from "gt-react-native";
import { use, useEffect, useRef, useState } from "react";
import { Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView, type WebViewMessageEvent } from "react-native-webview";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { mobileHtmlRenderTheme } from "../../lib/htmlRenderTheme";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useStableCallback } from "../../lib/useStableCallback";
import { uuidv4 } from "../../lib/uuid";
import { webViewDecelerationRate } from "../../lib/webViewDecelerationRate";
import { useAssetUrlState } from "../../state/assets";
import { useProjects, useThreadShell } from "../../state/entities";
import { useEnvironmentPresentation } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { shellEnvironment } from "../../state/shell";
import { enqueueThreadOutboxMessage } from "../../state/thread-outbox";
import { useAtomCommand } from "../../state/use-atom-command";
import { fileRoutePathSegments } from "../files/filePath";
import { InspectorSheetContext } from "../layout/workspace-inspector-sheet";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { openSettings } from "../settings/settings-navigation";
import type { ThreadInspectorPresentation } from "./thread-inspector-header";
import { ThreadInspectorHeader } from "./thread-inspector-header";

export interface PluginPanelWebViewProps {
  readonly environmentId: EnvironmentId;
  readonly plugin: PluginDescriptor;
  readonly panel: PluginPanelDescriptor;
  readonly presentation?: "inspector" | "modal";
  readonly projectId?: ProjectId | null;
  readonly projectName?: string | null;
  readonly projectCwd?: string | null;
  readonly threadId?: ThreadId | null;
  readonly threadTitle?: string | null;
  readonly worktreePath?: string | null;
}

const confirm = (
  title: string,
  message: string,
  action: string,
  cancelLabel: string,
): Promise<boolean> =>
  new Promise<boolean>((resolve) => {
    Dialog.alert(
      title,
      message,
      [
        { text: cancelLabel, style: "cancel", onPress: () => resolve(false) },
        { text: action, onPress: () => resolve(true) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });

function joinWorkspacePath(baseDir: string, relativePath: string): string {
  const normalizedBase =
    baseDir.endsWith("/") || baseDir.endsWith("\\") ? baseDir.slice(0, -1) : baseDir;
  const separator = normalizedBase.includes("\\") && !normalizedBase.includes("/") ? "\\" : "/";
  const trimmedRelative = relativePath.replace(/^[./\\]+/, "");
  return trimmedRelative.length === 0
    ? normalizedBase
    : `${normalizedBase}${separator}${trimmedRelative}`;
}

function shallowEqualObject(left: object | undefined, right: object | undefined): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  const leftEntries = Object.entries(left);
  const rightMap = new Map(Object.entries(right));
  return (
    leftEntries.length === rightMap.size &&
    leftEntries.every(([key, value]) => rightMap.has(key) && rightMap.get(key) === value)
  );
}

function wrapInspectorPresentation(
  presentation: ThreadInspectorPresentation,
  closeSheet: ((then?: () => void) => void) | null,
): ThreadInspectorPresentation {
  if (!closeSheet) return presentation;
  if ("onMaximize" in presentation) {
    const { onMaximize } = presentation;
    return { ...presentation, onMaximize: () => closeSheet(onMaximize) };
  }
  const { onClose } = presentation;
  return { ...presentation, onClose: () => closeSheet(onClose) };
}

export function PluginPanelWebView(props: PluginPanelWebViewProps) {
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const closeInspectorSheet = use(InspectorSheetContext);
  const { presentation } = useEnvironmentPresentation(props.environmentId);
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const openInEditor = useAtomCommand(shellEnvironment.openInEditor, { reportFailure: false });
  const { themeId, themeAppearance, themeVariables, systemColorsActive } =
    useAppearancePreferences();
  const htmlTheme = mobileHtmlRenderTheme({
    themeId,
    appearance: themeAppearance,
    variables: themeVariables,
    systemColors: systemColorsActive,
    platform: Platform.OS,
  });

  const themeSnapshot: PluginBridgeThemeSnapshot = {
    theme: htmlTheme.appearance,
    cssVariables: htmlTheme.variables,
  };
  const hostContext: PluginBridgeHostContext = {
    environmentId: props.environmentId,
    ...(presentation?.entry.target.label !== undefined
      ? { environmentName: presentation.entry.target.label }
      : {}),
    ...(props.projectId != null ? { projectId: props.projectId } : {}),
    ...(props.projectName != null ? { projectName: props.projectName } : {}),
    ...(props.projectCwd != null ? { projectCwd: props.projectCwd } : {}),
    ...(props.threadId != null ? { threadId: props.threadId } : {}),
    ...(props.threadTitle != null ? { threadTitle: props.threadTitle } : {}),
    ...(props.worktreePath != null ? { worktreePath: props.worktreePath } : {}),
    theme: htmlTheme.appearance,
  };

  const permissionsKey = [...props.plugin.permissions].sort().join(",");
  const identityKey = `${props.environmentId}:${props.plugin.id}:${props.panel.id}:${props.panel.entry}:${permissionsKey}`;
  const [stateIdentityKey, setStateIdentityKey] = useState(identityKey);
  const [statePluginId, setStatePluginId] = useState(props.plugin.id);
  const [documentIdentity, setDocumentIdentity] = useState(() => ({
    id: uuidv4(),
    relaySecret: uuidv4(),
  }));
  const [entryUrl, setEntryUrl] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [navigatedAway, setNavigatedAway] = useState(false);
  const [crashed, setCrashed] = useState(false);
  const [generation, setGeneration] = useState(0);
  const [reloadRevision, setReloadRevision] = useState(0);
  const [storage, setStorage] = useState(() => createMemoryPluginPanelStorage());

  if (statePluginId !== props.plugin.id) {
    setStatePluginId(props.plugin.id);
    setStorage(createMemoryPluginPanelStorage());
  }

  if (stateIdentityKey !== identityKey) {
    setStateIdentityKey(identityKey);
    setEntryUrl(null);
    setLoaded(false);
    setNavigatedAway(false);
    setCrashed(false);
    setGeneration(0);
    setDocumentIdentity({ id: uuidv4(), relaySecret: uuidv4() });
  }

  const asset = useAssetUrlState(
    props.environmentId,
    pluginAssetResource(props.plugin.id, props.panel.entry),
    String(reloadRevision),
  );
  if (entryUrl === null && asset._tag === "Success") {
    try {
      const url = new URL(asset.url);
      url.searchParams.set(MCP_APP_COLOR_SCHEME_PARAM, htmlTheme.appearance);
      setEntryUrl(url.toString());
    } catch {
      setEntryUrl(asset.url);
    }
  }

  const hostRef = useRef<{ id: string; host: PluginPanelHost } | null>(null);
  const liveRef = useRef({
    props,
    navigation,
    closeInspectorSheet,
    serverConfig,
    openInEditor,
    themeSnapshot,
    hostContext,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes live theme and workspace context updates into the active mobile WebView bridge without reloading it
  useEffect(() => {
    const previous = liveRef.current;
    liveRef.current = {
      props,
      navigation,
      closeInspectorSheet,
      serverConfig,
      openInEditor,
      themeSnapshot,
      hostContext,
    };
    const active = hostRef.current?.host;
    if (!active) return;
    if (
      previous.themeSnapshot.theme !== themeSnapshot.theme ||
      !shallowEqualObject(previous.themeSnapshot.cssVariables, themeSnapshot.cssVariables)
    ) {
      active.notifyThemeChanged(themeSnapshot);
    }
    if (!shallowEqualObject(previous.hostContext, hostContext)) {
      active.notifyContextChanged(hostContext);
    }
  }, [
    closeInspectorSheet,
    hostContext,
    navigation,
    openInEditor,
    props,
    serverConfig,
    themeSnapshot,
  ]);

  const attachWebView = useStableCallback((view: WebView<object> | null) => {
    if (view === null) return;
    let host: PluginPanelHost | null = null;
    const requireCurrentDocument = () => {
      if (host === null || hostRef.current?.host !== host) {
        throw new Error(gt`This plugin panel is no longer active.`);
      }
    };
    host = makePluginPanelHost({
      pluginId: props.plugin.id,
      panelId: props.panel.id,
      grantedPermissions: props.plugin.permissions,
      post: (message) => {
        view.injectJavaScript(
          `window.__t3PluginReceive&&window.__t3PluginReceive(${JSON.stringify(message)});true;`,
        );
      },
      getTheme: () => liveRef.current.themeSnapshot,
      getContext: () => liveRef.current.hostContext,
      showToast: ({ message, title }) => {
        Dialog.alert(title ?? liveRef.current.props.plugin.name, message);
      },
      openFile: async (params) => {
        const live = liveRef.current;
        if (
          params.editor === undefined &&
          live.props.threadId != null &&
          !isAbsolutePath(params.path)
        ) {
          const fileParams = {
            environmentId: String(live.props.environmentId),
            threadId: String(live.props.threadId),
            path: fileRoutePathSegments(params.path),
            ...(params.line === undefined ? {} : { line: String(params.line) }),
          };
          const openRoute = () => {
            if (live.props.presentation === "modal") {
              live.navigation.dispatch(StackActions.replace("ThreadFile", fileParams));
            } else {
              live.navigation.navigate("ThreadFile", fileParams);
            }
          };
          if (live.closeInspectorSheet) live.closeInspectorSheet(openRoute);
          else openRoute();
          return;
        }
        if (!readEnvironmentScope(live.props.environmentId, AuthOrchestrationOperateScope)) {
          throw new Error(gt`This connection cannot open files in an external editor.`);
        }
        const editor =
          params.editor ??
          live.serverConfig?.availableEditors.find((candidate) => candidate !== "file-manager") ??
          null;
        if (editor === null) {
          throw new Error(gt`No available editor found on this environment.`);
        }
        const baseCwd = live.props.worktreePath ?? live.props.projectCwd ?? null;
        let targetPath: string;
        if (isAbsolutePath(params.path)) {
          targetPath = params.path;
        } else {
          if (baseCwd === null) {
            throw new Error(gt`Open a project thread to open relative file paths.`);
          }
          targetPath = joinWorkspacePath(baseCwd, params.path);
        }
        const result = await live.openInEditor({
          environmentId: live.props.environmentId,
          input: {
            cwd: targetPath,
            editor,
            position:
              params.line === undefined
                ? {}
                : {
                    line: params.line,
                    ...(params.column === undefined ? {} : { column: params.column }),
                  },
          },
        });
        if (result._tag === "Failure") {
          const failure = squashAtomCommandFailure(result);
          const detail =
            failure instanceof Error
              ? (errorDisplayMessage(failure, messages) ?? failure.message)
              : undefined;
          throw new Error(detail ?? gt`Unable to open file in external editor.`);
        }
      },
      sendPrompt: async (params) => {
        const live = liveRef.current;
        if (!readEnvironmentScope(live.props.environmentId, AuthOrchestrationOperateScope)) {
          throw new Error(gt`This connection cannot send prompts to a thread.`);
        }
        const targetThreadId =
          params.threadId !== undefined ? ThreadId.make(params.threadId) : live.props.threadId;
        if (targetThreadId == null) {
          throw new Error(gt`Open a thread before sending a prompt from this plugin.`);
        }
        const approved = await confirm(
          gt`Send prompt from ${{ plugin: live.props.plugin.name }}?`,
          params.text,
          messages(msg({ context: "verb, sends the message" })`Send`),
          gt`Cancel`,
        );
        if (!approved) {
          throw new Error(gt`Declined by the user.`);
        }
        requireCurrentDocument();
        const latestEnvironmentId = liveRef.current.props.environmentId;
        if (!readEnvironmentScope(latestEnvironmentId, AuthOrchestrationOperateScope)) {
          throw new Error(gt`This connection cannot send prompts to a thread.`);
        }
        await enqueueThreadOutboxMessage({
          environmentId: latestEnvironmentId,
          threadId: targetThreadId,
          messageId: MessageId.make(uuidv4()),
          commandId: CommandId.make(uuidv4()),
          text: params.text,
          attachments: [],
          dispatchMode: "queue",
          createdAt: new Date().toISOString(),
        });
      },
      openExternal: async ({ url }) => {
        const live = liveRef.current;
        if (!isAllowedPluginExternalUrl(url)) {
          throw new Error(gt`External plugin links must use http(s).`);
        }
        const approved = await confirm(
          gt`Open link from ${{ plugin: live.props.plugin.name }}?`,
          url,
          messages(msg({ context: "verb, opens a link" })`Open`),
          gt`Cancel`,
        );
        if (!approved) {
          throw new Error(gt`Declined by the user.`);
        }
        requireCurrentDocument();
        if (!(await tryOpenExternalUrl(url, "external-link"))) {
          throw new Error(gt`The link could not be opened.`);
        }
      },
      storage,
      canOperateOrchestration: () =>
        readEnvironmentScope(liveRef.current.props.environmentId, AuthOrchestrationOperateScope),
    });

    hostRef.current = { id: documentIdentity.id, host };
    return () => {
      if (hostRef.current?.host === host) hostRef.current = null;
      host?.dispose();
    };
  });

  const source =
    entryUrl === null
      ? null
      : { html: buildPluginRelayHtml(entryUrl, documentIdentity.relaySecret) };

  const reopenDocument = () => {
    setLoaded(false);
    setNavigatedAway(false);
    setEntryUrl(null);
    setDocumentIdentity({ id: uuidv4(), relaySecret: uuidv4() });
    setReloadRevision((current) => current + 1);
  };

  const restart = () => {
    if (generation > 0) {
      setCrashed(true);
      return;
    }
    setGeneration(1);
    reopenDocument();
  };

  const reload = () => {
    setCrashed(false);
    setGeneration(0);
    reopenDocument();
  };

  if (navigatedAway) {
    return (
      <View className="flex-1 items-center justify-center gap-3 px-6">
        <Text className="text-center text-sm text-foreground-muted">
          <T>
            The <Var>{props.panel.title}</Var> plugin navigated away and was stopped.
          </T>
        </Text>
        <Button label={gt`Reload`} tone="secondary" onPress={reload} />
      </View>
    );
  }

  if (asset._tag === "Failure" || crashed) {
    return (
      <View className="flex-1 items-center justify-center gap-3 px-6">
        <Text className="text-center text-sm text-foreground-muted">
          <T>
            Unable to load <Var>{props.panel.title}</Var> (<Var>{props.plugin.name}</Var>)
          </T>
        </Text>
        <Button label={gt`Retry`} tone="secondary" onPress={reload} />
      </View>
    );
  }

  return (
    <View className="flex-1">
      {source !== null ? (
        <WebView<object>
          key={`${documentIdentity.id}:${Constants.expoConfig?.version ?? "0.0.0"}`}
          ref={attachWebView}
          onContentProcessDidTerminate={restart}
          onRenderProcessGone={restart}
          source={source}
          accessibilityLabel={gt`${{ plugin: props.plugin.name }}: ${{ panel: props.panel.title }}`}
          style={{ flex: 1, backgroundColor: "transparent" }}
          nestedScrollEnabled
          decelerationRate={webViewDecelerationRate}
          originWhitelist={["*"]}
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
            const current = hostRef.current;
            if (current?.id !== documentIdentity.id) return;
            const message = envelope.message;
            if (Predicate.isObject(message) && message.t3 === "loaded") {
              current.host.notifyThemeChanged(liveRef.current.themeSnapshot);
              current.host.notifyContextChanged(liveRef.current.hostContext);
              return;
            }
            if (Predicate.isObject(message) && message.t3 === "navigated") {
              hostRef.current = null;
              current.host.dispose();
              setNavigatedAway(true);
              return;
            }
            void current.host.onMessage(message);
          }}
        />
      ) : null}
      {source !== null && !loaded ? (
        <View pointerEvents="none" className="absolute inset-0 items-center justify-center">
          <AppActivityIndicator />
        </View>
      ) : null}
    </View>
  );
}

export type PluginPanelScreenProps = StaticScreenProps<{
  readonly environmentId: string;
  readonly pluginId: string;
  readonly panelId: string;
  readonly threadId?: string;
}>;

function PluginPanelUnavailableState(props: {
  readonly plugin?: PluginDescriptor;
  readonly onOpenSettings: () => void;
}) {
  const gt = useGT();
  return (
    <View className="flex-1 items-center justify-center gap-3 px-6">
      <Text className="text-center text-sm text-foreground-muted">
        {props.plugin !== undefined && !props.plugin.enabled ? (
          <T>
            Plugin <Var>{props.plugin.name}</Var> is disabled.
          </T>
        ) : (
          <T>This plugin panel is unavailable.</T>
        )}
      </Text>
      <Button label={gt`Plugin settings`} tone="secondary" onPress={props.onOpenSettings} />
    </View>
  );
}

export function PluginPanelInspectorPane(props: {
  readonly environmentId: EnvironmentId;
  readonly pluginId: PluginId;
  readonly panelId: PluginPanelId;
  readonly threadId?: ThreadId | null;
  readonly inspectorPresentation: ThreadInspectorPresentation;
}) {
  const navigation = useNavigation();
  const closeInspectorSheet = use(InspectorSheetContext);
  const plugins = useAtomValue(serverEnvironment.pluginsValueAtom(props.environmentId));
  const matched = findPluginPanel(plugins, props.pluginId, props.panelId);
  const plugin = matched?.plugin ?? findPluginById(plugins, props.pluginId);
  const panel = matched?.panel;
  const threadShell = useThreadShell(
    props.threadId != null ? scopeThreadRef(props.environmentId, props.threadId) : null,
  );
  const project = useProjects().find(
    (entry) =>
      entry.environmentId === props.environmentId &&
      threadShell !== null &&
      entry.id === threadShell.projectId,
  );
  const openPluginSettings = () => {
    const open = () => openSettings(navigation, "SettingsPlugins");
    if (closeInspectorSheet) closeInspectorSheet(open);
    else open();
  };
  const inspectorPresentation = wrapInspectorPresentation(
    props.inspectorPresentation,
    closeInspectorSheet,
  );

  return (
    <View className="flex-1 bg-screen">
      <ThreadInspectorHeader
        title={panel?.title ?? String(props.panelId)}
        subtitle={plugin?.name}
        {...inspectorPresentation}
      />
      {plugin === undefined || !plugin.enabled || panel === undefined ? (
        <PluginPanelUnavailableState plugin={plugin} onOpenSettings={openPluginSettings} />
      ) : (
        <PluginPanelWebView
          environmentId={props.environmentId}
          plugin={plugin}
          panel={panel}
          presentation="inspector"
          projectId={threadShell?.projectId ?? null}
          projectName={project?.title ?? null}
          projectCwd={project?.workspaceRoot ?? null}
          threadId={props.threadId ?? null}
          threadTitle={threadShell?.title ?? null}
          worktreePath={threadShell?.worktreePath ?? null}
        />
      )}
    </View>
  );
}

const decodeEnvironmentIdOption = Schema.decodeOption(EnvironmentId);
const decodePluginIdOption = Schema.decodeOption(PluginId);
const decodePluginPanelIdOption = Schema.decodeOption(PluginPanelId);
const decodeThreadIdOption = Schema.decodeOption(ThreadId);

function decodePluginRouteParams(params: PluginPanelScreenProps["route"]["params"]) {
  const environmentId = Option.getOrNull(decodeEnvironmentIdOption(params.environmentId));
  const pluginId = Option.getOrNull(decodePluginIdOption(params.pluginId));
  const panelId = Option.getOrNull(decodePluginPanelIdOption(params.panelId));
  if (environmentId === null || pluginId === null || panelId === null) {
    return null;
  }
  const rawThreadId = params.threadId?.trim();
  const threadId = rawThreadId ? Option.getOrNull(decodeThreadIdOption(rawThreadId)) : null;
  if (rawThreadId && threadId === null) {
    return null;
  }
  return { environmentId, pluginId, panelId, threadId };
}

export function PluginPanelScreen({ route }: PluginPanelScreenProps) {
  const gt = useGT();
  const navigation = useNavigation();
  const focused = useIsFocused();
  const insets = useSafeAreaInsets();
  const decoded = decodePluginRouteParams(route.params);

  if (decoded === null) {
    const panelTitle = route.params.panelId?.trim();
    return (
      <View className="flex-1 bg-screen" style={{ paddingBottom: insets.bottom }}>
        <AppBar
          title={panelTitle ? panelTitle : gt`Plugin`}
          onClose={() => {
            if (focused) navigation.goBack();
          }}
          closeAccessibilityLabel={gt`Close plugin`}
        />
        <PluginPanelUnavailableState
          onOpenSettings={() => openSettings(navigation, "SettingsPlugins")}
        />
      </View>
    );
  }

  return <PluginPanelScreenContent {...decoded} />;
}

function PluginPanelScreenContent(props: {
  readonly environmentId: EnvironmentId;
  readonly pluginId: PluginId;
  readonly panelId: PluginPanelId;
  readonly threadId: ThreadId | null;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const focused = useIsFocused();
  const insets = useSafeAreaInsets();

  const plugins = useAtomValue(serverEnvironment.pluginsValueAtom(props.environmentId));
  const matched = findPluginPanel(plugins, props.pluginId, props.panelId);
  const plugin = matched?.plugin ?? findPluginById(plugins, props.pluginId);
  const panel = matched?.panel;
  const threadShell = useThreadShell(
    props.threadId !== null ? scopeThreadRef(props.environmentId, props.threadId) : null,
  );
  const project = useProjects().find(
    (entry) =>
      entry.environmentId === props.environmentId &&
      threadShell !== null &&
      entry.id === threadShell.projectId,
  );

  return (
    <View className="flex-1 bg-screen" style={{ paddingBottom: insets.bottom }}>
      <AppBar
        title={panel?.title ?? String(props.panelId)}
        subtitle={plugin?.name}
        onClose={() => {
          if (focused) navigation.goBack();
        }}
        closeAccessibilityLabel={gt`Close plugin`}
      />
      {plugin === undefined || !plugin.enabled || panel === undefined ? (
        <PluginPanelUnavailableState
          plugin={plugin}
          onOpenSettings={() => openSettings(navigation, "SettingsPlugins")}
        />
      ) : (
        <PluginPanelWebView
          environmentId={props.environmentId}
          plugin={plugin}
          panel={panel}
          presentation="modal"
          projectId={threadShell?.projectId ?? null}
          projectName={project?.title ?? null}
          projectCwd={project?.workspaceRoot ?? null}
          threadId={props.threadId}
          threadTitle={threadShell?.title ?? null}
          worktreePath={threadShell?.worktreePath ?? null}
        />
      )}
    </View>
  );
}
