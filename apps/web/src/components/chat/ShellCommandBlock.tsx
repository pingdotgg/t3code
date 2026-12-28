import {
  commandHighlightLanguage,
  withVisibleControlCharacters,
} from "@t3tools/client-runtime/work-log/command-label";
import { toolDebugEnabled } from "@t3tools/client-runtime/work-log/item-detail";
import { msg, useGT, useMessages } from "gt-react";
import { Suspense, use, useId, useState, type ReactNode } from "react";

import { useRenderedAppearance } from "../../hooks/useTheme";
import { observeResize } from "../../lib/observeResize";
import { cn } from "../../lib/utils";
import { RenderErrorBoundary } from "../RenderErrorBoundary";
import { ToolStackTrace } from "./ToolStackTrace";
import {
  CodeBlock,
  CodeBlockHeader,
  CodeBlockContent,
  CodeBlockActions,
  CodeBlockCopyButton,
} from "../ui/code-block";
import { InlineButton } from "../ui/button";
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
function PlainWords({ code }: { code: string }) {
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

function HighlightedCommand({ code, theme }: { code: string; theme: "light" | "dark" }) {
  const { embeddedScripts } = use(loadEmbeddedScripts());
  const language = commandHighlightLanguage(code);
  const embedded = language === "shellscript" ? embeddedScripts(code) : [];
  return (
    <HighlightedTokens
      code={code}
      language={language}
      embedded={embedded}
      theme={theme}
      wordClassName={WORD_CLASS_NAME}
    />
  );
}

export function ShellCommandText({ code }: { code: string }) {
  const resolvedTheme = useRenderedAppearance();
  const plain = <PlainWords code={code} />;
  return (
    <RenderErrorBoundary fallback={plain} resetKeys={[code]}>
      <Suspense fallback={plain}>
        <HighlightedCommand code={code} theme={resolvedTheme} />
      </Suspense>
    </RenderErrorBoundary>
  );
}

function CollapsibleCommand({ code }: { code: string }) {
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
        <ShellCommandText code={code} />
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

export function ToolOutputBlock({
  command,
  status,
  output,
  failed,
  children,
}: {
  command?: string | undefined;
  status?: ReactNode;
  output?: string | (() => string) | null;
  failed?: boolean;
  children?: ReactNode;
}) {
  const m = useMessages();
  const gt = useGT();
  const code = withVisibleControlCharacters(command?.trim() ?? "");
  const block = (
    <CodeBlock variant={code || status ? "flat" : "default"} size="sm" dir="ltr">
      {code || status ? (
        <CodeBlockHeader>
          {code ? (
            <>
              <span aria-hidden className="font-mono text-muted-foreground select-none">
                $
              </span>
              <CollapsibleCommand code={code} />
            </>
          ) : null}
          {status}
        </CodeBlockHeader>
      ) : null}
      {output ? (
        <CodeBlockActions>
          <CodeBlockCopyButton value={output} label={gt`Copy output`} />
        </CodeBlockActions>
      ) : null}
      {children != null ? (
        <CodeBlockContent
          className={typeof output === "string" ? "max-h-64" : undefined}
          wrap
          role="region"
          aria-label={m(msg("Output"))}
        >
          {children}
        </CodeBlockContent>
      ) : null}
    </CodeBlock>
  );
  return failed && output && !code && toolDebugEnabled() ? (
    <ToolStackTrace text={typeof output === "string" ? output : output()} fallback={block}>
      {children}
    </ToolStackTrace>
  ) : (
    block
  );
}
