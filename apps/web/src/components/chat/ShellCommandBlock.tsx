import {
  commandHighlightLanguage,
  withVisibleControlCharacters,
} from "@t3tools/client-runtime/work-log/command-label";
import { Suspense, use } from "react";

import { useRenderedAppearance } from "../../hooks/useTheme";
import { cn } from "../../lib/utils";
import { RenderErrorBoundary } from "../RenderErrorBoundary";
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

export function ShellCommandBlock({
  command,
  singleLine = false,
}: {
  command: string;
  singleLine?: boolean;
}) {
  const resolvedTheme = useRenderedAppearance();
  const normalized = singleLine ? command.trim().replace(/\s*\r?\n\s*/g, " ") : command.trim();
  const code = withVisibleControlCharacters(normalized);
  if (!code) return null;
  const plain = <PlainWords code={code} singleLine={singleLine} />;
  const block = (
    <div className={cn("text-foreground/85", singleLine && "min-w-0 truncate whitespace-nowrap")}>
      <RenderErrorBoundary fallback={plain} resetKeys={[code]}>
        <Suspense fallback={plain}>
          <HighlightedCommand code={code} theme={resolvedTheme} singleLine={singleLine} />
        </Suspense>
      </RenderErrorBoundary>
    </div>
  );
  if (!singleLine) return block;
  return (
    <SharedTooltipTrigger
      render={block}
      label={<span className="font-mono break-all">{code}</span>}
      side="top"
      className="max-w-[min(32rem,calc(100vw-2rem))] whitespace-normal"
    />
  );
}
