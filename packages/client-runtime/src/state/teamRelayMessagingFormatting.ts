/**
 * Rich-text markdown formatting helpers for the Messaging / Ping composer, shared across mobile
 * clients. Pure string + selection transforms with no UI dependencies.
 */

export type MessagingFormatAction =
  | "bold"
  | "italic"
  | "strike"
  | "code"
  | "codeBlock"
  | "link"
  | "bulletList"
  | "numberedList";

export interface TextSelection {
  readonly start: number;
  readonly end: number;
}

export interface FormattedDraft {
  readonly text: string;
  readonly selection: TextSelection;
}

const clamp = (value: number, max: number) => Math.max(0, Math.min(value, max));

function wrapSelection(
  text: string,
  selection: TextSelection,
  open: string,
  close: string,
  placeholder: string,
): FormattedDraft {
  const start = clamp(Math.min(selection.start, selection.end), text.length);
  const end = clamp(Math.max(selection.start, selection.end), text.length);
  const selected = text.slice(start, end);
  // Toggle off when the exact selection is already wrapped with this delimiter.
  if (
    selected.length > 0 &&
    start >= open.length &&
    text.slice(start - open.length, start) === open &&
    text.slice(end, end + close.length) === close
  ) {
    const next = text.slice(0, start - open.length) + selected + text.slice(end + close.length);
    return {
      text: next,
      selection: { start: start - open.length, end: end - open.length },
    };
  }
  const inner = selected.length > 0 ? selected : placeholder;
  const next = text.slice(0, start) + open + inner + close + text.slice(end);
  const innerStart = start + open.length;
  return {
    text: next,
    selection: { start: innerStart, end: innerStart + inner.length },
  };
}

function prefixLines(
  text: string,
  selection: TextSelection,
  prefixFor: (index: number) => string,
): FormattedDraft {
  const start = clamp(Math.min(selection.start, selection.end), text.length);
  const end = clamp(Math.max(selection.start, selection.end), text.length);
  const lineStart = text.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
  const nextNewline = text.indexOf("\n", end);
  const lineEnd = nextNewline === -1 ? text.length : nextNewline;
  const block = text.slice(lineStart, lineEnd);
  const lines = block.split("\n");
  const prefixed = lines.map((line, index) => `${prefixFor(index)}${line}`).join("\n");
  const next = text.slice(0, lineStart) + prefixed + text.slice(lineEnd);
  const firstPrefixLen = prefixFor(0).length;
  const delta = prefixed.length - block.length;
  return {
    text: next,
    selection: {
      start: start + firstPrefixLen,
      end: end + delta,
    },
  };
}

/** Applies one Slack-style markdown formatting action to `text` at `selection`. */
export function applyMessagingFormat(
  text: string,
  selection: TextSelection,
  action: MessagingFormatAction,
): FormattedDraft {
  switch (action) {
    case "bold":
      return wrapSelection(text, selection, "**", "**", "bold");
    case "italic":
      return wrapSelection(text, selection, "*", "*", "italic");
    case "strike":
      return wrapSelection(text, selection, "~~", "~~", "strikethrough");
    case "code":
      return wrapSelection(text, selection, "`", "`", "code");
    case "codeBlock": {
      const start = clamp(Math.min(selection.start, selection.end), text.length);
      const needsLeadingNewline = start > 0 && text[start - 1] !== "\n";
      return wrapSelection(
        text,
        selection,
        `${needsLeadingNewline ? "\n" : ""}\`\`\`\n`,
        "\n```",
        "code",
      );
    }
    case "link": {
      const start = clamp(Math.min(selection.start, selection.end), text.length);
      const end = clamp(Math.max(selection.start, selection.end), text.length);
      const selected = text.slice(start, end);
      const label = selected.length > 0 ? selected : "link text";
      const url = "https://";
      const inserted = `[${label}](${url})`;
      const next = text.slice(0, start) + inserted + text.slice(end);
      const urlStart = start + label.length + 3;
      return {
        text: next,
        selection: { start: urlStart, end: urlStart + url.length },
      };
    }
    case "bulletList":
      return prefixLines(text, selection, () => "- ");
    case "numberedList":
      return prefixLines(text, selection, (index) => `${index + 1}. `);
  }
}

/** Inserts an `@` trigger at the cursor so the mention picker opens. */
export function insertMentionTrigger(text: string, selection: TextSelection): FormattedDraft {
  const start = clamp(Math.min(selection.start, selection.end), text.length);
  const end = clamp(Math.max(selection.start, selection.end), text.length);
  const needsSpace = start > 0 && !/\s/.test(text[start - 1] ?? "");
  const inserted = needsSpace ? " @" : "@";
  const next = text.slice(0, start) + inserted + text.slice(end);
  const cursor = start + inserted.length;
  return { text: next, selection: { start: cursor, end: cursor } };
}

const SAFE_AUTOLINK_BODY =
  /^(?:(?:https?|mailto|tel):[^\s<>"]+|[a-z0-9][\w.+-]*@[a-z0-9-]+(?:\.[a-z0-9-]+)+)>/i;

/**
 * A message as the Markdown to draw. Anyone in a conversation writes these, so neither Markdown
 * image syntax, file-linked inline code after `!`, nor raw HTML (`<img>`, `<video>`, or stripped
 * tags/comments gluing `!` to `[`) may make the phone fetch a remote address. Applying
 * unconditionally also covers odd backticks.
 */
export function messageMarkdown(content: string): string {
  return content
    .replace(/!(?=[[`])/g, "!\u200b")
    .replace(/<(?=[a-z/!?])/gi, (match, offset: number, source: string) =>
      SAFE_AUTOLINK_BODY.test(source.slice(offset + 1)) ? match : "<\u200b",
    );
}
