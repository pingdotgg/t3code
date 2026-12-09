import { memo } from "react";

import {
  applyInlineMarks,
  extractHastInlineText,
  reshapeProseParagraph,
  type CodeshapeStyledSpan,
  type HastLikeElement,
} from "~/lib/codeshape";
import { cn } from "~/lib/utils";

function renderStyledSpan(span: CodeshapeStyledSpan, key: number) {
  const { style, cls, text } = span;

  if (style.code) {
    return (
      <code
        key={key}
        className={cn(
          "rounded bg-muted px-1 py-0.5 text-xs text-foreground",
          style.bold && "font-semibold",
          style.italic && "italic",
          style.strike && "line-through",
        )}
      >
        {text}
      </code>
    );
  }

  const className = cn(
    cls ? `cs-${cls}` : undefined,
    style.bold && "font-semibold",
    style.italic && "italic",
    style.strike && "line-through",
  );

  if (style.href) {
    return (
      <a
        key={key}
        href={style.href}
        target="_blank"
        rel="noreferrer"
        className={cn(
          className,
          "underline decoration-current/50 underline-offset-2 hover:decoration-current",
        )}
      >
        {text}
      </a>
    );
  }

  return (
    <span key={key} className={className || undefined}>
      {text}
    </span>
  );
}

export const CodeshapeProse = memo(function CodeshapeProse({
  node,
  text,
  className,
  as = "div",
}: {
  readonly node?: HastLikeElement;
  readonly text?: string;
  readonly className?: string;
  readonly as?: "div" | "span";
}) {
  const rows = (() => {
    if (node) {
      const extracted = extractHastInlineText(node);
      if (!extracted.text) return [];
      const shaped = reshapeProseParagraph(extracted.text);
      return applyInlineMarks(extracted.text, shaped, extracted.marks);
    }
    const raw = (text ?? "").replace(/\s+/g, " ").trim();
    if (!raw) return [];
    const shaped = reshapeProseParagraph(raw);
    return applyInlineMarks(raw, shaped, []);
  })();

  if (rows.length === 0) return null;

  const Wrapper = as;
  return (
    <Wrapper
      data-codeshape-prose="true"
      className={cn(
        "codeshape-prose my-1.5 font-mono text-xs leading-relaxed",
        as === "span" && "my-0 block",
        className,
      )}
    >
      {rows.map((row, rowIndex) => (
        <span
          // oxlint-disable-next-line react/no-array-index-key -- deterministic reshaped prose rows
          key={rowIndex}
          className="codeshape-row relative block whitespace-pre-wrap"
          style={row.indent > 0 ? { paddingLeft: `${row.indent * 1.25}rem` } : undefined}
        >
          {row.indent > 0
            ? Array.from({ length: row.indent }, (_, indentIndex) => (
                <span
                  aria-hidden="true"
                  key={indentIndex}
                  className="codeshape-indent-guide"
                  style={{ left: `${indentIndex * 1.25 + 0.35}rem` }}
                />
              ))
            : null}
          {row.spans.map((span, spanIndex) => renderStyledSpan(span, spanIndex))}
        </span>
      ))}
    </Wrapper>
  );
});
