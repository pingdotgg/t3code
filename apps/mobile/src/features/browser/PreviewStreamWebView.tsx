import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { Button } from "../../components/ui/Button";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import * as Dialog from "../../components/ui/Dialog";
import previewStreamScript from "@t3tools/mobile-preview-stream";
import {
  previewStreamControlLabel,
  previewStreamHostSetupMessage,
  type PreviewStreamControl,
  type PreviewStreamDownload,
  type PreviewStreamFileChooser,
  type PreviewStreamInput,
  type PreviewStreamSelectMenu,
} from "@t3tools/client-runtime/preview/server-browser-stream";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PreviewStreamHostSetup } from "@t3tools/contracts/preview";
import {
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type Ref,
} from "react";
import { type M, getMessages, msg, useGT, useMessages } from "gt-react-native";
import { Platform, Pressable, TextInput, View } from "react-native";
import { LegendList } from "@legendapp/list/react-native";
import { WebView } from "react-native-webview";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";

import { AppText } from "../../components/ui/AppText";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { Sheet } from "../../components/ui/Sheet";
import { PdfPreview } from "../../components/PdfPreview";
import { downloadAndShareAttachment } from "../../lib/attachmentDownload";
import { removePickerCacheFiles } from "../../lib/composerImages";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { beginForegroundHandoff } from "../../lib/foreground-handoff";
import { usePreviewStreamAccess } from "../../state/preview";
import { previewPromptText } from "./previewPromptText";

import {
  previewStreamDocument,
  previewStreamMessage,
  type PreviewStreamConfiguration,
  type PreviewStreamSource,
} from "./preview-stream-document";

export interface PreviewStreamRef {
  readonly command: (input: PreviewStreamInput) => void;
  readonly paste: () => void;
  readonly togglePictureInPicture: () => void;
}

export interface PreviewPictureInPictureState {
  readonly supported: boolean;
  readonly active: boolean;
}

type NativeStreamBridge = {
  readonly ref?: Ref<PreviewStreamRef>;
  readonly onUnauthorized: () => void;
  /** Asks for fresh access after a refusal, once `delayMs` has passed. */
  readonly onRefused: (delayMs: number) => void;
  readonly onGone?: () => void;
  readonly onViewport?: (viewport: { readonly width: number; readonly height: number }) => void;
  /** The direction a drag scrolls the page, every few dozen pixels of it. */
  readonly onScrollDirection?: (direction: "up" | "down") => void;
  readonly onControl?: (control: PreviewStreamControl | null) => void;
  readonly onPictureInPicture?: (state: PreviewPictureInPictureState, detail?: string) => void;
  /** True while frames show, so commands reach the page. */
  readonly onStreamingChange?: (streaming: boolean) => void;
  /** The stream is over for good; `message` says why. The desktop then waits for Connect. */
  readonly onFailed?: (message: string) => void;
  readonly compact?: boolean;
  readonly pdfUri?: string | null;
};

type StreamTarget = PreviewStreamSource &
  Pick<PreviewStreamConfiguration, "interactive" | "background">;

async function sendFilesToPage(chooser: PreviewStreamFileChooser, pick: boolean) {
  const body = new FormData();
  const stagedUris: string[] = [];
  if (pick) {
    const { getDocumentAsync } = await import("expo-document-picker");
    const endHandoff = beginForegroundHandoff();
    let result: Awaited<ReturnType<typeof getDocumentAsync>>;
    try {
      result = await getDocumentAsync({ multiple: chooser.multiple, copyToCacheDirectory: true });
    } finally {
      endHandoff();
    }
    for (const asset of result.canceled ? [] : result.assets) {
      stagedUris.push(asset.uri);
      body.append("file", {
        uri: asset.uri,
        name: asset.name,
        type: asset.mimeType ?? "application/octet-stream",
      } as unknown as Blob);
    }
  }
  try {
    const response = await fetch(chooser.uploadUrl, {
      method: "POST",
      body,
      credentials: chooser.credentials ? "include" : "omit",
    });
    if (!response.ok)
      throw new Error(
        (await response.text()) || (await getMessages())(msg("The upload was refused.")),
      );
  } finally {
    await removePickerCacheFiles(stagedUris);
  }
}

function offerDownload(download: PreviewStreamDownload, m: M) {
  Dialog.alert(m(msg`Downloaded ${{ fileName: download.fileName }}`), undefined, [
    { text: m(msg("Not now")), style: "cancel" },
    {
      text: m(msg("Save or share")),
      onPress: () =>
        void downloadAndShareAttachment({
          url: download.url,
          attachment: { name: download.fileName, mimeType: "application/octet-stream" },
          signal: new AbortController().signal,
        }).catch((cause: unknown) =>
          Dialog.alert(
            m(msg("Could not save the download")),
            cause instanceof Error ? (errorDisplayMessage(cause, m) ?? cause.message) : undefined,
          ),
        ),
    },
  ]);
}

const MAX_REFUSALS = 3;

export function PreviewStreamWebView(
  props: StreamTarget &
    Omit<NativeStreamBridge, "onUnauthorized" | "onRefused"> & {
      readonly environmentId: EnvironmentId;
      readonly paused?: boolean;
    },
) {
  const { access, error, refresh, retryAfter } = usePreviewStreamAccess(
    props.environmentId,
    props.desktop === true,
  );
  const gt = useGT();
  if (access && !props.paused) {
    return (
      <AuthorizedPreviewStream
        {...props}
        access={access}
        onUnauthorized={refresh}
        onRefused={retryAfter}
      />
    );
  }
  return (
    <View
      className={
        props.compact
          ? "flex-1 items-center justify-center"
          : "flex-1 items-center justify-center gap-4 px-6"
      }
    >
      {props.compact || !error ? <AppActivityIndicator colorClassName="accent-icon" /> : null}
      {!props.compact && (
        <>
          <AppText
            selectable={!!error}
            className={
              error ? "text-center text-sm text-foreground-muted" : "text-sm text-foreground-muted"
            }
          >
            {error || (props.desktop ? gt`Connecting to desktop...` : gt`Connecting to browser...`)}
          </AppText>
          {error && (
            <View className="items-center">
              <Button label={gt`Retry`} tone="secondary" onPress={refresh} />
            </View>
          )}
        </>
      )}
    </View>
  );
}

function AuthorizedPreviewStream({
  ref,
  ...props
}: StreamTarget & Pick<PreviewStreamConfiguration, "access"> & NativeStreamBridge) {
  const gt = useGT();
  const [attempt, setAttempt] = useState(0);
  const [previousAccess, setPreviousAccess] = useState(props.access);
  // Wait for refreshed access, including cookie credentials with unchanged JSON.
  if (props.access !== previousAccess) {
    setPreviousAccess(props.access);
    setAttempt((current) => current + 1);
  }
  const processRetried = useRef(false);
  const unauthorized = useRef(0);
  const configuration = JSON.stringify({
    ...(props.desktop ? { desktop: true } : { threadId: props.threadId, tabId: props.tabId }),
    access: props.access,
    interactive: props.interactive,
    background: props.background,
    labels: {
      page: props.desktop ? gt`Remote desktop` : gt`Browser page`,
      pageInput: props.desktop ? gt`Remote desktop input` : gt`Browser page input`,
      pictureInPictureNotReady: gt`The page has not shown yet. Try again in a moment.`,
      pictureInPictureUnavailable: gt`Picture in picture is unavailable.`,
      keyboard: gt({ context: "button that shows or hides the on-screen keyboard" })`Keyboard`,
    },
  } satisfies PreviewStreamConfiguration);
  return (
    <PreviewStreamDocumentView
      key={`${attempt}:${configuration}`}
      {...props}
      ref={ref}
      configuration={configuration}
      onUnauthorized={() => {
        const refusals = ++unauthorized.current;
        if (refusals >= MAX_REFUSALS) return false;
        props.onRefused(refusals === 1 ? 0 : 1_000 * 2 ** (refusals - 1));
        return true;
      }}
      onRetry={() => {
        processRetried.current = false;
        unauthorized.current = 0;
        props.onUnauthorized();
      }}
      onStreaming={() => {
        processRetried.current = false;
        unauthorized.current = 0;
      }}
      onRecoverProcess={() => {
        if (processRetried.current) return false;
        processRetried.current = true;
        setAttempt((current) => current + 1);
        return true;
      }}
    />
  );
}

function PreviewStreamDocumentView({
  ref,
  configuration,
  desktop,
  interactive,
  background,
  compact,
  pdfUri,
  onUnauthorized,
  onGone,
  onViewport,
  onScrollDirection,
  onControl,
  onPictureInPicture,
  onStreamingChange,
  onFailed,
  onRetry,
  onStreaming,
  onRecoverProcess,
}: Omit<NativeStreamBridge, "onUnauthorized" | "onRefused"> & {
  readonly configuration: string;
  readonly desktop?: boolean;
  readonly interactive: boolean;
  readonly background: string;
  readonly onUnauthorized: () => boolean;
  readonly onRetry: () => void;
  readonly onStreaming: () => void;
  readonly onRecoverProcess: () => boolean;
}) {
  const webView = useRef<WebView<object>>(null);
  const gt = useGT();
  const messages = useMessages();
  const active = useRef(false);
  const failed = useRef(false);
  const bootstrapTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [status, setStatus] = useState<"connecting" | "streaming" | "error">("connecting");
  const [error, setError] = useState<string | null>(null);
  const [gone, setGone] = useState(false);
  const [hostSetup, setHostSetup] = useState<PreviewStreamHostSetup | null>(null);
  const [control, setControl] = useState<PreviewStreamControl | null>(null);
  const dialogRef = useRef<PreviewStreamControl["dialog"]>(null);
  const [promptText, setPromptText] = useState("");
  const [password, setPassword] = useState("");
  const [fileChooser, setFileChooser] = useState<PreviewStreamFileChooser | null>(null);
  const [uploadingChooser, setUploadingChooser] = useState<PreviewStreamFileChooser | null>(null);
  const fileChooserBusy = fileChooser !== null && uploadingChooser === fileChooser;
  const answerFileChooser = (pick: boolean) => {
    const chooser = fileChooser;
    if (!chooser || fileChooserBusy) return;
    setUploadingChooser(chooser);
    // A rejected upload leaves the page's chooser open, so keep offering it until one succeeds.
    void sendFilesToPage(chooser, pick)
      .then(
        () => setFileChooser((current) => (current === chooser ? null : current)),
        (cause: unknown) =>
          Dialog.alert(
            messages(msg("Could not send the files to the page")),
            cause instanceof Error
              ? (errorDisplayMessage(cause, messages) ?? cause.message)
              : undefined,
          ),
      )
      .finally(() => setUploadingChooser((current) => (current === chooser ? null : current)));
  };
  const [selectMenu, setSelectMenu] = useState<PreviewStreamSelectMenu | null>(null);
  const command = (input: PreviewStreamInput) =>
    webView.current?.injectJavaScript(
      `window.T3PreviewStream?.command(${JSON.stringify(input)}); true;`,
    );
  // Reads here rather than in the screen: a tab switch during the iOS paste prompt unmounts
  // this view and nulls its WebView ref, so the text can never type into another tab.
  const paste = () =>
    void Clipboard.getStringAsync().then(
      (text) => {
        if (text) command({ type: "text", text });
      },
      () => Dialog.alert(messages(msg("Could not read the clipboard"))),
    );
  const clearBootstrapTimer = () => {
    if (bootstrapTimer.current === null) return;
    clearTimeout(bootstrapTimer.current);
    bootstrapTimer.current = null;
  };
  const fail = (message: string) => {
    if (!active.current || failed.current) return;
    failed.current = true;
    clearBootstrapTimer();
    webView.current?.injectJavaScript("window.T3PreviewStream?.stop(); true;");
    onStreamingChange?.(false);
    setControl(null);
    setFileChooser(null);
    setSelectMenu(null);
    onControl?.(null);
    setError(message);
    setStatus("error");
    onFailed?.(message);
  };
  // The desktop's own page says how to try again, so its viewer failures share one message.
  const viewerFailure = (browser: string) =>
    desktop ? messages(msg("The desktop viewer stopped. Reconnect to try again.")) : browser;
  const bootstrapTimedOut = useEffectEvent(() =>
    fail(viewerFailure(messages(msg("Browser viewer could not start. Reconnect to try again.")))),
  );
  const streamEnded = useEffectEvent(() => {
    onStreamingChange?.(false);
    onControl?.(null);
  });
  // The stream lives exactly as long as this view.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts the bootstrap timeout and stops the WebView stream when this view unmounts
  useLayoutEffect(() => {
    active.current = true;
    const view = webView.current;
    bootstrapTimer.current = setTimeout(bootstrapTimedOut, 15_000);
    return () => {
      if (bootstrapTimer.current !== null) clearTimeout(bootstrapTimer.current);
      bootstrapTimer.current = null;
      active.current = false;
      view?.injectJavaScript("window.T3PreviewStream?.stop(); true;");
      streamEnded();
    };
  }, []);
  const source = {
    html: previewStreamDocument(
      configuration,
      previewStreamScript,
      viewerFailure(gt`Browser viewer stopped unexpectedly.`),
    ),
    baseUrl: Platform.OS === "android" ? "https://localhost/" : "file:///",
  };
  useImperativeHandle(ref, () => ({
    command,
    paste,
    togglePictureInPicture: () =>
      webView.current?.injectJavaScript("window.T3PreviewStream?.pictureInPicture(); true;"),
  }));
  const processTerminated = () => {
    if (!active.current || failed.current) return;
    // A recreated viewer would connect again, and could take the desktop back from another device.
    if (desktop || !onRecoverProcess())
      fail(viewerFailure(messages(msg("Browser viewer stopped. Reconnect to try again."))));
  };
  return (
    <View className="flex-1" style={{ backgroundColor: background }}>
      {/* With control, the bar's menu offers releasing it, so the row would only take space. */}
      {!compact && control?.controller !== "you" ? (
        <View className="flex-row items-center justify-between gap-2 border-b border-secondary-border px-3 py-2">
          <AppText className="text-xs text-foreground-muted">
            {previewStreamControlLabel(control, messages)}
          </AppText>
          {control?.canOperate ? (
            <Button
              label={gt`Take control`}
              tone="secondary"
              disabled={control.controller === "another-viewer"}
              onPress={() => command({ type: "takeControl" })}
            />
          ) : null}
        </View>
      ) : null}
      <View className="relative flex-1">
        <WebView<object>
          ref={webView}
          source={source}
          originWhitelist={["*"]}
          scrollEnabled={false}
          bounces={false}
          mixedContentMode="always"
          allowUniversalAccessFromFileURLs
          contentInsetAdjustmentBehavior="never"
          setSupportMultipleWindows={false}
          // Tap probes often answer after the finger lifts; iOS would then refuse the keyboard.
          // react-native-webview applies `false` app-wide for good, so only a typing view sets it.
          keyboardDisplayRequiresUserAction={!interactive}
          allowsInlineMediaPlayback
          allowsPictureInPictureMediaPlayback
          mediaPlaybackRequiresUserAction={false}
          style={{ flex: 1, backgroundColor: background }}
          onError={() =>
            fail(
              viewerFailure(
                messages(msg("Browser viewer could not load. Reconnect to try again.")),
              ),
            )
          }
          onHttpError={() =>
            fail(
              viewerFailure(
                messages(msg("Browser viewer could not load. Reconnect to try again.")),
              ),
            )
          }
          onContentProcessDidTerminate={processTerminated}
          onRenderProcessGone={processTerminated}
          onShouldStartLoadWithRequest={(request) =>
            request.url === "about:blank" || request.url === source.baseUrl
          }
          onMessage={(event) => {
            if (!active.current || failed.current) return;
            const message = previewStreamMessage(event.nativeEvent.data);
            if (message === null) return;
            switch (message.type) {
              case "control": {
                setControl(message);
                if (message.controller !== "you") setSelectMenu(null);
                const previousDialog = dialogRef.current;
                dialogRef.current = message.dialog;
                setPromptText((draft) => previewPromptText(previousDialog, message.dialog, draft));
                setPassword((draft) => previewPromptText(previousDialog, message.dialog, draft));
                onControl?.(message);
                return;
              }
              case "unauthorized":
                if (!onUnauthorized()) {
                  fail(
                    desktop
                      ? messages(msg("This session can't open the desktop stream."))
                      : messages(
                          msg(
                            "This session can't open the browser stream. Reconnect to try again.",
                          ),
                        ),
                  );
                }
                return;
              case "ended":
                fail(
                  message.reason === "superseded"
                    ? messages(
                        msg("Another device connected to this desktop, so this one disconnected."),
                      )
                    : messages(msg("The connection to this desktop was lost.")),
                );
                return;
              case "hold":
                void Haptics.selectionAsync();
                return;
              case "gone":
                setGone(true);
                fail(messages(msg("This tab was closed.")));
                onGone?.();
                return;
              case "hostSetup":
                setHostSetup({ need: message.need, command: message.command });
                fail(previewStreamHostSetupMessage(message, messages));
                return;
              case "viewport":
                onViewport?.(message);
                return;
              case "scroll":
                onScrollDirection?.(message.direction);
                return;
              case "clipboard":
                void Clipboard.setStringAsync(message.text).catch(() => undefined);
                return;
              case "download":
                offerDownload(message, messages);
                return;
              case "fileChooser":
                setFileChooser(message.chooser);
                return;
              case "selectMenu":
                setSelectMenu(message.menu);
                return;
              case "pictureInPicture":
                onPictureInPicture?.(message, message.detail);
                return;
              case "status":
                if (message.status !== "connecting") clearBootstrapTimer();
                if (message.status === "error") {
                  fail(
                    message.detail ??
                      (desktop
                        ? messages(msg("Desktop stream failed."))
                        : messages(msg("Browser stream failed."))),
                  );
                  return;
                }
                setStatus(message.status);
                if (message.status === "connecting") {
                  // Dialogs may have closed and reopened while this viewer was disconnected.
                  dialogRef.current = null;
                  setControl(null);
                  onControl?.(null);
                }
                onStreamingChange?.(message.status === "streaming");
                if (message.status === "streaming") onStreaming();
            }
          }}
        />
        {pdfUri ? (
          <View className="absolute inset-0">
            <PdfPreview key={pdfUri} uri={pdfUri} />
          </View>
        ) : null}
      </View>
      {!compact && fileChooser && control?.controller === "you" ? (
        <View className="absolute inset-x-3 top-16 gap-3 rounded-xl border border-secondary-border bg-secondary p-4">
          <AppText className="text-sm text-secondary-foreground">
            {fileChooser.multiple ? gt`The page asks for files.` : gt`The page asks for a file.`}
          </AppText>
          <View className="flex-row justify-end gap-3">
            <Button
              label={gt`Cancel`}
              tone="text"
              disabled={fileChooserBusy}
              onPress={() => answerFileChooser(false)}
            />
            <Button
              label={fileChooser.multiple ? gt`Choose files` : gt`Choose file`}
              tone="secondary"
              disabled={fileChooserBusy}
              onPress={() => answerFileChooser(true)}
            />
          </View>
        </View>
      ) : null}
      {!compact && selectMenu && control?.controller === "you" ? (
        <Sheet
          key={selectMenu.id}
          title={gt`Choose an option`}
          onClose={() =>
            setSelectMenu((current) => (current?.id === selectMenu.id ? null : current))
          }
        >
          {/* oxlint-disable-next-line t3code/require-registered-list-scroll -- Sheet content; the sheet keeps its own header handling. */}
          <LegendList
            data={selectMenu.options}
            // The page answers by option index.
            keyExtractor={(_, index) => String(index)}
            extraData={selectMenu}
            estimatedItemSize={48}
            className="flex-1"
            nestedScrollEnabled
            contentInsetAdjustmentBehavior="automatic"
            contentContainerStyle={{ padding: 16 }}
            renderItem={({ item, index }) => (
              <ListChoiceRow
                label={item.label}
                selected={index === selectMenu.selectedIndex}
                separated={index > 0}
                disabled={item.disabled}
                onPress={() => {
                  setSelectMenu(null);
                  command({ type: "selectMenu", id: selectMenu.id, index });
                }}
              />
            )}
          />
        </Sheet>
      ) : null}
      {!compact && control?.dialog ? (
        <View className="absolute inset-x-3 top-16 gap-3 rounded-xl border border-secondary-border bg-secondary p-4">
          <AppText className="text-sm text-secondary-foreground">{control.dialog.message}</AppText>
          {control.controller === "you" ? (
            <>
              {control.dialog.type === "prompt" ? (
                <TextInput
                  accessibilityLabel={gt`Dialog response`}
                  className="rounded-lg border border-input-border bg-input px-3 py-2 text-foreground"
                  placeholderTextColorClassName="accent-placeholder"
                  selectionColorClassName="accent-focus/32"
                  value={promptText}
                  onChangeText={setPromptText}
                />
              ) : null}
              {control.dialog.type === "auth" ? (
                <>
                  <TextInput
                    accessibilityLabel={gt`Username`}
                    autoCapitalize="none"
                    autoCorrect={false}
                    className="min-h-[48px] rounded-lg border border-input-border bg-input px-3 py-2 text-foreground android:min-h-[50px]"
                    placeholder={gt`Username`}
                    placeholderTextColorClassName="accent-placeholder"
                    selectionColorClassName="accent-focus/32"
                    value={promptText}
                    onChangeText={setPromptText}
                  />
                  <TextInput
                    accessibilityLabel={gt`Password`}
                    autoCapitalize="none"
                    autoCorrect={false}
                    secureTextEntry
                    className="min-h-[48px] rounded-lg border border-input-border bg-input px-3 py-2 text-foreground android:min-h-[50px]"
                    placeholder={gt`Password`}
                    placeholderTextColorClassName="accent-placeholder"
                    selectionColorClassName="accent-focus/32"
                    value={password}
                    onChangeText={setPassword}
                  />
                </>
              ) : null}
              <View className="flex-row justify-end gap-3">
                <Button
                  label={gt({ context: "rejects a page dialog" })`Dismiss`}
                  tone="text"
                  onPress={() =>
                    command({
                      type: "dialog",
                      dialogId: control.dialog?.dialogId,
                      accept: false,
                      authChallengeId: control.dialog?.authChallengeId,
                    })
                  }
                />
                <Button
                  label={gt({ context: "accepts a page dialog" })`Accept`}
                  tone="secondary"
                  onPress={() =>
                    command({
                      type: "dialog",
                      dialogId: control.dialog?.dialogId,
                      accept: true,
                      ...(control.dialog?.type === "prompt" ? { promptText } : {}),
                      ...(control.dialog?.type === "auth"
                        ? {
                            authChallengeId: control.dialog.authChallengeId,
                            username: promptText,
                            password,
                          }
                        : {}),
                    })
                  }
                />
              </View>
            </>
          ) : (
            <AppText className="text-xs text-foreground-muted">
              {gt`Take control to respond.`}
            </AppText>
          )}
        </View>
      ) : null}
      {status !== "streaming" ? (
        <View
          className="absolute inset-0 items-center justify-center gap-4 px-6"
          style={{ backgroundColor: background }}
        >
          {status === "connecting" ? <AppActivityIndicator colorClassName="accent-icon" /> : null}
          {compact ? null : (
            <AppText
              accessibilityLiveRegion="polite"
              className="text-center text-sm text-foreground-muted"
            >
              {status === "error"
                ? error
                : desktop
                  ? gt`Connecting to desktop...`
                  : gt`Connecting to browser...`}
            </AppText>
          )}
          {status === "error" && hostSetup && !compact ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Copy ${{ command: hostSetup.command }}`}
              className="w-full flex-row items-center gap-2 rounded-xl border border-secondary-border bg-secondary px-4 py-3"
              onPress={() => copyTextWithHaptic(hostSetup.command, { target: "setup command" })}
            >
              <AppText selectable className="flex-1 font-mono text-sm text-secondary-foreground">
                {hostSetup.command}
              </AppText>
              <AppText className="text-xs text-foreground-muted">
                {gt({ context: "verb" })`Copy`}
              </AppText>
            </Pressable>
          ) : null}
          {status === "error" && !gone && !compact ? (
            <View className="items-center">
              <Button
                label={hostSetup ? gt`Try again` : gt`Reconnect`}
                tone="secondary"
                onPress={onRetry}
              />
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
