import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { lazy, Suspense, type ReactNode } from "react";

import { RenderErrorBoundary } from "../RenderErrorBoundary";
import { useOpenUiDraftReply } from "./OpenUiDraftReply";
import type { OpenUiLinkHost } from "./openUiLinks";
import { useOpenUiEnabled } from "./useOpenUiEnabled";

// Chats without a rich block never load the renderers, the parser or the chart code.
const LazyOpenUiBlock = lazy(() =>
  import("./OpenUiBlock").then((module) => ({ default: module.OpenUiBlock })),
);

/**
 * Wraps the code block of an `openui-lang` fence. With the Labs setting off it is the code block,
 * untouched; with it on, the block draws the program and falls back to that same code block.
 */
export function OpenUiFence({
  code,
  streaming,
  environmentId,
  links,
  children,
}: {
  code: string;
  streaming: boolean;
  environmentId: EnvironmentId | null;
  links: OpenUiLinkHost;
  children: ReactNode;
}) {
  const enabled = useOpenUiEnabled(environmentId);
  const draftReply = useOpenUiDraftReply();
  if (!enabled) return children;
  return (
    <RenderErrorBoundary resetKeys={[code]} fallback={children}>
      <Suspense fallback={children}>
        <LazyOpenUiBlock
          code={code}
          streaming={streaming}
          onDraftReply={draftReply ?? undefined}
          links={links}
        >
          {children}
        </LazyOpenUiBlock>
      </Suspense>
    </RenderErrorBoundary>
  );
}
