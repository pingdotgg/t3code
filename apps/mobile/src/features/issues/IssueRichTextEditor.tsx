import {
  ISSUE_EDITOR_TABLE,
  issueEditorExpand,
  sanitizeIssueEditorHtml,
} from "@t3tools/client-runtime/issue-editor";
import {
  ISSUE_BODY_MAX_LENGTH,
  ISSUE_HTML_BODY_MAX_LENGTH,
  type IssueCommentAudience,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import { View } from "react-native";
import { WebView } from "react-native-webview";

import { AppText as Text } from "../../components/ui/AppText";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";

interface IssueRichTextDraft {
  readonly html: string;
  readonly empty: boolean;
  readonly changed: boolean;
}

interface IssueRichTextSubmission {
  readonly audience: IssueCommentAudience | undefined;
  readonly fromButton: boolean;
}

export interface IssueRichTextEditorHandle {
  clearIfUnchanged: (html: string) => void;
  insert: (text: string) => void;
  submit: (audience?: IssueCommentAudience) => void;
}

const literal = (value: unknown) => JSON.stringify(value).replaceAll("<", "\\u003c");
const EDITOR_SCRIPT = String.raw`
  const field = document.getElementById("editor");
  const toolbar = document.getElementById("toolbar");
  let tools = configuration.tools;
  let disabled = configuration.disabled;
  let readOnly = configuration.readOnly;
  let keyboardAudience = configuration.audience;
  field.innerHTML = configuration.html;
  const initialHtml = field.innerHTML;
  if (configuration.draftHtml !== undefined) field.innerHTML = configuration.draftHtml;
  const send = (event) => window.ReactNativeWebView.postMessage(JSON.stringify(event));
  const tooLong = (html, text) =>
    html.length > configuration.maxHtmlLength || text.length > configuration.maxTextLength;
  const report = (kind = "change", submission) => {
    const html = field.innerHTML;
    const text = field.textContent;
    const changed = html !== initialHtml;
    if (kind === "submit" && configuration.requireChange && !changed) return;
    send(tooLong(html, text)
      ? { kind: "tooLong", html: html.length <= configuration.maxHtmlLength ? html : undefined }
      : { kind, html, empty: !text.trim(), changed, ...submission });
  };
  let selection = null;
  const formats = [];
  const updateFormats = () => {
    formats.forEach(({ command, button }) => {
      button.setAttribute("aria-pressed", String(document.queryCommandState(command)));
    });
  };
  const rememberSelection = () => {
    const current = document.getSelection();
    if (current.rangeCount && field.contains(current.anchorNode)) {
      selection = current.getRangeAt(0).cloneRange();
      updateFormats();
    }
  };
  document.addEventListener("selectionchange", () => {
    if (!readOnly) rememberSelection();
  });
  const rangeText = (range) => {
    const fragment = range.cloneContents();
    fragment.querySelectorAll("br").forEach((br) => br.replaceWith("\n"));
    return fragment.textContent;
  };
  const spaceTranscript = (text, selection) => {
    if (!selection.rangeCount || !selection.isCollapsed || !field.contains(selection.anchorNode)) return text;
    const range = selection.getRangeAt(0);
    const node = range.startContainer;
    const element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
    const block = element.closest("div,p,li,blockquote,pre,th,td,summary,h1,h2,h3,h4,h5,h6");
    const container = block && field.contains(block) ? block : field;
    const before = range.cloneRange();
    const after = range.cloneRange();
    before.setStart(container, 0);
    after.setEnd(container, container.childNodes.length);
    const left = rangeText(before);
    const right = rangeText(after);
    const leading = /^[\p{Script=Latin}\p{N}]/u.test(text)
      && /(?:(?:\p{Script=Latin}|\p{N})\p{M}*|[.!?,:;)\]}'"])$/u.test(left)
      && (!right || /^\s/u.test(right));
    const trailing = /(?:\p{Script=Latin}|\p{N})\p{M}*$/u.test(text)
      && /^[\p{Script=Latin}\p{N}([{'"]/u.test(right)
      && (!left || /\s$/u.test(left));
    return (leading ? " " : "") + text + (trailing ? " " : "");
  };
  const apply = (command, value, dictated = false) => {
    if (disabled || (readOnly && !dictated)) return;
    const restoreSelection = dictated || document.activeElement !== field;
    if (readOnly) field.contentEditable = "true";
    field.focus();
    const current = document.getSelection();
    if (restoreSelection && selection && field.contains(selection.commonAncestorContainer)) {
      current.removeAllRanges();
      current.addRange(selection);
    }
    document.execCommand(command, false, dictated ? spaceTranscript(value, current) : value);
    if (command === "insertHTML") {
      field.querySelectorAll('summary[contenteditable="false"]').forEach((summary) => {
        summary.removeAttribute("contenteditable");
      });
    }
    rememberSelection();
    if (readOnly) field.contentEditable = "false";
    report();
  };
  window.t3IssueEditor = {
    setEditingState: (state) => {
      disabled = state.disabled;
      readOnly = state.readOnly;
      keyboardAudience = state.audience;
      field.contentEditable = !disabled && !readOnly;
      field.setAttribute("aria-disabled", String(disabled));
      field.setAttribute("aria-readonly", String(readOnly));
      toolbar.querySelectorAll("button").forEach((button) => button.disabled = disabled || readOnly);
    },
    insert: (text) => apply("insertText", text, true),
    submit: (audience = keyboardAudience, fromButton = false) => {
      if (field.isContentEditable) report("submit", { audience, fromButton });
    },
    clearIfUnchanged: (submittedHtml) => {
      if (field.innerHTML !== submittedHtml) {
        report();
        return;
      }
      field.replaceChildren();
      selection = null;
      report();
    },
    setColors: (colors) => {
      document.documentElement.style.setProperty("--text", colors.text);
      document.documentElement.style.setProperty("--muted", colors.muted);
      document.documentElement.style.setProperty("--line", colors.line);
      document.documentElement.style.setProperty("--card", colors.card);
    },
    setLabels: (labels) => {
      field.setAttribute("aria-label", labels.label);
      field.dataset.placeholder = labels.placeholder;
      toolbar.setAttribute("aria-label", labels.formatting);
      tools = labels.tools;
      tools.forEach(({ label }, index) => toolbar.children[index].setAttribute("aria-label", label));
    },
  };
  tools.forEach(({ command, glyph, html }, index) => {
    const button = document.createElement("button");
    button.textContent = glyph;
    button.addEventListener("pointerdown", (event) => event.preventDefault());
    button.addEventListener("click", () => apply(command, tools[index].html));
    if (!html) {
      button.setAttribute("aria-pressed", "false");
      formats.push({ command, button });
    }
    toolbar.append(button);
  });
  field.addEventListener("input", () => report());
  field.addEventListener("focus", () => send({ kind: "focus", focused: true }));
  field.addEventListener("blur", () => send({ kind: "focus", focused: false }));
  field.addEventListener("paste", (event) => {
    event.preventDefault();
    if (!field.isContentEditable) return;
    document.execCommand("insertText", false, event.clipboardData.getData("text/plain"));
    report();
  });
  field.addEventListener("drop", (event) => event.preventDefault());
  field.addEventListener("click", (event) => {
    if (event.target.closest("a")) event.preventDefault();
  });
  field.addEventListener("keydown", (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey) {
      event.preventDefault();
      if (!event.repeat) t3IssueEditor.submit();
    }
  });
  t3IssueEditor.setEditingState(configuration);
  t3IssueEditor.setColors(configuration.colors);
  t3IssueEditor.setLabels(configuration);
  if (configuration.autofocus) field.focus();
  report();
  new ResizeObserver(() => send({ kind: "height", height: document.body.offsetHeight }))
    .observe(document.body);
`;

const EDITOR_STYLE = `
  * { box-sizing: border-box }
  html, body { margin: 0; background: transparent; color: var(--text); font: 16px system-ui; }
  body { overflow-wrap: anywhere; }
  #toolbar { display: flex; flex-wrap: wrap; gap: 2px; padding: 0 4px; border-bottom: 1px solid var(--line); }
  button { background: transparent; color: inherit; border: 0; border-radius: 6px;
    min-inline-size: 44px; min-block-size: 44px; font: inherit; font-weight: 600; }
  button:disabled { opacity: 0.45; }
  button[aria-pressed="true"] { background: var(--card); }
  #editor { min-height: 3em; padding: 8px; max-height: 270px; overflow: auto; outline: none; }
  #editor:empty::before { content: attr(data-placeholder); color: var(--muted); pointer-events: none; }
  #editor:empty:focus::before { content: none; }
  #editor[aria-disabled="true"] { opacity: 0.65; }
  p, ul, ol, blockquote, pre, table, details { margin-block: 0.4em; }
  ul, ol { padding-inline-start: 1.5em; }
  blockquote { border-inline-start: 2px solid var(--line); padding-inline-start: 0.75em; }
  details { border: 1px solid var(--line); border-radius: 6px; padding: 0.5em; }
  summary { font-weight: 600; }
  pre { white-space: pre-wrap; }
  a { color: inherit; text-decoration: underline; }
  table { border-collapse: collapse; }
  td, th { min-width: 6rem; border: 1px solid var(--line); padding: 0.25em 0.5em; }
  th, [data-jira-node] { background: var(--card); }
  [data-jira-node] { padding: 0.25em 0.5em; border-radius: 6px; }
`;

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
  const labels = {
    label,
    placeholder,
    formatting: gt`Formatting`,
    tools: [
      { command: "bold", label: gt`Bold`, glyph: "B" },
      { command: "italic", label: gt`Italic`, glyph: "𝘐" },
      { command: "strikeThrough", label: gt`Strikethrough`, glyph: "S̶" },
      { command: "insertUnorderedList", label: gt`Bulleted list`, glyph: "•≡" },
      { command: "insertOrderedList", label: gt`Numbered list`, glyph: "1≡" },
      { command: "insertHTML", label: gt`Insert table`, glyph: "⊞", html: ISSUE_EDITOR_TABLE },
      {
        command: "insertHTML",
        label: gt`Insert expand block`,
        glyph: "▸",
        html: issueEditorExpand(gt`Details`),
      },
    ],
  };
  const [{ seedHtml, seedRevision }] = useState(() => ({
    seedHtml: sanitizeIssueEditorHtml(initialHtml),
    seedRevision: revision,
  }));
  const editorSource = (draftHtml: string | undefined, focus: boolean) => {
    const configuration = {
      html: seedHtml,
      draftHtml,
      requireChange: seedRevision !== undefined,
      maxHtmlLength: ISSUE_HTML_BODY_MAX_LENGTH,
      maxTextLength: ISSUE_BODY_MAX_LENGTH,
      ...editingState,
      autofocus: focus,
      colors,
      ...labels,
    };
    return {
      html: `<!doctype html><html><head>
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-t3-editor'; base-uri 'none'; form-action 'none'">
        <style>${EDITOR_STYLE}</style>
        </head><body><div id="toolbar" role="toolbar"></div>
        <div id="editor" role="textbox" aria-multiline="true"></div>
        <script nonce="t3-editor">const configuration = ${literal(configuration)};${EDITOR_SCRIPT}</script>
        </body></html>`,
    };
  };
  const [{ source, generation }, setPage] = useState(() => ({
    source: editorSource(undefined, autofocus),
    generation: 0,
  }));
  const updateSettings = `window.t3IssueEditor?.setColors(${literal(colors)});
    window.t3IssueEditor?.setEditingState(${literal(editingState)});
    window.t3IssueEditor?.setLabels(${literal(labels)}); true;`;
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
      `window.t3IssueEditor?.clearIfUnchanged(${literal(html)}); true;`,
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
      webView.current?.injectJavaScript(`window.t3IssueEditor?.insert(${literal(text)}); true;`),
    submit: (audience) => {
      if (!editor.current.ready || editor.current.clearHtml !== undefined) return;
      webView.current?.injectJavaScript(
        `window.t3IssueEditor?.submit(${literal(audience ?? null)}, true); true;`,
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
