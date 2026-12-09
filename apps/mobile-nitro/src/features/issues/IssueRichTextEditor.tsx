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
import { ISSUE_HTML_BODY_MAX_LENGTH, type IssueCommentAudience } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useTheme } from "../../ui/theme.ts";
import { WebView, type RunScript } from "../../ui/WebView.tsx";

export function IssueRichTextEditor({
  initialHtml,
  revision,
  label,
  placeholder = "",
  disabled,
  readOnly = false,
  audience,
  autofocus = false,
  compact = false,
  editorRef,
  onChange,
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
  readonly compact?: boolean;
  readonly editorRef: Ref<IssueRichTextEditorHandle>;
  readonly onChange: (draft: IssueRichTextDraft | null) => void;
  readonly onSubmit: (
    draft: IssueRichTextDraft,
    revision: string | undefined,
    submission: IssueRichTextSubmission,
  ) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const colors = {
    text: theme.foreground,
    muted: theme.muted,
    line: theme.separator,
    card: theme.groupedCard,
  };
  const runScript = useRef<RunScript | null>(null);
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
    formatting: m(msg`Formatting`),
    bold: m(msg`Bold`),
    italic: m(msg`Italic`),
    strike: m(msg`Strikethrough`),
    bullets: m(msg`Bulleted list`),
    numbering: m(msg`Numbered list`),
    table: m(msg`Insert table`),
    expand: m(msg`Insert expand block`),
    details: m(msg`Details`),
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
      compact,
    );
  const [{ source, generation }, setPage] = useState(() => ({
    source: editorSource(undefined, autofocus),
    generation: 0,
  }));
  const updateSettings = issueWebEditorSettingsScript(colors, editingState, labels);
  useEffect(() => {
    runScript.current?.(updateSettings);
  }, [updateSettings]);

  const restart = () => {
    const current = editor.current;
    if (generation !== current.generation) return;
    current.ready = false;
    current.generation += 1;
    if (current.exceededBackup) setPartialDraft(true);
    onChange(null);
    setPage({ source: editorSource(current.html, false), generation: current.generation });
  };

  const clearDraft = (html: string) =>
    runScript.current?.(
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
      runScript.current?.(`window.t3IssueEditor?.insert(${issueWebViewLiteral(text)}); true;`),
    submit: (audience) => {
      if (!editor.current.ready || editor.current.clearHtml !== undefined) return;
      runScript.current?.(
        `window.t3IssueEditor?.submit(${issueWebViewLiteral(audience ?? null)}, true); true;`,
      );
    },
  }));

  return (
    <View>
      <WebView
        key={generation}
        source={source}
        allowedURLs={["about:blank"]}
        ephemeral
        nested
        scrollEnabled={false}
        onAttach={(_post, run) => {
          runScript.current = run;
          return () => {
            if (runScript.current === run) runScript.current = null;
          };
        }}
        onLoadEnd={() => {
          if (generation === editor.current.generation) runScript.current?.(updateSettings);
        }}
        onTerminate={restart}
        layout={{ height }}
        onMessage={(data) => {
          const current = editor.current;
          if (generation !== current.generation) return;
          let message: unknown;
          try {
            message = JSON.parse(data);
          } catch {
            return;
          }
          if (typeof message !== "object" || message === null || !("kind" in message)) return;
          if (
            message.kind === "height" &&
            "height" in message &&
            typeof message.height === "number" &&
            Number.isFinite(message.height)
          ) {
            setHeight(Math.min(450, Math.max(92, Math.ceil(message.height))));
          } else if (
            (message.kind === "change" || message.kind === "submit") &&
            "html" in message &&
            typeof message.html === "string" &&
            message.html.length <= ISSUE_HTML_BODY_MAX_LENGTH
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
            const html =
              "html" in message &&
              typeof message.html === "string" &&
              message.html.length <= ISSUE_HTML_BODY_MAX_LENGTH
                ? message.html
                : undefined;
            current.exceededBackup = html === undefined;
            if (html !== undefined) current.html = html;
            setTooLong(true);
            onChange(null);
          }
        }}
      />
      {partialDraft ? (
        <Text fontSize={13} color={theme.danger} numberOfLines={0} layout={{ padding: 6 }}>
          {m(msg`The editor recovered an earlier draft. Some of your changes may be missing.`)}
        </Text>
      ) : null}
      {tooLong ? (
        <Text fontSize={13} color={theme.danger} numberOfLines={0} layout={{ padding: 6 }}>
          {m(msg`This text is too long. Shorten it to continue.`)}
        </Text>
      ) : null}
    </View>
  );
}
