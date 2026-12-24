import type * as Html from "effect/ui/html/Html";

/** A block of code or output on the code surface. Chain the text; `wrap` breaks long lines. */
export const CodeBlock = <M>(
  h: Html.H<M>,
  options: { readonly wrap?: boolean | undefined; readonly size?: "xs" | "sm" | undefined } = {},
) =>
  h.pre
    .attr("data-slot", "code-block")
    .class(
      "max-h-96 overflow-auto rounded-lg border border-border bg-code px-3 py-2 font-mono text-code-foreground",
      options.size === "sm" ? "text-[13px] leading-relaxed" : "text-[11px] leading-relaxed",
      options.wrap ? "whitespace-pre-wrap [overflow-wrap:anywhere]" : "whitespace-pre",
    );

/** Inline code inside running text. */
export const InlineCode = <M>(h: Html.H<M>) =>
  h.code
    .attr("data-slot", "inline-code")
    .class(
      "rounded-[0.35rem] border border-border bg-code px-[0.36rem] py-[0.12rem] font-mono text-[0.8125em] text-code-foreground",
    );
