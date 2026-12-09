import {
  ISSUE_BODY_MAX_LENGTH,
  ISSUE_HTML_BODY_MAX_LENGTH,
  type IssueCommentAudience,
} from "@t3tools/contracts";
import { ISSUE_EDITOR_TABLE, issueEditorExpand } from "./issueEditor.ts";

export interface IssueRichTextDraft {
  readonly html: string;
  readonly empty: boolean;
  readonly changed: boolean;
}

export interface IssueRichTextSubmission {
  readonly audience: IssueCommentAudience | undefined;
  readonly fromButton: boolean;
}

export interface IssueRichTextEditorHandle {
  clearIfUnchanged: (html: string) => void;
  insert: (text: string) => void;
  submit: (audience?: IssueCommentAudience) => void;
}

export const issueWebViewLiteral = (value: unknown) =>
  JSON.stringify(value).replaceAll("<", "\\u003c");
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

export function issueWebEditorLabels(
  label: string,
  placeholder: string,
  translations: {
    readonly formatting: string;
    readonly bold: string;
    readonly italic: string;
    readonly strike: string;
    readonly bullets: string;
    readonly numbering: string;
    readonly table: string;
    readonly expand: string;
    readonly details: string;
  },
) {
  return {
    label,
    placeholder,
    formatting: translations.formatting,
    tools: [
      { command: "bold", label: translations.bold, glyph: "B" },
      { command: "italic", label: translations.italic, glyph: "𝘐" },
      { command: "strikeThrough", label: translations.strike, glyph: "S̶" },
      { command: "insertUnorderedList", label: translations.bullets, glyph: "•≡" },
      { command: "insertOrderedList", label: translations.numbering, glyph: "1≡" },
      { command: "insertHTML", label: translations.table, glyph: "⊞", html: ISSUE_EDITOR_TABLE },
      {
        command: "insertHTML",
        label: translations.expand,
        glyph: "▸",
        html: issueEditorExpand(translations.details),
      },
    ],
  };
}

type EditorColors = {
  readonly text: string | undefined;
  readonly muted: string | undefined;
  readonly line: string | undefined;
  readonly card: string | undefined;
};

type EditingState = {
  readonly disabled: boolean;
  readonly readOnly: boolean;
  readonly audience: IssueCommentAudience | undefined;
};

export function issueWebEditorSettingsScript(
  colors: EditorColors,
  state: EditingState,
  labels: ReturnType<typeof issueWebEditorLabels>,
) {
  return `window.t3IssueEditor?.setColors(${issueWebViewLiteral(colors)});
    window.t3IssueEditor?.setEditingState(${issueWebViewLiteral(state)});
    window.t3IssueEditor?.setLabels(${issueWebViewLiteral(labels)}); true;`;
}

export function issueWebEditorSource(
  seed: { readonly html: string; readonly requireChange: boolean },
  draftHtml: string | undefined,
  autofocus: boolean,
  colors: EditorColors,
  state: EditingState,
  labels: ReturnType<typeof issueWebEditorLabels>,
  compact = false,
) {
  const configuration = {
    ...seed,
    draftHtml,
    maxHtmlLength: ISSUE_HTML_BODY_MAX_LENGTH,
    maxTextLength: ISSUE_BODY_MAX_LENGTH,
    ...state,
    autofocus,
    colors,
    ...labels,
  };
  return {
    html: `<!doctype html><html><head>
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-t3-editor'; base-uri 'none'; form-action 'none'">
        <style>${EDITOR_STYLE}${compact ? "#editor { max-height: 120px; }" : ""}</style>
        </head><body><div id="toolbar" role="toolbar"></div>
        <div id="editor" role="textbox" aria-multiline="true"></div>
        <script nonce="t3-editor">const configuration = ${issueWebViewLiteral(configuration)};${EDITOR_SCRIPT}</script>
        </body></html>`,
  };
}
