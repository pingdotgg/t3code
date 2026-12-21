import {
  commandHighlightLanguage,
  withVisibleControlCharacters,
} from "@t3tools/client-runtime/work-log/command-label";
import { msg, useGT, useMessages } from "gt-react";
import { Suspense, use, useId, useState, type ReactNode } from "react";

import { useRenderedAppearance } from "../../hooks/useTheme";
import { observeResize } from "../../lib/observeResize";
import { cn } from "../../lib/utils";
import { RenderErrorBoundary } from "../RenderErrorBoundary";
import { InlineButton } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { HighlightedTokens } from "./HighlightedTokens";

const WORD_CLASS_NAME = "[overflow-wrap:anywhere]";

let embeddedScriptsModule:
  | Promise<typeof import("@t3tools/client-runtime/work-log/embedded-scripts")>
  | undefined;
function loadEmbeddedScripts() {
  embeddedScriptsModule ??= import("@t3tools/client-runtime/work-log/embedded-scripts");
  return embeddedScriptsModule;
}

// Match highlighted layout to prevent reflow when the grammar arrives.
function PlainWords({ code, singleLine }: { code: string; singleLine: boolean }) {
  if (singleLine) return <>{code}</>;
  return code.split(/(\s+)/u).map((part, index) =>
    index % 2 === 1 || part === "" ? (
      part
    ) : (
      // oxlint-disable-next-line react/no-array-index-key -- positions are stable for one string
      <span key={index} className={WORD_CLASS_NAME}>
        {part}
      </span>
    ),
  );
}

function HighlightedCommand({
  code,
  theme,
  singleLine,
}: {
  code: string;
  theme: "light" | "dark";
  singleLine: boolean;
}) {
  const { embeddedScripts } = use(loadEmbeddedScripts());
  const language = commandHighlightLanguage(code);
  const embedded = language === "shellscript" ? embeddedScripts(code) : [];
  return (
    <HighlightedTokens
      code={code}
      language={language}
      embedded={embedded}
      theme={theme}
      {...(singleLine ? {} : { wordClassName: WORD_CLASS_NAME })}
    />
  );
}

function CollapsibleCommand({ code }: { code: string }) {
  const resolvedTheme = useRenderedAppearance();
  const plain = <PlainWords code={code} singleLine={false} />;
  const gt = useGT();
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  const [clipped, setClipped] = useState(false);
  const measure = (box: HTMLDivElement | null) => {
    if (!box) return;
    const update = () => setClipped(box.scrollHeight > box.clientHeight + 1);
    update();
    return observeResize(box, update);
  };
  return (
    <div className="min-w-0 flex-1">
      <div
        id={id}
        ref={measure}
        className={cn(
          "font-mono whitespace-pre-wrap wrap-anywhere text-foreground/85",
          !expanded && "line-clamp-4",
        )}
      >
        <RenderErrorBoundary fallback={plain} resetKeys={[code]}>
          <Suspense fallback={plain}>
            <HighlightedCommand code={code} theme={resolvedTheme} singleLine={false} />
          </Suspense>
        </RenderErrorBoundary>
      </div>
      {clipped || expanded ? (
        <InlineButton
          className="mt-1"
          tone="muted"
          aria-expanded={expanded}
          aria-controls={id}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? gt`Show less` : gt`Show more`}
        </InlineButton>
      ) : null}
    </div>
  );
}

export function ShellCommandBlock({
  command,
  singleLine = false,
  status,
  children,
}: {
  command: string | undefined;
  singleLine?: boolean;
  status?: ReactNode;
  children?: ReactNode;
}) {
  const m = useMessages();
  const resolvedTheme = useRenderedAppearance();
  const normalized = singleLine
    ? (command?.trim().replace(/\s*\r?\n\s*/g, " ") ?? "")
    : (command?.trim() ?? "");
  const code = withVisibleControlCharacters(normalized);
  if (singleLine) {
    if (!code) return null;
    const plain = <PlainWords code={code} singleLine />;
    const block = (
      <div className="min-w-0 truncate whitespace-nowrap text-foreground/85">
        <RenderErrorBoundary fallback={plain} resetKeys={[code]}>
          <Suspense fallback={plain}>
            <HighlightedCommand code={code} theme={resolvedTheme} singleLine />
          </Suspense>
        </RenderErrorBoundary>
      </div>
    );
    return (
      <SharedTooltipTrigger
        render={block}
        label={<span className="font-mono break-all">{code}</span>}
        side="top"
        className="max-w-[min(32rem,calc(100vw-2rem))] whitespace-normal"
      />
    );
  }
  return (
    <div className="overflow-hidden rounded-lg border border-border bg-code text-(length:--font-size-code,var(--text-xs)) select-text">
      {code || status ? (
        <div className="flex items-baseline gap-2 bg-foreground/5 px-3 py-1.5">
          {code ? (
            <>
              <span aria-hidden className="font-mono text-muted-foreground select-none">
                $
              </span>
              <CollapsibleCommand code={code} />
            </>
          ) : null}
          {status}
        </div>
      ) : null}
      <div
        role="region"
        aria-label={m(msg("Output"))}
        className="border-t border-border px-3 py-1.5 font-mono whitespace-pre-wrap wrap-anywhere first:border-t-0 empty:hidden"
      >
        {children}
      </div>
    </div>
  );
}
