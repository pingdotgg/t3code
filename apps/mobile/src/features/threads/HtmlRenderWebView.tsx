import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { useNavigation } from "@react-navigation/native";
import { CommandId, type EnvironmentId, MessageId, type ThreadId } from "@t3tools/contracts";
import { htmlRenderResultMessage } from "@t3tools/shared/composerContextReferences";
import {
  HTML_RENDER_NATIVE_OPEN_IMAGE_SCRIPT,
  htmlRenderError,
  htmlRenderFileName,
  htmlRenderFrameHeight,
  htmlRenderResult,
  htmlRenderSubmitStateMessage,
  htmlRenderThemeFragment,
  htmlRenderThemeMessage,
  readHtmlRenderImageRequest,
  readHtmlRenderSubmitRequest,
  type HtmlRenderReference,
  type HtmlRenderTheme,
} from "@t3tools/shared/htmlRender";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Platform, Pressable, View, type ColorValue } from "react-native";
import { WebView, type WebViewMessageEvent } from "react-native-webview";

import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import type { MessageResolver } from "../../i18n/messages";
import { uuidv4 } from "../../lib/uuid";
import { enqueueThreadOutboxMessage } from "../../state/thread-outbox";
import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { AppText as Text } from "../../components/ui/AppText";
import { mobileHtmlRenderTheme } from "../../lib/htmlRenderTheme";
import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import { useAssetUrlState, useRefreshAssetUrl } from "../../state/assets";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { webViewDecelerationRate } from "../../lib/webViewDecelerationRate";

const ROW_BOTTOM_MARGIN = 8;
const ACTION_ROW_HEIGHT = 32;
const FULL_SCREEN_GUTTER = 16;

export function htmlRenderRowHeight(frameHeight: number) {
  return ACTION_ROW_HEIGHT + frameHeight + ROW_BOTTOM_MARGIN;
}

export function useHtmlRenderTheme() {
  const { themeId, themeAppearance, themeVariables, systemColorsActive } =
    useAppearancePreferences();
  return mobileHtmlRenderTheme({
    themeId,
    appearance: themeAppearance,
    variables: themeVariables,
    systemColors: systemColorsActive,
    platform: Platform.OS,
  });
}

// The page is the WebView's top document, so the host speaks to it through its own window.
function postToPage(view: WebView<object> | null, message: unknown) {
  view?.injectJavaScript(`window.postMessage(${JSON.stringify(message)}, "*"); true;`);
}

function postTheme(view: WebView<object> | null, theme: HtmlRenderTheme) {
  postToPage(view, htmlRenderThemeMessage(theme));
}

/** Where `t3.submit` sends a page's answer: its thread, once. */
interface HtmlRenderAnswerTarget {
  readonly sent: boolean;
  readonly send?: ((value: unknown, summary: string) => Promise<void>) | undefined;
}

// A WebView cannot prove the tap came from the reader, so each answer is confirmed natively.
const confirmAnswer = (m: MessageResolver, title: string, summary: string) =>
  new Promise<boolean>((resolve) => {
    Dialog.alert(
      m(msg`Send your answer from ${{ title }}?`),
      summary,
      [
        { text: m(msg("Cancel")), style: "cancel", onPress: () => resolve(false) },
        {
          text: m(msg({ context: "verb, sends the message" })`Send`),
          onPress: () => resolve(true),
        },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });

const OVERFLOW_MESSAGE_TYPE = "t3-html-render-overflow";

const OVERFLOW_SCRIPT = `(function(){var last;function report(){var d=document.documentElement,b=document.body;var x=Math.max(d.scrollWidth,b?b.scrollWidth:0)>window.innerWidth+1,y=Math.max(d.scrollHeight,b?b.scrollHeight:0)>window.innerHeight+1,o=x+","+y;if(o===last)return;last=o;window.ReactNativeWebView.postMessage(JSON.stringify({type:${JSON.stringify(OVERFLOW_MESSAGE_TYPE)},x:x,y:y}));}report();if(window.ResizeObserver){var r=new ResizeObserver(report);r.observe(document.documentElement);if(document.body)r.observe(document.body);}window.addEventListener("resize",report);})();true;`;

type Overflow = { readonly x: boolean; readonly y: boolean };

const NO_OVERFLOW: Overflow = { x: false, y: false };

function readOverflowMessage(message: unknown): Overflow | null {
  return typeof message === "object" &&
    message !== null &&
    "type" in message &&
    message.type === OVERFLOW_MESSAGE_TYPE &&
    "x" in message &&
    typeof message.x === "boolean" &&
    "y" in message &&
    typeof message.y === "boolean"
    ? { x: message.x, y: message.y }
    : null;
}

function parseMessage(data: string): unknown {
  try {
    return JSON.parse(data);
  } catch {
    return null;
  }
}

function imagePreviewSource(message: unknown): FilePreviewSource | null {
  const request = readHtmlRenderImageRequest(message);
  if (request === undefined) return null;
  const gallery = request.images.map((image) => ({
    kind: "image" as const,
    uri: image.src,
    name: image.name,
  }));
  const selected = gallery[request.index];
  return selected ? { ...selected, gallery } : null;
}

const withoutFragment = (url: string) => url.split("#", 1)[0];

export function HtmlRenderWebView(props: {
  readonly uri: string;
  readonly title: string;
  readonly nested: boolean;
  readonly onLoadError?: () => void;
  /** Unset where the page has no thread to answer, such as the full-screen viewer. */
  readonly answer?: HtmlRenderAnswerTarget | undefined;
}) {
  const gt = useGT();
  const theme = useHtmlRenderTheme();
  const openLink = useOpenPullRequest();
  const [initialTheme] = useState(theme);
  const [generation, setGeneration] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [overflow, setOverflow] = useState(NO_OVERFLOW);
  const [preview, setPreview] = useState<FilePreviewSource | null>(null);
  const webView = useRef<WebView<object>>(null);
  const crashes = useRef(0);
  const shownTheme = useRef<HtmlRenderTheme | null>(null);
  const source = { uri: props.uri + htmlRenderThemeFragment(initialTheme) };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- posts theme changes into the already loaded WebView
  useEffect(() => {
    if (shownTheme.current === null || shownTheme.current === theme) return;
    shownTheme.current = theme;
    postTheme(webView.current, theme);
  }, [theme]);
  const messages = useMessages();
  const answerAvailable = props.answer?.send !== undefined;
  const answerSent = props.answer?.sent === true;
  const postSubmitState = () =>
    postToPage(
      webView.current,
      htmlRenderSubmitStateMessage({ available: answerAvailable, sent: answerSent }),
    );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the loaded page whether it can send, and whether any client already sent
  useEffect(postSubmitState, [answerAvailable, answerSent]);
  const sending = useRef(false);
  const submit = async (request: NonNullable<ReturnType<typeof readHtmlRenderSubmitRequest>>) => {
    const reply = (error?: string) =>
      postToPage(
        webView.current,
        error === undefined ? htmlRenderResult(request.id) : htmlRenderError(request.id, error),
      );
    const answer = props.answer;
    if ("error" in request) return reply(request.error);
    if (answer?.sent) return reply(gt`This page's answer was already sent.`);
    const send = answer?.send;
    if (send === undefined) return reply(gt`Sending is not available here.`);
    if (sending.current) return reply(gt`Already sending.`);
    sending.current = true;
    const error = await confirmAnswer(messages, props.title, request.summary)
      .then((confirmed) =>
        confirmed ? send(request.value, request.summary).then(() => undefined) : gt`Not sent.`,
      )
      .catch((cause: unknown) =>
        cause instanceof Error && cause.message.trim() !== ""
          ? cause.message
          : gt`Could not send the page's answer.`,
      );
    sending.current = false;
    reply(error);
  };
  const restart = () => {
    crashes.current += 1;
    if (crashes.current > 1) {
      props.onLoadError?.();
      return;
    }
    shownTheme.current = null;
    setLoaded(false);
    setOverflow(NO_OVERFLOW);
    setGeneration((value) => value + 1);
  };
  const scrollable = !props.nested || overflow.x || overflow.y;
  return (
    <View
      style={
        props.nested
          ? { flex: 1 }
          : {
              flex: 1,
              paddingHorizontal: FULL_SCREEN_GUTTER,
              backgroundColor: theme.variables["--background"],
            }
      }
    >
      <WebView<object>
        key={generation}
        ref={webView}
        source={source}
        accessibilityLabel={props.title}
        style={{ flex: 1, backgroundColor: "transparent" }}
        allowsInlineMediaPlayback
        contentInsetAdjustmentBehavior={props.nested ? "never" : "automatic"}
        bounces={!props.nested}
        showsVerticalScrollIndicator={!props.nested}
        showsHorizontalScrollIndicator={!props.nested}
        scrollEnabled={scrollable}
        decelerationRate={webViewDecelerationRate}
        // Android's patched WebView always keeps horizontal drags. Only pages
        // with vertical overflow hold vertical drags until they reach an edge.
        nestedScrollEnabled={props.nested && overflow.y}
        overScrollMode={props.nested ? "never" : "always"}
        onShouldStartLoadWithRequest={(request) =>
          request.isTopFrame === false ||
          withoutFragment(request.url) === withoutFragment(props.uri)
        }
        onOpenWindow={(event) => {
          const url = event.nativeEvent.targetUrl;
          if (/^https?:/i.test(url)) void openLink(url);
        }}
        onLoadEnd={() => {
          setLoaded(true);
          shownTheme.current = theme;
          if (theme !== initialTheme) postTheme(webView.current, theme);
          postSubmitState();
        }}
        onError={props.onLoadError}
        onHttpError={props.onLoadError}
        onContentProcessDidTerminate={restart}
        onRenderProcessGone={restart}
        injectedJavaScript={
          props.nested
            ? OVERFLOW_SCRIPT + HTML_RENDER_NATIVE_OPEN_IMAGE_SCRIPT
            : HTML_RENDER_NATIVE_OPEN_IMAGE_SCRIPT
        }
        onMessage={(event: WebViewMessageEvent) => {
          const message = parseMessage(event.nativeEvent.data);
          const submitRequest = readHtmlRenderSubmitRequest(message);
          if (submitRequest !== undefined) {
            void submit(submitRequest);
            return;
          }
          const image = imagePreviewSource(message);
          if (image !== null) {
            setPreview(image);
            return;
          }
          const next = props.nested ? readOverflowMessage(message) : null;
          if (next !== null) setOverflow(next);
        }}
      />
      <FilePreviewModal source={preview} onRequestClose={() => setPreview(null)} />
      {loaded ? null : (
        <View pointerEvents="none" className="absolute inset-0 items-center justify-center">
          <AppActivityIndicator />
        </View>
      )}
    </View>
  );
}

export function ThreadHtmlRender(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly render: HtmlRenderReference;
  readonly frameWidth: number;
  readonly iconColor: ColorValue;
  readonly canOperateThread: boolean;
  /** The summary this page was answered with, from any client. */
  readonly answered?: string | undefined;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const { attachmentId, title } = props.render;
  const height = htmlRenderFrameHeight(props.render, props.frameWidth);
  const fileName = htmlRenderFileName(title);
  const resource = {
    _tag: "attachment" as const,
    attachmentId,
    fileName,
    mimeType: "text/html",
    disposition: "inline" as const,
  };
  const asset = useAssetUrlState(props.environmentId, resource);
  const answer: HtmlRenderAnswerTarget = {
    sent: props.answered !== undefined,
    ...(props.canOperateThread
      ? {
          send: (value: unknown, summary: string) => {
            const { text, record } = htmlRenderResultMessage({
              attachmentId,
              title,
              value,
              summary,
            });
            return enqueueThreadOutboxMessage({
              environmentId: props.environmentId,
              threadId: props.threadId,
              messageId: MessageId.make(uuidv4()),
              commandId: CommandId.make(uuidv4()),
              text,
              context: { version: 1, records: [record] },
              attachments: [],
              dispatchMode: "queue",
              // A refused answer (another device answered first) is not something to edit and resend.
              restoreToDraft: false,
              createdAt: new Date().toISOString(),
            });
          },
        }
      : {}),
  };
  const refresh = useRefreshAssetUrl(props.environmentId, resource);
  // Signed URLs are re-minted periodically; following them would reload the page.
  const [uri, setUri] = useState<string | null>(null);
  if (uri === null && asset._tag === "Success") setUri(asset.url);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const retried = useRef(false);
  const handleLoadError = () => {
    if (retried.current) {
      setFailed(true);
      return;
    }
    retried.current = true;
    void refresh().then((next) => {
      if (next === null) setFailed(true);
      else if (next !== uri) setUri(next);
      else setAttempt((value) => value + 1);
    });
  };

  return (
    <View style={{ marginBottom: ROW_BOTTOM_MARGIN }}>
      <View
        style={{ height: ACTION_ROW_HEIGHT }}
        className="flex-row items-start justify-end gap-2"
      >
        {props.answered !== undefined ? (
          <View className="h-7 min-w-0 flex-1 flex-row items-center gap-1.5 px-1">
            <SymbolView name="checkmark" size={11} tintColor={props.iconColor} type="monochrome" />
            <Text className="min-w-0 shrink text-xs text-foreground-muted" numberOfLines={1}>
              {props.answered === "" ? gt`Sent` : gt`Sent · ${{ summary: props.answered }}`}
            </Text>
          </View>
        ) : null}
        {uri !== null && !failed ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Open ${{ title }}`}
            hitSlop={8}
            className="h-7 w-7 items-center justify-center rounded-full border border-border/60 bg-card/80"
            onPress={() =>
              navigation.navigate("ThreadAttachment", {
                environmentId: String(props.environmentId),
                threadId: String(props.threadId),
                attachmentId,
                name: fileName,
                mimeType: "text/html",
                sizeBytes: "0",
                htmlRender: "1",
              })
            }
          >
            <SymbolView
              name="arrow.up.left.and.arrow.down.right"
              size={12}
              tintColor={props.iconColor}
              type="monochrome"
            />
          </Pressable>
        ) : null}
      </View>
      <View style={{ height }}>
        {uri !== null && !failed ? (
          <HtmlRenderWebView
            key={`${uri}:${attempt}`}
            uri={uri}
            title={title}
            nested
            onLoadError={handleLoadError}
            answer={answer}
          />
        ) : failed || asset._tag === "Failure" ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Reload ${{ title }}`}
            className="flex-1 items-center justify-center"
            onPress={() => {
              retried.current = false;
              setFailed(false);
              if (uri === null) void refresh().then((next) => next !== null && setUri(next));
            }}
          >
            <Text className="text-sm text-foreground-muted">
              <T>Page unavailable</T>
            </Text>
          </Pressable>
        ) : (
          <View className="flex-1 items-center justify-center">
            <AppActivityIndicator />
          </View>
        )}
      </View>
    </View>
  );
}
