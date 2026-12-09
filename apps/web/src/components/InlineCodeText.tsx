import { Fragment } from "react";

import { InlineButton } from "./ui/button";

type InlineToken =
  | { readonly kind: "text"; readonly value: string }
  | { readonly kind: "code"; readonly value: string }
  | { readonly kind: "link"; readonly value: string };

const INLINE_TOKEN_PATTERN = /`([^`\n]+)`|(https?:\/\/[^\s<>()]+)/g;
const TRAILING_URL_PUNCTUATION = /[.,;:!?]+$/;

function parseInlineCodeText(text: string): ReadonlyArray<InlineToken> {
  const tokens: Array<InlineToken> = [];
  let lastIndex = 0;
  for (const match of text.matchAll(INLINE_TOKEN_PATTERN)) {
    const index = match.index ?? 0;
    if (index > lastIndex) {
      tokens.push({ kind: "text", value: text.slice(lastIndex, index) });
    }
    const code = match[1];
    const rawUrl = match[2];
    if (code !== undefined) {
      tokens.push({ kind: "code", value: code });
    } else if (rawUrl !== undefined) {
      const trailing = TRAILING_URL_PUNCTUATION.exec(rawUrl)?.[0] ?? "";
      const url = trailing.length > 0 ? rawUrl.slice(0, -trailing.length) : rawUrl;
      if (url.length > 0) {
        tokens.push({ kind: "link", value: url });
      }
      if (trailing.length > 0) {
        tokens.push({ kind: "text", value: trailing });
      }
    }
    lastIndex = index + match[0].length;
  }
  if (lastIndex < text.length) {
    tokens.push({ kind: "text", value: text.slice(lastIndex) });
  }
  return tokens;
}

/** Renders inline backtick spans as monospace code and bare HTTP(S) URLs as links. */
export function InlineCodeText({ text }: { readonly text: string }) {
  const tokens = parseInlineCodeText(text);
  if (tokens.length === 0) return null;
  if (tokens.length === 1 && tokens[0]?.kind === "text") return text;
  return (
    <>
      {tokens.map((token, index) => {
        const key = `${index}:${token.kind}:${token.value}`;
        if (token.kind === "code") {
          return (
            <code
              key={key}
              className="rounded-kbd surface-well px-1 py-px font-mono text-caption text-foreground"
            >
              {token.value}
            </code>
          );
        }
        if (token.kind === "link") {
          return (
            <span
              key={key}
              className="break-all [--inline-button-text-align:start] [--inline-button-white-space:normal]"
            >
              <InlineButton
                tone="link"
                className="inline"
                render={<a href={token.value} target="_blank" rel="noopener noreferrer" />}
              >
                {token.value}
              </InlineButton>
            </span>
          );
        }
        return <Fragment key={key}>{token.value}</Fragment>;
      })}
    </>
  );
}
