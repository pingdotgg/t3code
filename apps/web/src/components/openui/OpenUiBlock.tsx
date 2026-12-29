import { Renderer } from "@openuidev/react-lang";
import { useGT } from "gt-react";
import { useState, type ReactNode } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { RenderErrorBoundary } from "../RenderErrorBoundary";
import { hubOpenUiLibrary } from "./hubOpenUiLibrary";
import { formatOpenUiDraft, type OpenUiActionStep } from "./openUiActions";
import { openOpenUiLink, type OpenUiClickModifiers, type OpenUiLinkHost } from "./openUiLinks";
import { checkOpenUiExpansion, judgeOpenUiProgram } from "./openUiProgram";
import { checkOpenUiSourceLimits, hasOpenUiRootStatement } from "./openUiSource";
import { OpenUiRuntimeProvider } from "./OpenUiRuntime";
import type { OpenUiDraftReply } from "./OpenUiDraftReply";

interface OpenUiBlockProps {
  readonly code: string;
  /** The reply is still arriving and this block's fence is not closed. */
  readonly streaming: boolean;
  readonly onDraftReply: OpenUiDraftReply | undefined;
  readonly links: OpenUiLinkHost;
  /** The plain code block, shown whenever the program cannot be drawn. */
  readonly children: ReactNode;
}

/**
 * Draws one `openui-lang` fence as cards. Anything that is off, from an oversized program to a
 * render error, leaves the code block as it was, with a note once the fence is complete.
 */
export function OpenUiBlock({ code, streaming, onDraftReply, links, children }: OpenUiBlockProps) {
  const gt = useGT();
  const [failedCode, setFailedCode] = useState<string | null>(null);
  const [drafted, setDrafted] = useState(false);

  const perform = useStableCallback((step: OpenUiActionStep, event: OpenUiClickModifiers) => {
    switch (step.type) {
      case "draft":
        if (onDraftReply?.(formatOpenUiDraft(step.draft))) setDrafted(true);
        return;
      case "open_url":
        void openOpenUiLink(links, step.url, event);
        return;
      case "inert":
        return;
    }
  });

  const limit = checkOpenUiSourceLimits(code) ?? checkOpenUiExpansion(code);
  if (streaming && (limit !== null || !hasOpenUiRootStatement(code))) return children;

  const plain = (
    <>
      {children}
      <div className="text-muted-foreground text-xs">{gt`Couldn't draw this block.`}</div>
    </>
  );
  if (!streaming && (limit !== null || judgeOpenUiProgram(code) !== null || failedCode === code)) {
    return plain;
  }

  return (
    <RenderErrorBoundary resetKeys={[code]} fallback={plain}>
      <div aria-busy={streaming} data-openui-block>
        <OpenUiRuntimeProvider
          value={{ canDraft: onDraftReply !== undefined, canOpenLinks: true, perform }}
        >
          <Renderer
            response={code}
            library={hubOpenUiLibrary}
            isStreaming={streaming}
            publishObservability={false}
            onError={(errors) => {
              if (!streaming && errors.some((error) => error.severity !== "warning")) {
                setFailedCode(code);
              }
            }}
          />
        </OpenUiRuntimeProvider>
        {drafted ? (
          <div role="status" className="text-muted-foreground text-xs">
            {gt`Drafted a reply. Review it in the composer, then send it.`}
          </div>
        ) : null}
      </div>
    </RenderErrorBoundary>
  );
}
