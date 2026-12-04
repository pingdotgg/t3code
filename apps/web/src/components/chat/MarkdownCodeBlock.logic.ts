import { Children, isValidElement, type ReactNode } from "react";
import type { Element } from "hast";
import { TERMINAL_WRITE_MAX_LENGTH } from "@t3tools/contracts";

import type { DiffThemeName } from "../../lib/diffRendering";

const CODE_FENCE_LANGUAGE_REGEX = /(?:^|\s)language-([^\s]+)/;

export function extractFenceLanguage(className: string | undefined): string {
  const match = className?.match(CODE_FENCE_LANGUAGE_REGEX);
  return highlighterLanguageOf(match?.[1] ?? "text");
}

export function highlighterLanguageOf(language: string): string {
  // Shiki doesn't bundle a gitignore grammar; ini is a close match.
  return language === "gitignore" ? "ini" : language;
}

const FENCE_TITLE_ATTR_REGEX = /(?:^|\s)(?:title|file(?:name)?)=(?:"([^"]+)"|'([^']+)'|(\S+))/i;
const FENCE_FILENAME_TOKEN_REGEX = /^[\w@][\w@./-]*\.[A-Za-z0-9]+$/;

export function extractFenceTitle(meta: string | undefined): string | null {
  if (!meta) return null;
  const attrMatch = FENCE_TITLE_ATTR_REGEX.exec(meta);
  const attrTitle = attrMatch?.[1] ?? attrMatch?.[2] ?? attrMatch?.[3];
  if (attrTitle) return attrTitle;
  return meta.split(/\s+/).find((candidate) => FENCE_FILENAME_TOKEN_REGEX.test(candidate)) ?? null;
}

/** `run` right after the language, as in ```` ```bash run title="setup.sh" ````. */
export function hasFenceRunMarker(meta: string | undefined): boolean {
  return /^run(?:\s|$)/.test(meta ?? "");
}

const RUNNABLE_SHELL_LANGUAGE_REGEX = /^(?:sh|bash|zsh|fish|shell|powershell|pwsh)$/;
const SCRIPT_SHELL_BY_LANGUAGE: Partial<Record<string, ScriptShell>> = {
  sh: "sh",
  shell: "sh",
  bash: "bash",
  zsh: "zsh",
};

type ScriptShell = "sh" | "bash" | "zsh";

/**
 * The terminal input a shell block's Run button types, or null when it gets no button. A block
 * marked `run` may span lines; it runs as one `sh`/`bash`/`zsh` process, so a line that reads
 * stdin cannot swallow the lines after it.
 */
export function runnableShellCommand(
  code: string,
  language: string,
  runMarker: boolean,
): string | null {
  if (!RUNNABLE_SHELL_LANGUAGE_REGEX.test(language)) return null;
  const command = code.trim();
  if (!code.endsWith("\n") || command.length === 0 || command.endsWith("\\")) return null;
  // Control and invisible format characters (bidi overrides, zero-width) can
  // make the rendered command differ from what the terminal would receive.
  if (!/[\p{Cc}\p{Cf}]/u.test(code.slice(0, -1))) return command;

  const shell = runMarker ? SCRIPT_SHELL_BY_LANGUAGE[language] : undefined;
  const script = code.replace(/\r\n/g, "\n");
  // Newlines and tabs are the only control characters a marked script may hold.
  if (!shell || /[^\P{Cc}\t\n]|\p{Cf}/u.test(script.slice(0, -1))) return null;
  const scriptCommand = shellScriptCommand(shell, script);
  // One terminal write carries the line and its Enter.
  return scriptCommand.length < TERMINAL_WRITE_MAX_LENGTH ? scriptCommand : null;
}

// Printable ASCII that every common interactive shell (POSIX, fish, nu, PowerShell, csh) keeps
// literal inside single quotes. Also excluded: `!`, history expansion in csh even there, and
// cmd's `% & < > ^ |`, since cmd ignores single quotes and would run the script's pieces itself.
const SCRIPT_LITERAL_CHARACTER_REGEX = /^[ #$(-;=?-[\]_-{}~]$/;
const utf8 = new TextEncoder();

/**
 * One line the user's interactive shell passes to `shell` unchanged, whichever shell that is.
 * Every other byte travels as a `printf %b` octal escape, so the line holds no newline, quote,
 * or backslash of the script's own.
 */
export function shellScriptCommand(shell: ScriptShell, source: string): string {
  let payload = "";
  for (const character of source) {
    if (SCRIPT_LITERAL_CHARACTER_REGEX.test(character)) {
      payload += character;
      continue;
    }
    for (const byte of utf8.encode(character)) {
      payload += `\\0${byte.toString(8).padStart(3, "0")}`;
    }
  }
  // `set --` hides the payload from the script's own positional parameters.
  return `${shell} -c 'eval "set --; $(printf %b "$1")"' ${shell} '${payload}'`;
}

export function extractPreCodeMeta(node: unknown): string | undefined {
  const children = (
    node as
      | {
          children?: Array<{
            type?: string;
            tagName?: string;
            data?: { meta?: unknown };
            properties?: { dataCodeMeta?: unknown };
          }>;
        }
      | undefined
  )?.children;
  const codeNode = children?.find((child) => child?.type === "element" && child.tagName === "code");
  const meta = codeNode?.properties?.dataCodeMeta ?? codeNode?.data?.meta;
  return typeof meta === "string" && meta.trim().length > 0 ? meta.trim() : undefined;
}

export function isClosedCodeFence(node: Element | undefined, text: string, code: string): boolean {
  const start = node?.position?.start.offset;
  const end = node?.position?.end.offset;
  if (start === undefined || end === undefined) return false;
  const source = text.slice(start, end);
  const opening = /^(?:`{3,}|~{3,})/.exec(source)?.[0];
  // One class for the blockquote prefix: nested quantifiers here backtrack
  // exponentially on code lines that start with many `> ` markers.
  const closingMatch = /(?:^|[\r\n])([ \t>]*)(`{3,}|~{3,})[ \t\r]*$/.exec(source);
  const closing = closingMatch?.[2];
  let lineStart = start;
  while (lineStart > 0 && text[lineStart - 1] !== "\n" && text[lineStart - 1] !== "\r") {
    lineStart--;
  }
  // A closer must sit at the opener's blockquote depth; a shallower fence opens the next block.
  const quoteDepth = (prefix: string) => prefix.replace(/[^>]/g, "").length;
  return (
    opening !== undefined &&
    closing !== undefined &&
    quoteDepth(closingMatch?.[1] ?? "") === quoteDepth(text.slice(lineStart, start)) &&
    opening[0] === closing[0] &&
    closing.length >= opening.length &&
    // Only a real closer is omitted from parsed code. A CRLF stream cut after
    // CR must not count as an extra source line.
    source.replace(/\r$/, "").split(/\r\n|\r|\n/).length > code.split(/\r\n|\r|\n/).length
  );
}

export function nodeToPlainText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map((child) => nodeToPlainText(child)).join("");
  }
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return nodeToPlainText(node.props.children);
  }
  return "";
}

export function extractCodeBlock(
  children: ReactNode,
): { className: string | undefined; code: string } | null {
  const childNodes = Children.toArray(children);
  if (childNodes.length !== 1) {
    return null;
  }

  const onlyChild = childNodes[0];
  if (
    !isValidElement<{ className?: string; children?: ReactNode; node?: { tagName?: string } }>(
      onlyChild,
    )
  ) {
    return null;
  }
  // With a custom `code` component the child's type is that component, not
  // the "code" tag — the hast node the renderer passes still names it.
  if (onlyChild.type !== "code" && onlyChild.props.node?.tagName !== "code") {
    return null;
  }

  return {
    className: onlyChild.props.className,
    code: nodeToPlainText(onlyChild.props.children),
  };
}

// The key holds the code itself: a hash would let two different blocks share
// highlighted HTML. The length prefix keeps a language with ":" unambiguous.
export function createHighlightCacheKey(
  code: string,
  language: string,
  themeName: DiffThemeName,
): string {
  return `${language.length}:${language}:${themeName}:${code}`;
}

/** Approximate UTF-16 bytes for a cache entry, counting its key, which holds the code. */
export function estimateHighlightedSize(html: string, cacheKey: string): number {
  return (cacheKey.length + html.length) * 2;
}
