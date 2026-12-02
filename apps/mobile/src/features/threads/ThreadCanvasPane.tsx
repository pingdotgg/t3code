import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { createCanvasBoardAtom, type CanvasIndexError } from "@t3tools/client-runtime/state/canvas";
import { resolveFilesystemReadAccess } from "@t3tools/client-runtime/state/filesystem";
import type { AssetResource, EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import {
  CANVAS_FOLDER,
  CANVAS_INDEX_FILE,
  MAX_CANVAS_FRAMES,
  type CanvasFrame,
} from "@t3tools/shared/canvas";
import { part, plural, useGT, useLocale, useMessages } from "gt-react-native";
import { use, useEffect, useRef, useState, type RefObject } from "react";
import { Platform, Pressable, View } from "react-native";
import { WebView, type WebViewMessageEvent } from "react-native-webview";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Button } from "../../components/ui/Button";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SheetPane } from "../../components/ui/SheetPane";
import { useContentTopInset } from "../../components/ui/useBarInset";
import { connectionAtomRuntime } from "../../connection/runtime";
import { uuidv4 } from "../../lib/uuid";
import { refreshAssetUrl, useLatestAssetGrant } from "../../state/assets";
import { useEnvironmentPresentation } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { environmentSession } from "../../state/session";
import { environmentThreadDetails } from "../../state/threads";
import { resolveWorkspaceFilePath } from "../files/filePath";
import { InspectorSheetContext } from "../layout/workspace-inspector-sheet";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { canvasBoardDocument, MAX_LIVE_CANVAS_FRAMES } from "./canvas-board-document";

const canvasBoardAtom = createCanvasBoardAtom(connectionAtomRuntime);
// Workspace grants last an hour. Reserve two minutes for time in transit before receipt.
const CANVAS_GRANT_MAX_AGE_MS = 58 * 60_000;

export function ThreadCanvasPane(props: {
  readonly threadRef: ScopedThreadRef;
  readonly cwd: string | null;
  readonly onOpenFile: (path: string) => void;
  readonly onAddToChat: ((path: string) => void) | undefined;
}) {
  const gt = useGT();
  const locale = useLocale();
  const messages = useMessages();
  const { themeAppearance } = useAppearancePreferences();
  const topInset = useContentTopInset();
  const closeSheet = use(InspectorSheetContext);
  const { threadRef, cwd } = props;
  const session = useEnvironmentQuery(environmentSession.sessionStateAtom(threadRef.environmentId));
  const presentation = useEnvironmentPresentation(threadRef.environmentId);
  const access = resolveFilesystemReadAccess(
    {
      isCatalogReady: presentation.isReady,
      connection: presentation.presentation?.connection ?? null,
      session: session.data,
      sessionError: session.error,
    },
    messages,
  );
  const workspaceMutationId = useAtomValue(
    environmentThreadDetails.workspaceMutationIdAtom(threadRef),
  );
  const atom = canvasBoardAtom({
    environmentId: threadRef.environmentId,
    cwd: access.canReadFiles ? cwd : null,
    workspaceMutationId: workspaceMutationId ?? null,
  });
  const state = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);
  const [viewportWidth, setViewportWidth] = useState(0);
  const [reload, setReload] = useState(0);
  const refreshBoard = () => {
    refresh();
    setReload((value) => value + 1);
  };

  let content;
  if (cwd === null) {
    content = <CanvasMessage title={gt`This thread has no working folder.`} />;
  } else if (access.isPending || state.kind === "loading") {
    content = <CanvasMessage title={gt`Loading canvas…`} loading />;
  } else if (!access.canReadFiles || state.kind === "failure") {
    content = (
      <CanvasMessage
        title={gt`Unable to load the canvas.`}
        description={access.error}
        onRetry={access.canReadFiles ? refreshBoard : undefined}
      />
    );
  } else if (state.kind === "ready" || state.kind === "empty") {
    const addToChat = props.onAddToChat;
    content = (
      <>
        {state.indexError ? <CanvasWarning error={state.indexError} /> : null}
        {state.hiddenFrameCount > 0 ? (
          <Text
            accessibilityLiveRegion="polite"
            className="px-4 py-2 text-sm text-foreground-muted"
          >
            {gt`Showing the first ${{ limit: MAX_CANVAS_FRAMES }} frames. ${plural(
              { count: state.hiddenFrameCount },
              {
                one: part`${{ count: state.hiddenFrameCount }} frame is hidden.`,
                other: part`${{ count: state.hiddenFrameCount }} frames are hidden.`,
              },
            )}`}
          </Text>
        ) : null}
        {state.kind === "ready" && viewportWidth > 0 ? (
          <CanvasWebBoard
            key={JSON.stringify([
              viewportWidth,
              locale,
              themeAppearance,
              threadRef.environmentId,
              threadRef.threadId,
              cwd,
              state.frames,
            ])}
            scheme={themeAppearance}
            viewportWidth={viewportWidth}
            cwd={cwd}
            threadRef={threadRef}
            frames={state.frames}
            revision={JSON.stringify([workspaceMutationId, reload])}
            reload={reload}
            onOpenFile={(path) =>
              closeSheet ? closeSheet(() => props.onOpenFile(path)) : props.onOpenFile(path)
            }
            onAddToChat={
              addToChat &&
              ((path) => (closeSheet ? closeSheet(() => addToChat(path)) : addToChat(path)))
            }
            onRetry={refreshBoard}
          />
        ) : state.kind === "empty" ? (
          <CanvasMessage
            title={gt`No canvas yet`}
            description={gt`Ask the agent to design something. A canvas is a board of HTML files in the ${{ folder: CANVAS_FOLDER }} folder in this thread's working folder.`}
          />
        ) : null}
      </>
    );
  }

  return (
    <SheetPane>
      <AppBar
        title={gt({ context: "design canvas panel" })`Canvas`}
        actions={
          cwd !== null && access.canReadFiles
            ? [
                {
                  accessibilityLabel: gt`Refresh canvas`,
                  icon: "arrow.clockwise",
                  onPress: refreshBoard,
                },
              ]
            : undefined
        }
      />
      <ScreenContent insetHorizontal>
        <View
          className="flex-1"
          style={{ paddingTop: topInset }}
          onLayout={(event) => setViewportWidth(event.nativeEvent.layout.width)}
        >
          {content}
        </View>
      </ScreenContent>
    </SheetPane>
  );
}

function CanvasMessage(props: {
  readonly title: string;
  readonly description?: string | null;
  readonly loading?: boolean;
  readonly onRetry?: (() => void) | undefined;
}) {
  const gt = useGT();
  return (
    <ScreenScrollView
      className="flex-1"
      contentInsetAdjustmentBehavior="never"
      contentContainerClassName="flex-grow items-center justify-center gap-2 px-6 py-4"
    >
      {props.loading ? (
        <AppActivityIndicator />
      ) : (
        <SymbolView name="square.grid.2x2" size={22} tintColorClassName="accent-foreground-muted" />
      )}
      <Text className="text-center text-sm font-t3-medium text-foreground">{props.title}</Text>
      {props.description ? (
        <Text className="max-w-72 text-center text-sm text-foreground-muted">
          {props.description}
        </Text>
      ) : null}
      {props.onRetry ? (
        <Button label={gt`Try again`} size="compact" onPress={props.onRetry} />
      ) : null}
    </ScreenScrollView>
  );
}

function CanvasWarning(props: { readonly error: CanvasIndexError }) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const label =
    props.error === "invalid"
      ? gt`${{ file: CANVAS_INDEX_FILE }} is invalid. Frames use the default layout.`
      : props.error === "truncated"
        ? gt`${{ file: CANVAS_INDEX_FILE }} is too large. Frames use the default layout.`
        : gt`${{ file: CANVAS_INDEX_FILE }} could not be read. Frames use the default layout.`;
  return (
    <View className="flex-row items-center border-b border-border px-2">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ expanded }}
        onPress={() => setExpanded(!expanded)}
        className="size-11 items-center justify-center"
      >
        <SymbolView
          name="exclamationmark.triangle"
          size={18}
          tintColorClassName="accent-warning-foreground"
        />
      </Pressable>
      {expanded ? (
        <Text className="flex-1 pr-2 text-sm text-warning-foreground">{label}</Text>
      ) : null}
    </View>
  );
}

function CanvasWebBoard(props: {
  readonly cwd: string;
  readonly viewportWidth: number;
  readonly scheme: "light" | "dark";
  readonly threadRef: ScopedThreadRef;
  readonly frames: ReadonlyArray<CanvasFrame>;
  readonly revision: string;
  readonly reload: number;
  readonly onOpenFile: (path: string) => void;
  readonly onAddToChat: ((path: string) => void) | undefined;
  readonly onRetry: () => void;
}) {
  const gt = useGT();
  const [secret] = useState(uuidv4);
  const [visible, setVisible] = useState<ReadonlyArray<number>>([]);
  const [failed, setFailed] = useState(false);
  const webView = useRef<WebView<object>>(null);
  const addToChatLabel = gt`Add to chat`;
  const previewFailedLabel = gt`Unable to load file preview.`;
  const addToChatEnabled = props.onAddToChat !== undefined;
  const [source] = useState(() => ({
    html: canvasBoardDocument({
      frames: props.frames,
      viewportWidth: props.viewportWidth,
      secret,
      scheme: props.scheme,
      addToChatLabel,
      previewFailedLabel,
    }),
    baseUrl: "about:blank",
  }));
  const frameResource = (index: number) => ({
    _tag: "workspace-file" as const,
    threadId: props.threadRef.threadId,
    path: resolveWorkspaceFilePath(props.cwd, `${CANVAS_FOLDER}/${props.frames[index]!.file}`),
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- updates the mounted board without changing its document
  useEffect(() => {
    setCanvasAddToChatEnabled(webView.current, addToChatEnabled);
  }, [addToChatEnabled]);
  const onMessage = (event: WebViewMessageEvent) => {
    let message: unknown;
    try {
      message = JSON.parse(event.nativeEvent.data);
    } catch {
      return;
    }
    if (
      typeof message !== "object" ||
      message === null ||
      !("secret" in message) ||
      message.secret !== secret ||
      !("kind" in message) ||
      !("value" in message)
    ) {
      return;
    }
    const validIndex = (value: unknown): value is number =>
      typeof value === "number" &&
      Number.isInteger(value) &&
      value >= 0 &&
      value < props.frames.length;
    if (message.kind === "ready") {
      setCanvasAddToChatEnabled(webView.current, addToChatEnabled);
    } else if (message.kind === "visible" && Array.isArray(message.value)) {
      setVisible([...new Set(message.value.filter(validIndex))].slice(0, MAX_LIVE_CANVAS_FRAMES));
    } else if (validIndex(message.value)) {
      const path = `${CANVAS_FOLDER}/${props.frames[message.value]!.file}`;
      if (message.kind === "open") props.onOpenFile(path);
      if (message.kind === "add") props.onAddToChat?.(path);
      if (message.kind === "renew") {
        void refreshAssetUrl(props.threadRef.environmentId, frameResource(message.value)).catch(
          () => undefined,
        );
      }
    }
  };
  if (failed) {
    return (
      <CanvasMessage
        title={gt`Unable to load the canvas.`}
        onRetry={() => {
          setVisible([]);
          setFailed(false);
          props.onRetry();
        }}
      />
    );
  }
  return (
    <>
      <WebView<object>
        ref={webView}
        source={source}
        style={{ flex: 1, backgroundColor: "transparent" }}
        originWhitelist={["*"]}
        contentInsetAdjustmentBehavior="never"
        nestedScrollEnabled
        scalesPageToFit
        setBuiltInZoomControls
        setDisplayZoomControls={false}
        setSupportMultipleWindows={false}
        allowsBackForwardNavigationGestures={false}
        onShouldStartLoadWithRequest={(request) =>
          Platform.OS === "android" || request.isTopFrame === false || request.url === "about:blank"
        }
        onMessage={onMessage}
        onError={() => setFailed(true)}
        onContentProcessDidTerminate={() => setFailed(true)}
        onRenderProcessGone={() => setFailed(true)}
      />
      {visible.map((index) => (
        <CanvasFramePreview
          key={index}
          index={index}
          webView={webView}
          revision={props.revision}
          reload={props.reload}
          environmentId={props.threadRef.environmentId}
          resource={frameResource(index)}
        />
      ))}
    </>
  );
}

function setCanvasAddToChatEnabled(view: WebView<object> | null, enabled: boolean) {
  view?.injectJavaScript(`window.setCanvasAddToChatEnabled?.(${enabled}); true;`);
}

function CanvasFramePreview(props: {
  readonly index: number;
  readonly webView: RefObject<WebView<object> | null>;
  readonly revision: string;
  readonly reload: number;
  readonly environmentId: EnvironmentId;
  readonly resource: Extract<AssetResource, { readonly _tag: "workspace-file" }>;
}) {
  const { state: asset, receivedAt } = useLatestAssetGrant(
    props.environmentId,
    props.resource,
    props.revision,
  );
  const { index, webView } = props;
  const source =
    asset._tag === "Success"
      ? {
          url: asset.url,
          revision: JSON.stringify([asset.fileRevision ?? props.revision, props.reload]),
        }
      : asset._tag === "Failure"
        ? null
        : undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sends the authorized asset URL to the board WebView
  useEffect(() => {
    if (source === undefined) return;
    const grant =
      source !== null && receivedAt !== null
        ? {
            ...source,
            remainingMs: CANVAS_GRANT_MAX_AGE_MS - Math.max(0, Date.now() - receivedAt),
          }
        : null;
    webView.current?.injectJavaScript(
      `window.setCanvasPreview?.(${index}, ${JSON.stringify(grant)}); true;`,
    );
  }, [index, receivedAt, source, webView]);
  return null;
}
