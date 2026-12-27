// shadcn/ui base-maia (https://ui.shadcn.com/r/styles/base-maia/code-block.json). See shadcn.LICENSE.
import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "~/lib/utils";

import { Button } from "./ai-button";
import { CheckIcon, CopyIcon } from "lucide-react";
import { useGT, useMessages } from "gt-react";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { ANCHORED_COPY_TOAST_TIMEOUT_MS, showAnchoredCopyErrorToast } from "./anchoredCopyToast";

import { SharedTooltipTrigger } from "./shared-tooltip";

const codeBlockVariants = cva(
  "group/code-block relative flex w-full min-w-0 flex-col overflow-hidden rounded-xl text-sm has-[>[data-slot=code-block-content]:focus-visible]:ring-[3px] has-[>[data-slot=code-block-content]:focus-visible]:ring-inset has-[>[data-slot=code-block-content]:focus-visible]:ring-ring/50 data-[size=sm]:rounded-lg data-[size=sm]:text-xs",
  {
    variants: {
      variant: {
        flat: "bg-muted/60 text-foreground",
        default:
          "border border-input text-foreground has-[>[data-slot=code-block-content]:focus-visible]:border-ring dark:bg-input/30",
        destructive: "border border-destructive/30 text-destructive dark:border-destructive/40",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  },
);

function CodeBlock({
  className,
  variant = "default",
  size = "default",
  ...props
}: React.ComponentProps<"div"> &
  VariantProps<typeof codeBlockVariants> & { size?: "default" | "sm" }) {
  return (
    <div
      data-slot="code-block"
      data-variant={variant}
      data-size={size}
      className={cn(codeBlockVariants({ variant }), className)}
      {...props}
    />
  );
}

function CodeBlockHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="code-block-header"
      className={cn(
        "flex min-w-0 shrink-0 items-center gap-2 px-4 pt-4 only:pb-4 group-data-[size=sm]/code-block:only:pb-3 text-muted-foreground group-data-[size=sm]/code-block:px-3 group-data-[size=sm]/code-block:pt-3 group-data-[variant=destructive]/code-block:text-destructive *:has-[>[data-slot=code-block-title]]:min-w-0",
        className,
      )}
      {...props}
    />
  );
}

function CodeBlockActions({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="code-block-actions"
      className={cn(
        "-my-1 ms-auto -me-1.5 flex shrink-0 items-center gap-1 [[data-slot=code-block]>&]:absolute [[data-slot=code-block]>&]:end-3 [[data-slot=code-block]>&]:top-3 [[data-slot=code-block]>&]:z-10 [[data-slot=code-block]>&]:m-0 [[data-slot=code-block]>&]:opacity-0 [[data-slot=code-block]>&]:transition-opacity [[data-slot=code-block]>&]:group-focus-within/code-block:opacity-100 [[data-slot=code-block]>&]:group-hover/code-block:opacity-100 group-data-[size=sm]/code-block:[[data-slot=code-block]>&]:end-2 group-data-[size=sm]/code-block:[[data-slot=code-block]>&]:top-2 [[data-slot=code-block]>&]:pointer-coarse:opacity-100 [[data-slot=code-block]>&]:*:[button]:bg-background [[data-slot=code-block]>&]:*:[button]:ring-1 [[data-slot=code-block]>&]:*:[button]:ring-foreground/10",
        className,
      )}
      {...props}
    />
  );
}

function CodeBlockCopyButton({ value, label }: { value: string | (() => string); label: string }) {
  const gt = useGT();
  const m = useMessages();
  const ref = React.useRef<HTMLButtonElement>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    onError: (error) => showAnchoredCopyErrorToast(ref, error, m),
    timeout: ANCHORED_COPY_TOAST_TIMEOUT_MS,
  });
  const text = isCopied ? gt`Copied` : label;
  return (
    <>
      <SharedTooltipTrigger
        label={text}
        render={
          <Button
            ref={ref}
            data-slot="code-block-copy-button"
            data-copied={isCopied || undefined}
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={text}
            onClick={() => void copyToClipboard(typeof value === "string" ? value : value())}
          />
        }
      >
        {isCopied ? <CheckIcon /> : <CopyIcon />}
      </SharedTooltipTrigger>
      <span aria-live="polite" className="sr-only">
        {isCopied ? text : ""}
      </span>
    </>
  );
}

function CodeBlockContent({
  className,
  children,
  style,
  wrap = false,
  ...props
}: React.ComponentProps<"div"> & {
  wrap?: boolean;
}) {
  return (
    <div
      data-slot="code-block-content"
      data-wrap={wrap || undefined}
      dir="ltr"
      tabIndex={0}
      style={style}
      className={cn(
        "min-h-0 min-w-0 scrollbar-thin overflow-auto px-4 py-4 text-start font-mono text-(length:--font-size-code,var(--text-xs)) select-text leading-relaxed outline-none group-has-data-[slot=code-block-footer]/code-block:pb-2 group-has-data-[slot=code-block-header]/code-block:pt-2 group-data-[size=sm]/code-block:px-3 group-data-[size=sm]/code-block:py-3 group-data-[size=sm]/code-block:group-has-data-[slot=code-block-header]/code-block:pt-1.5 group-has-data-[slot=code-block-actions]/code-block:pe-10 group-data-[size=sm]/code-block:group-has-data-[slot=code-block-actions]/code-block:pe-10 data-wrap:wrap-break-word data-wrap:whitespace-pre-wrap",
        className,
      )}
      {...props}
    >
      {children}
    </div>
  );
}
export { CodeBlock, CodeBlockHeader, CodeBlockContent, CodeBlockActions, CodeBlockCopyButton };
