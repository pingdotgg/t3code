import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import { Code2Icon, EyeIcon } from "lucide-react";

import ChatMarkdown from "~/components/ChatMarkdown";
import { fileMarkdownBaseDir } from "~/components/files/FileMarkdownPreview";
import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { Spinner } from "~/components/ui/spinner";

export function DiffMarkdownToggle({
  filePath,
  pressed,
  onToggle,
}: {
  readonly filePath: string;
  readonly pressed: boolean;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  return (
    <SharedTooltipTrigger
      render={
        <Button
          size="icon-micro"
          variant={pressed ? "secondary" : "ghost-muted"}
          aria-label={pressed ? gt`Show markdown diff` : gt`Show rendered markdown`}
          aria-pressed={pressed}
          data-diff-markdown-toggle={filePath}
          onClick={(event) => {
            event.stopPropagation();
            onToggle();
          }}
        />
      }
      label={pressed ? gt`Show diff` : gt`Preview markdown`}
    >
      {pressed ? (
        <Code2Icon className="size-3" aria-hidden="true" />
      ) : (
        <EyeIcon className="size-3" aria-hidden="true" />
      )}
    </SharedTooltipTrigger>
  );
}

interface DiffMarkdownPreviewProps {
  readonly filePath: string;
  readonly markdown: string | null;
  readonly loading?: boolean;
  readonly cwd: string | undefined;
  readonly threadRef?: ScopedThreadRef | undefined;
  readonly environmentId?: EnvironmentId | undefined;
  readonly projectId?: ProjectId | undefined;
  readonly workspaceMutationId?: string | null | undefined;
}

export function DiffMarkdownPreview({
  filePath,
  markdown,
  loading = false,
  cwd,
  threadRef,
  environmentId,
  projectId,
  workspaceMutationId,
}: DiffMarkdownPreviewProps) {
  const gt = useGT();

  return (
    <div
      data-diff-markdown-preview={filePath}
      className="border-t border-border/40 bg-background px-6 py-4"
    >
      {loading ? (
        <div className="flex items-center justify-center gap-2 py-4 text-xs text-muted-foreground">
          <Spinner className="size-3.5" />
          <span>{gt`Loading markdown preview…`}</span>
        </div>
      ) : markdown === null || markdown.trim().length === 0 ? (
        <p className="py-2 text-center text-xs text-muted-foreground">{gt`Empty markdown file.`}</p>
      ) : (
        <ChatMarkdown
          text={markdown}
          cwd={cwd}
          imageBaseDir={cwd ? fileMarkdownBaseDir(cwd, filePath) : undefined}
          threadRef={threadRef}
          environmentId={environmentId}
          projectId={projectId}
          workspaceMutationId={workspaceMutationId}
          className="mx-auto max-w-4xl"
        />
      )}
    </div>
  );
}
