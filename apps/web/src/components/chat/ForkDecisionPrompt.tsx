import { StarIcon } from "lucide-react";
import { useGT } from "gt-react";
import type { ScopedThreadRef } from "@t3tools/contracts";
import ChatMarkdown from "../ChatMarkdown";

export function ForkDecisionPrompt({
  question,
  context,
  threadRef,
  cwd,
}: {
  question: string;
  context?: string | undefined;
  threadRef: ScopedThreadRef;
  cwd?: string | undefined;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-2 wrap-anywhere">
      <div role="heading" aria-level={3}>
        <ChatMarkdown
          text={question}
          cwd={cwd}
          threadRef={threadRef}
          lineBreaks
          className="text-lg leading-snug font-semibold tracking-tight text-foreground"
        />
      </div>
      {context && (
        <ChatMarkdown
          text={context}
          cwd={cwd}
          threadRef={threadRef}
          lineBreaks
          className="text-sm leading-relaxed text-foreground/75"
        />
      )}
    </div>
  );
}

export function ForkDecisionOption({
  option,
}: {
  option: { label: string; description?: string | undefined };
}) {
  const gt = useGT();
  const label = option.label.replace(/\s*\(recommended\)$/i, "") || option.label;
  const recommended = label !== option.label || /^recommended$/i.test(option.description ?? "");
  const detail =
    option.description &&
    option.description !== option.label &&
    !/^recommended$/i.test(option.description)
      ? option.description
      : null;
  return (
    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
      <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-sm font-medium text-foreground wrap-anywhere">{label}</span>
        {recommended && (
          <span className="inline-flex items-center gap-1 text-xs font-medium text-primary">
            <StarIcon aria-hidden className="size-3 fill-current" />
            {gt`Recommended`}
          </span>
        )}
      </span>
      {detail && (
        <span className="text-sm leading-5 sm:text-xs sm:leading-5 text-muted-foreground wrap-anywhere">
          {detail}
        </span>
      )}
    </span>
  );
}
