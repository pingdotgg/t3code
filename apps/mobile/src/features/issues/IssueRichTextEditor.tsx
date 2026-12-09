import { sanitizeIssueEditorHtml } from "@t3tools/client-runtime/issue-editor";
import {
  issueWebEditorLabels,
  issueWebEditorSettingsScript,
  issueWebEditorSource,
  issueWebViewLiteral,
  type IssueRichTextDraft,
  type IssueRichTextEditorHandle,
  type IssueRichTextSubmission,
} from "@t3tools/client-runtime/issue-editor-web-view";
import type { IssueCommentAudience } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import { View } from "react-native";
import { WebView } from "react-native-webview";

import { AppText as Text } from "../../components/ui/AppText";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";

export type { IssueRichTextEditorHandle } from "@t3tools/client-runtime/issue-editor-web-view";

export function IssueRichTextEditor({
  initialHtml,
  revision,
  label,
  placeholder = "",
  disabled,
  readOnly = false,
  audience,
  autofocus = false,
  editorRef,
  onChange,
  onFocusChange,
  onSubmit,
}: {
  readonly initialHtml: string;
  readonly revision?: string | undefined;
  readonly label: string;
  readonly placeholder?: string;
  readonly disabled: boolean;
  readonly readOnly?: boolean;
  readonly audience?: IssueCommentAudience | undefined;
  readonly autofocus?: boolean;
  readonly editorRef?: Ref<IssueRichTextEditorHandle>;
  readonly onChange: (draft: IssueRichTextDraft | null) => void;
  readonly onFocusChange?: (focused: boolean) => void;
  readonly onSubmit: (
    draft: IssueRichTextDraft,
    revision: string | undefined,
    submission: IssueRichTextSubmission,
  ) => void;
}) {
  const gt = useGT();
  const { themeVariables } = useAppearancePreferences();
  const colors = {
    text: themeVariables["--color-foreground"],
    muted: themeVariables["--color-foreground-muted"],
    line: themeVariables["--color-separator"],
    card: themeVariables["--color-grouped-card"],
  };
  const webView = useRef<WebView<object>>(null);
  const editor = useRef({
    generation: 0,
    ready: false,
    html: undefined as string | undefined,
    clearHtml: undefined as string | undefined,
    exceededBackup: false,
  });
  const [height, setHeight] = useState(96);
  const [tooLong, setTooLong] = useState(false);
  const [partialDraft, setPartialDraft] = useState(false);
  const editingState = { disabled, readOnly, audience };
  const labels = issueWebEditorLabels(label, placeholder, {
    formatting: gt`Formatting`,
    bold: gt`Bold`,
    italic: gt`Italic`,
    strike: gt`Strikethrough`,
    bullets: gt`Bulleted list`,
    numbering: gt`Numbered list`,
    table: gt`Insert table`,
    expand: gt`Insert expand block`,
    details: gt`Details`,
  });
  const [{ seedHtml, seedRevision }] = useState(() => ({
    seedHtml: sanitizeIssueEditorHtml(initialHtml),
    seedRevision: revision,
  }));
  const editorSource = (draftHtml: string | undefined, focus: boolean) =>
    issueWebEditorSource(
      { html: seedHtml, requireChange: seedRevision !== undefined },
      draftHtml,
      focus,
      colors,
      editingState,
      labels,
    );
  const [{ source, generation }, setPage] = useState(() => ({
    source: editorSource(undefined, autofocus),
    generation: 0,
  }));
  const updateSettings = issueWebEditorSettingsScript(colors, editingState, labels);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs settings into the mounted WebView without replacing the draft or selection
  useEffect(() => {
    webView.current?.injectJavaScript(updateSettings);
  }, [updateSettings]);

  const restart = () => {
    const current = editor.current;
    if (generation !== current.generation) return;
    current.ready = false;
    current.generation += 1;
    if (current.exceededBackup) setPartialDraft(true);
    onChange(null);
    onFocusChange?.(false);
    setPage({ source: editorSource(current.html, false), generation: current.generation });
  };

  const clearDraft = (html: string) =>
    webView.current?.injectJavaScript(
      `window.t3IssueEditor?.clearIfUnchanged(${issueWebViewLiteral(html)}); true;`,
    );

  useImperativeHandle(editorRef, () => ({
    clearIfUnchanged: (html) => {
      const current = editor.current;
      if (current.html === html) {
        current.html = "";
        current.clearHtml = html;
        setPartialDraft(false);
        onChange(null);
      }
      if (current.ready) clearDraft(html);
    },
    insert: (text) =>
      webView.current?.injectJavaScript(
        `window.t3IssueEditor?.insert(${issueWebViewLiteral(text)}); true;`,
      ),
    submit: (audience) => {
      if (!editor.current.ready || editor.current.clearHtml !== undefined) return;
      webView.current?.injectJavaScript(
        `window.t3IssueEditor?.submit(${issueWebViewLiteral(audience ?? null)}, true); true;`,
      );
    },
  }));

  return (
    <View>
      <View style={{ height }}>
        <WebView
          key={generation}
          ref={webView}
          source={source}
          originWhitelist={["*"]}
          onShouldStartLoadWithRequest={({ url }) => url === "about:blank"}
          onLoad={() => {
            if (generation === editor.current.generation) {
              webView.current?.injectJavaScript(updateSettings);
            }
          }}
          onContentProcessDidTerminate={restart}
          onRenderProcessGone={restart}
          onMessage={({ nativeEvent }) => {
            const current = editor.current;
            if (generation !== current.generation) return;
            const message: unknown = JSON.parse(nativeEvent.data);
            if (typeof message !== "object" || message === null || !("kind" in message)) return;
            if (
              message.kind === "height" &&
              "height" in message &&
              typeof message.height === "number"
            ) {
              setHeight(Math.min(450, Math.max(92, Math.ceil(message.height))));
            } else if (
              (message.kind === "change" || message.kind === "submit") &&
              "html" in message &&
              typeof message.html === "string"
            ) {
              const firstReport = !current.ready;
              current.ready = true;
              if (message.html === current.clearHtml) {
                if (firstReport) clearDraft(message.html);
                return;
              }
              current.clearHtml = undefined;
              current.html = message.html;
              current.exceededBackup = false;
              const draft = {
                html: message.html,
                empty: "empty" in message && message.empty === true,
                changed: "changed" in message && message.changed === true,
              };
              setTooLong(false);
              onChange(draft);
              if (message.kind === "submit" && !firstReport) {
                onSubmit(draft, seedRevision, {
                  audience:
                    "audience" in message &&
                    (message.audience === "internal" || message.audience === "public")
                      ? message.audience
                      : undefined,
                  fromButton: "fromButton" in message && message.fromButton === true,
                });
              }
            } else if (message.kind === "tooLong") {
              current.ready = true;
              current.clearHtml = undefined;
              current.exceededBackup = !("html" in message && typeof message.html === "string");
              if ("html" in message && typeof message.html === "string") {
                current.html = message.html;
              }
              setTooLong(true);
              onChange(null);
            } else if (message.kind === "focus" && "focused" in message) {
              onFocusChange?.(message.focused === true);
            }
          }}
          keyboardDisplayRequiresUserAction={!autofocus}
          setSupportMultipleWindows={false}
          scrollEnabled={false}
          contentInsetAdjustmentBehavior="never"
          automaticallyAdjustContentInsets={false}
          style={{ flex: 1, backgroundColor: "transparent" }}
        />
      </View>
      {partialDraft ? (
        <Text accessibilityRole="alert" className="px-2 pt-1 text-sm text-danger-foreground">
          {gt`The editor recovered an earlier draft. Some of your changes may be missing.`}
        </Text>
      ) : null}
      {tooLong ? (
        <Text accessibilityRole="alert" className="px-2 pt-1 text-sm text-danger-foreground">
          {gt`This text is too long. Shorten it to continue.`}
        </Text>
      ) : null}
    </View>
  );
}
