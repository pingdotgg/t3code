import {
  previewStreamControlLabel,
  previewStreamHostSetupMessage,
  type PreviewStreamControl,
  type PreviewStreamDownload,
  type PreviewStreamFileChooser,
  type PreviewStreamInput,
} from "@t3tools/client-runtime/preview/server-browser-stream";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PreviewStreamHostSetup } from "@t3tools/contracts/preview";
import { msg } from "gt-i18n";
import {
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type Ref,
} from "react";
import { Text, View } from "nitro-ui-renderer";

import { m, m as resolveNow, useMessages } from "../../i18n/messages.ts";
import { copyText, t3Platform } from "../../platform/native.ts";
import { usePreviewStreamAccess } from "../../state/preview.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Button } from "../../ui/Button.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import {
  chooseOption,
  impactHaptic,
  prompt,
  promptSecrets,
  shareUrl,
  showAlert,
} from "../../ui/uikit.ts";
import { type RunScript, WebView } from "../../ui/WebView.tsx";
import previewStreamScript from "./previewStream.generated.ts";
import {
  previewStreamDocument,
  previewStreamMessage,
  type PreviewStreamConfiguration,
  type PreviewStreamSource,
} from "./previewStreamDocument.ts";
import { previewPromptText } from "./previewPromptText.ts";

// apps/mobile's PreviewStreamWebView: the server browser tab's frames, or the host's own desktop,
// drawn by preview-stream.browser.ts in a WebView, with its control, dialogs and menus in native UI.

export interface PreviewStreamRef {
  readonly command: (input: PreviewStreamInput) => void;
  readonly paste: () => void;
  readonly togglePictureInPicture: () => void;
}

export interface PreviewPictureInPictureState {
  readonly supported: boolean;
  readonly active: boolean;
}

type StreamBridge = {
  readonly ref?: Ref<PreviewStreamRef>;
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

type StreamProps = StreamBridge &
  PreviewStreamSource & {
    readonly environmentId: EnvironmentId;
    readonly interactive: boolean;
    readonly background: string;
    readonly paused?: boolean;
  };

const MAX_REFUSALS = 3;

// The page's file input. Picking files to upload is not ported yet, so the page hears a cancel.
async function answerFileChooser(chooser: PreviewStreamFileChooser) {
  await showAlert(
    chooser.multiple ? m(msg("The page asks for files.")) : m(msg("The page asks for a file.")),
    m(msg("Choosing files for a page is not available in this app yet.")),
    [{ title: m(msg("Cancel")), style: "cancel" }],
  );
  const response = await fetch(chooser.uploadUrl, {
    method: "POST",
    body: new FormData(),
    credentials: chooser.credentials ? "include" : "omit",
  }).catch(() => null);
  if (response !== null && !response.ok) {
    void showAlert(m(msg("Could not send the files to the page")), await response.text());
  }
}

async function offerDownload(download: PreviewStreamDownload) {
  const index = await showAlert(m(msg`Downloaded ${{ fileName: download.fileName }}`), "", [
    { title: m(msg("Not now")), style: "cancel" },
    { title: m(msg("Save or share")) },
  ]);
  if (index === 1) shareUrl(download.url);
}

export function PreviewStream(props: StreamProps) {
  const { access, error, refresh, retryAfter } = usePreviewStreamAccess(
    props.environmentId,
    props.desktop === true,
  );
  const theme = useTheme();
  const m = useMessages();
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
      layout={{
        flex: 1,
        alignItems: "center",
        justifyContent: "center",
        gap: 16,
        paddingLeft: props.compact ? 0 : 24,
        paddingRight: props.compact ? 0 : 24,
      }}
      style={{ background: props.background }}
    >
      {props.compact || !error ? <ActivityIndicator /> : null}
      {props.compact ? null : (
        <Text fontSize={14} color={theme.muted} textAlign="center" numberOfLines={0}>
          {error ||
            (props.desktop
              ? m(msg("Connecting to desktop..."))
              : m(msg("Connecting to browser...")))}
        </Text>
      )}
      {!props.compact && error ? (
        <Button label={m(msg("Retry"))} tone="secondary" onPress={refresh} />
      ) : null}
    </View>
  );
}

function AuthorizedPreviewStream(
  props: StreamProps & {
    readonly access: PreviewStreamConfiguration["access"];
    readonly onUnauthorized: () => void;
    readonly onRefused: (delayMs: number) => void;
  },
) {
  const m = useMessages();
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
      page: props.desktop ? m(msg("Remote desktop")) : m(msg("Browser page")),
      pageInput: props.desktop ? m(msg("Remote desktop input")) : m(msg("Browser page input")),
      pictureInPictureNotReady: m(msg("The page has not shown yet. Try again in a moment.")),
      pictureInPictureUnavailable: m(msg("Picture in picture is unavailable.")),
      keyboard: m(msg({ context: "button that shows or hides the on-screen keyboard" })`Keyboard`),
    },
  } satisfies PreviewStreamConfiguration);
  return (
    <PreviewStreamDocumentView
      key={`${attempt}:${configuration}`}
      {...props}
      configuration={configuration}
      onUnauthorizedMessage={() => {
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

function PreviewStreamDocumentView(
  props: StreamBridge & {
    readonly configuration: string;
    readonly desktop?: boolean;
    readonly background: string;
    readonly onUnauthorizedMessage: () => boolean;
    readonly onRetry: () => void;
    readonly onStreaming: () => void;
    readonly onRecoverProcess: () => boolean;
  },
) {
  const { compact, background, pdfUri, onRetry, onRecoverProcess, configuration, ref } = props;
  const desktop = props.desktop === true;
  const theme = useTheme();
  const m = useMessages();
  const run = useRef<RunScript | null>(null);
  const active = useRef(false);
  const failed = useRef(false);
  const bootstrapTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [status, setStatus] = useState<"connecting" | "streaming" | "error">("connecting");
  const [error, setError] = useState<string | null>(null);
  const [gone, setGone] = useState(false);
  const [hostSetup, setHostSetup] = useState<PreviewStreamHostSetup | null>(null);
  const [control, setControl] = useState<PreviewStreamControl | null>(null);
  const dialogRef = useRef<PreviewStreamControl["dialog"]>(null);
  const promptDraft = useRef("");
  const handlers = useRef(props);
  useLayoutEffect(() => {
    handlers.current = props;
  });
  // The calls run synchronously in the page, so picture in picture keeps the tap's activation.
  const command = (input: PreviewStreamInput) =>
    run.current?.(`window.T3PreviewStream?.command(${JSON.stringify(input)});`);
  // Reads here rather than in the screen: a tab switch during the iOS paste prompt unmounts
  // this view, so the text can never type into another tab.
  const paste = () =>
    void t3Platform()
      .pastedText()
      .then(
        (text) => {
          if (text && active.current) command({ type: "text", text });
        },
        () => void showAlert(m(msg("Could not read the clipboard")), ""),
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
    run.current?.("window.T3PreviewStream?.stop();");
    handlers.current.onStreamingChange?.(false);
    setControl(null);
    handlers.current.onControl?.(null);
    setError(message);
    setStatus("error");
    handlers.current.onFailed?.(message);
  };
  // The desktop's own page says how to try again, so its viewer failures share one message.
  const viewerFailure = (browser: string) =>
    desktop ? resolveNow(msg("The desktop viewer stopped. Reconnect to try again.")) : browser;
  const failRef = useRef(fail);
  useLayoutEffect(() => {
    failRef.current = fail;
  });
  // The stream lives exactly as long as this view.
  useLayoutEffect(() => {
    active.current = true;
    bootstrapTimer.current = setTimeout(
      () =>
        failRef.current(
          desktop
            ? resolveNow(msg("The desktop viewer stopped. Reconnect to try again."))
            : resolveNow(msg("Browser viewer could not start. Reconnect to try again.")),
        ),
      15_000,
    );
    return () => {
      if (bootstrapTimer.current !== null) clearTimeout(bootstrapTimer.current);
      bootstrapTimer.current = null;
      active.current = false;
      run.current?.("window.T3PreviewStream?.stop();");
      handlers.current.onStreamingChange?.(false);
      handlers.current.onControl?.(null);
    };
    // A view shows one source for its whole life, so this still runs once.
  }, [desktop]);
  const [source] = useState(() => ({
    html: previewStreamDocument(
      configuration,
      previewStreamScript,
      viewerFailure(m(msg("Browser viewer stopped unexpectedly."))),
    ),
  }));
  useImperativeHandle(ref, () => ({
    command,
    paste,
    togglePictureInPicture: () => run.current?.("window.T3PreviewStream?.pictureInPicture();"),
  }));
  const processTerminated = () => {
    if (!active.current || failed.current) return;
    // A recreated viewer would connect again, and could take the desktop back from another device.
    if (desktop || !onRecoverProcess())
      fail(viewerFailure(m(msg("Browser viewer stopped. Reconnect to try again."))));
  };
  // A page dialog the user controls opens as a native alert; answering it updates control.
  const shownDialog = useRef<string | null>(null);
  const answerDialog = async (dialog: NonNullable<PreviewStreamControl["dialog"]>) => {
    const { dialogId, authChallengeId } = dialog;
    const dismiss = () => command({ type: "dialog", dialogId, accept: false, authChallengeId });
    if (dialog.type === "prompt") {
      const text = await prompt({
        title: dialog.message,
        initialValue: promptDraft.current,
        confirmText: m(msg({ context: "accepts a page dialog" })`Accept`),
      });
      if (text === undefined) dismiss();
      else command({ type: "dialog", dialogId, accept: true, promptText: text });
      return;
    }
    if (dialog.type === "auth") {
      const values = await promptSecrets({
        title: dialog.message,
        message: "",
        fields: [
          { label: m(msg("Username")), placeholder: m(msg("Username")), secure: false },
          { label: m(msg("Password")), placeholder: m(msg("Password")), secure: true },
        ],
        confirmText: m(msg({ context: "accepts a page dialog" })`Accept`),
      });
      if (values === undefined) dismiss();
      else
        command({
          type: "dialog",
          dialogId,
          accept: true,
          authChallengeId,
          username: values[0] ?? "",
          password: values[1] ?? "",
        });
      return;
    }
    const index = await showAlert(dialog.message, "", [
      { title: m(msg({ context: "rejects a page dialog" })`Dismiss`), style: "cancel" },
      { title: m(msg({ context: "accepts a page dialog" })`Accept`) },
    ]);
    if (index === 1) command({ type: "dialog", dialogId, accept: true });
    else dismiss();
  };
  const openDialog = useEffectEvent(answerDialog);

  useEffect(() => {
    // The alert stays up while disconnected.
    if (control === null) return;
    const dialog = control.controller === "you" && !compact ? control.dialog : null;
    const shown = dialog && (dialog.dialogId ?? dialog.message);
    if (shown === shownDialog.current) return;
    shownDialog.current = shown;
    if (dialog === null) return;
    // Android drops the alert unanswered on rotation, so taking control again must ask again.
    void openDialog(dialog).finally(() => {
      if (shownDialog.current === shown) shownDialog.current = null;
    });
    // Not on every render: an answered dialog stays in `control` until the server replies.
  }, [control, compact]);

  const onMessage = (data: string) => {
    if (!active.current || failed.current) return;
    const message = previewStreamMessage(data);
    if (message === null) return;
    const current = handlers.current;
    switch (message.type) {
      case "control": {
        setControl(message);
        const previousDialog = dialogRef.current;
        dialogRef.current = message.dialog;
        promptDraft.current = previewPromptText(
          previousDialog,
          message.dialog,
          promptDraft.current,
        );
        current.onControl?.(message);
        return;
      }
      case "unauthorized":
        if (!current.onUnauthorizedMessage()) {
          fail(
            desktop
              ? m(msg("This session can't open the desktop stream."))
              : m(msg("This session can't open the browser stream. Reconnect to try again.")),
          );
        }
        return;
      case "ended":
        fail(
          message.reason === "superseded"
            ? m(msg("Another device connected to this desktop, so this one disconnected."))
            : m(msg("The connection to this desktop was lost.")),
        );
        return;
      case "hold":
        impactHaptic();
        return;
      case "gone":
        setGone(true);
        fail(m(msg("This tab was closed.")));
        current.onGone?.();
        return;
      case "hostSetup":
        setHostSetup({ need: message.need, command: message.command });
        fail(previewStreamHostSetupMessage(message, m));
        return;
      case "viewport":
        current.onViewport?.(message);
        return;
      case "scroll":
        current.onScrollDirection?.(message.direction);
        return;
      case "clipboard":
        copyText(message.text);
        return;
      case "download":
        void offerDownload(message);
        return;
      case "fileChooser":
        if (message.chooser !== null && !compact) void answerFileChooser(message.chooser);
        return;
      case "selectMenu": {
        const menu = message.menu;
        if (menu === null || compact) return;
        void chooseOption(
          m(msg("Choose an option")),
          menu.options.map((option, index) => ({
            title: option.label,
            selected: index === menu.selectedIndex,
          })),
        ).then((index) => {
          const option = menu.options[index];
          if (option !== undefined && !option.disabled)
            command({ type: "selectMenu", id: menu.id, index });
        });
        return;
      }
      case "pictureInPicture":
        current.onPictureInPicture?.(message, message.detail);
        return;
      case "status":
        if (message.status !== "connecting") clearBootstrapTimer();
        if (message.status === "error") {
          fail(
            message.detail ??
              (desktop ? m(msg("Desktop stream failed.")) : m(msg("Browser stream failed."))),
          );
          return;
        }
        setStatus(message.status);
        if (message.status === "connecting") {
          // Dialogs may have closed and reopened while this viewer was disconnected.
          dialogRef.current = null;
          setControl(null);
          current.onControl?.(null);
        }
        current.onStreamingChange?.(message.status === "streaming");
        if (message.status === "streaming") current.onStreaming();
    }
  };

  return (
    <View layout={{ flex: 1 }} style={{ background }}>
      {/* With control, the bar's menu offers releasing it, so the row would only take space. */}
      {!compact && control?.controller !== "you" ? (
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            paddingLeft: 12,
            paddingRight: 12,
            paddingTop: 8,
            paddingBottom: 8,
          }}
        >
          <Text fontSize={12} color={theme.muted} layout={{ flexShrink: 1 }}>
            {previewStreamControlLabel(control, m)}
          </Text>
          {control?.canOperate ? (
            <Button
              label={m(msg("Take control"))}
              tone="secondary"
              compact
              disabled={control.controller === "another-viewer"}
              onPress={() => command({ type: "takeControl" })}
            />
          ) : null}
        </View>
      ) : null}
      <View layout={{ flex: 1 }}>
        <WebView
          source={source}
          allowedURLs={["about:blank"]}
          layout={{ flex: 1 }}
          nested
          scrollEnabled={false}
          mediaPlaybackRequiresUserAction={false}
          onAttach={(_post, runScript) => {
            run.current = runScript;
            return () => {
              if (run.current === runScript) run.current = null;
            };
          }}
          onMessage={onMessage}
          onLoadError={() =>
            fail(viewerFailure(m(msg("Browser viewer could not load. Reconnect to try again."))))
          }
          onTerminate={processTerminated}
        />
        {pdfUri ? (
          <View layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}>
            <WebView key={pdfUri} source={{ url: pdfUri }} layout={{ flex: 1 }} />
          </View>
        ) : null}
      </View>
      {status !== "streaming" ? (
        <View
          layout={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            alignItems: "center",
            justifyContent: "center",
            gap: 16,
            paddingLeft: 24,
            paddingRight: 24,
          }}
          style={{ background }}
        >
          {status === "connecting" ? <ActivityIndicator /> : null}
          {compact ? null : (
            <Text fontSize={14} color={theme.muted} textAlign="center" numberOfLines={0}>
              {status === "error"
                ? (error ?? "")
                : desktop
                  ? m(msg("Connecting to desktop..."))
                  : m(msg("Connecting to browser..."))}
            </Text>
          )}
          {status === "error" && hostSetup && !compact ? (
            <Pressable
              onPress={() => copyText(hostSetup.command)}
              layout={{
                alignSelf: "stretch",
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
                paddingLeft: 16,
                paddingRight: 16,
                paddingTop: 12,
                paddingBottom: 12,
              }}
              style={{ background: theme.secondaryFill, cornerRadius: 12 }}
            >
              <Text
                fontSize={14}
                color={theme.secondaryFillForeground}
                numberOfLines={0}
                layout={{ flex: 1 }}
              >
                {hostSetup.command}
              </Text>
              <Text fontSize={12} color={theme.muted}>
                {m(msg({ context: "verb" })`Copy`)}
              </Text>
            </Pressable>
          ) : null}
          {status === "error" && !gone && !compact ? (
            <Button
              label={hostSetup ? m(msg("Try again")) : m(msg("Reconnect"))}
              tone="secondary"
              onPress={onRetry}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
