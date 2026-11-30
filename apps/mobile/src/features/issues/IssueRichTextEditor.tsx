import {
  ISSUE_EDITOR_TABLE,
  issueEditorExpand,
  sanitizeIssueEditorHtml,
} from "@t3tools/client-runtime/issue-editor";
import { useGT } from "gt-react-native";
import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import { View } from "react-native";
import { WebView } from "react-native-webview";

import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";

export interface IssueRichTextEditorHandle {
  clear: () => void;
  insert: (text: string) => void;
}

const literal = (value: unknown) => JSON.stringify(value).replaceAll("<", "\\u003c");
const EDITOR_SCRIPT = String.raw`
  const field = document.getElementById("editor");
  const send = (event) => window.ReactNativeWebView.postMessage(JSON.stringify(event));
  const report = () => send({
    kind: "change", html: field.innerHTML, empty: !field.textContent.trim(),
  });
  let selection = null;
  const formats = [];
  const updateFormats = () => {
    formats.forEach(({ command, button }) => {
      button.setAttribute("aria-pressed", String(document.queryCommandState(command)));
    });
  };
  document.addEventListener("selectionchange", () => {
    const current = document.getSelection();
    if (current.rangeCount && field.contains(current.anchorNode)) {
      selection = current.getRangeAt(0).cloneRange();
      updateFormats();
    }
  });
  const apply = (command, value) => {
    if (!field.isContentEditable) return;
    const restoreSelection = document.activeElement !== field;
    field.focus();
    if (restoreSelection && selection && field.contains(selection.commonAncestorContainer)) {
      const current = document.getSelection();
      current.removeAllRanges();
      current.addRange(selection);
    }
    document.execCommand(command, false, value);
    updateFormats();
    report();
  };
  window.t3IssueEditor = {
    setDisabled: (disabled) => {
      field.contentEditable = !disabled;
      field.setAttribute("aria-disabled", String(disabled));
      document.querySelectorAll("button").forEach((button) => button.disabled = disabled);
    },
    insert: (text) => apply("insertText", text),
    clear: () => {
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
  };
  field.innerHTML = configuration.html;
  field.setAttribute("aria-label", configuration.label);
  field.dataset.placeholder = configuration.placeholder;
  const toolbar = document.getElementById("toolbar");
  toolbar.setAttribute("aria-label", configuration.formatting);
  configuration.tools.forEach(({ command, glyph, label, html }) => {
    const button = document.createElement("button");
    button.textContent = glyph;
    button.setAttribute("aria-label", label);
    button.addEventListener("pointerdown", (event) => event.preventDefault());
    button.addEventListener("click", () => apply(command, html));
    if (!html) {
      button.setAttribute("aria-pressed", "false");
      formats.push({ command, button });
    }
    toolbar.append(button);
  });
  field.addEventListener("input", report);
  field.addEventListener("focus", () => send({ kind: "focus", focused: true }));
  field.addEventListener("blur", () => send({ kind: "focus", focused: false }));
  field.addEventListener("paste", (event) => {
    event.preventDefault();
    document.execCommand("insertText", false, event.clipboardData.getData("text/plain"));
    report();
  });
  field.addEventListener("drop", (event) => event.preventDefault());
  field.addEventListener("click", (event) => {
    if (event.target.closest("a")) event.preventDefault();
  });
  field.addEventListener("keydown", (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.shiftKey) {
      event.preventDefault();
      if (!event.repeat) send({ kind: "submit" });
    }
  });
  t3IssueEditor.setDisabled(configuration.disabled);
  t3IssueEditor.setColors(configuration.colors);
  if (configuration.autofocus) field.focus();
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
  label,
  placeholder = "",
  disabled,
  autofocus = false,
  editorRef,
  onChange,
  onFocusChange,
  onSubmit,
}: {
  readonly initialHtml: string;
  readonly label: string;
  readonly placeholder?: string;
  readonly disabled: boolean;
  readonly autofocus?: boolean;
  readonly editorRef?: Ref<IssueRichTextEditorHandle>;
  readonly onChange: (html: string, empty: boolean) => void;
  readonly onFocusChange?: (focused: boolean) => void;
  readonly onSubmit: () => void;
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
  const [height, setHeight] = useState(96);
  const [source] = useState(() => {
    const configuration = {
      html: sanitizeIssueEditorHtml(initialHtml),
      label,
      placeholder,
      disabled,
      autofocus,
      colors,
      formatting: gt("Formatting"),
      tools: [
        { command: "bold", label: gt("Bold"), glyph: "B" },
        { command: "italic", label: gt("Italic"), glyph: "𝘐" },
        { command: "strikeThrough", label: gt("Strikethrough"), glyph: "S̶" },
        { command: "insertUnorderedList", label: gt("Bulleted list"), glyph: "•≡" },
        { command: "insertOrderedList", label: gt("Numbered list"), glyph: "1≡" },
        { command: "insertHTML", label: gt("Insert table"), glyph: "⊞", html: ISSUE_EDITOR_TABLE },
        {
          command: "insertHTML",
          label: gt("Insert expand block"),
          glyph: "▸",
          html: issueEditorExpand(gt("Details")),
        },
      ],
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
  });
  const updateColors = `window.t3IssueEditor?.setColors(${literal(colors)}); true;`;
  const updateDisabled = `window.t3IssueEditor?.setDisabled(${disabled}); true;`;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- changes theme and read-only state without remounting the document or losing its selection
  useEffect(() => {
    webView.current?.injectJavaScript(updateColors + updateDisabled);
  }, [updateColors, updateDisabled]);

  useImperativeHandle(editorRef, () => ({
    clear: () => webView.current?.injectJavaScript("window.t3IssueEditor?.clear(); true;"),
    insert: (text) =>
      webView.current?.injectJavaScript(`window.t3IssueEditor?.insert(${literal(text)}); true;`),
  }));

  return (
    <View style={{ height }}>
      <WebView
        ref={webView}
        source={source}
        originWhitelist={["*"]}
        onShouldStartLoadWithRequest={({ url }) => url === "about:blank"}
        onLoad={() => webView.current?.injectJavaScript(updateColors + updateDisabled)}
        onMessage={({ nativeEvent }) => {
          const message: unknown = JSON.parse(nativeEvent.data);
          if (typeof message !== "object" || message === null || !("kind" in message)) return;
          if (
            message.kind === "height" &&
            "height" in message &&
            typeof message.height === "number"
          ) {
            setHeight(Math.min(450, Math.max(92, Math.ceil(message.height))));
          } else if (
            message.kind === "change" &&
            "html" in message &&
            typeof message.html === "string"
          ) {
            if (message.html.length <= 65_536)
              onChange(message.html, "empty" in message && message.empty === true);
          } else if (message.kind === "focus" && "focused" in message) {
            onFocusChange?.(message.focused === true);
          } else if (message.kind === "submit") {
            onSubmit();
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
  );
}
