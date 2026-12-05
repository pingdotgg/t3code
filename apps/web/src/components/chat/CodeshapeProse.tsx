import { memo, useMemo } from "react";

import { reshapeProseParagraph } from "~/lib/codeshape";
import { cn } from "~/lib/utils";

export const CodeshapeProse = memo(function CodeshapeProse({
  text,
  className,
  as = "div",
}: {
  readonly text: string;
  readonly className?: string;
  readonly as?: "div" | "span";
}) {
  const rows = useMemo(() => reshapeProseParagraph(text), [text]);
  if (rows.length === 0) return null;

  const Wrapper = as;
  return (
    <Wrapper
      data-codeshape-prose="true"
      className={cn(
        "codeshape-prose my-1.5 font-mono text-[12.5px] leading-[1.65]",
        as === "span" && "my-0 block",
        className,
      )}
    >
      {rows.map((row, rowIndex) => (
        <span
          // oxlint-disable-next-line react/no-array-index-key -- deterministic reshaped prose rows
          key={rowIndex}
          className="codeshape-row block whitespace-pre-wrap"
          style={
            row.indent > 0
              ? {
                  paddingLeft: `${row.indent * 1.25}rem`,
                  backgroundImage:
                    "repeating-linear-gradient(to right, var(--border) 0 1px, transparent 1px 1.25rem)",
                  backgroundSize: `${row.indent * 1.25}rem 100%`,
                  backgroundRepeat: "no-repeat",
                  backgroundPosition: "0.35rem 0",
                }
              : undefined
          }
        >
          {row.tokens.map((token, tokenIndex) =>
            token.cls ? (
              <span
                // oxlint-disable-next-line react/no-array-index-key -- deterministic token sequence
                key={tokenIndex}
                className={`cs-${token.cls}`}
              >
                {token.text}
              </span>
            ) : (
              <span
                // oxlint-disable-next-line react/no-array-index-key -- deterministic token sequence
                key={tokenIndex}
              >
                {token.text}
              </span>
            ),
          )}
        </span>
      ))}
    </Wrapper>
  );
});
