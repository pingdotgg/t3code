import type { GitHistoryFile } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { PanelLeftIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "../ui/button";
import { PortalContainerProvider } from "../ui/portal-container";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { GitDiffViewer } from "./GitDiffViewer";
import { openGitHistoryWindow, type HistoryTarget, type ReviewSelection } from "./windows";

function ReviewFileList({
  files,
  selectedPath,
  onSelect,
}: {
  readonly files: readonly GitHistoryFile[];
  readonly selectedPath: string;
  readonly onSelect: (path: string) => void;
}) {
  return (
    <>
      {files.map((file) => (
        <button
          key={file.path}
          type="button"
          aria-pressed={selectedPath === file.path}
          onClick={() => onSelect(file.path)}
          className="flex w-full min-w-0 items-center gap-2 px-3 py-1.5 text-left text-xs hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring aria-pressed:bg-accent"
        >
          <span className="w-6 shrink-0 font-mono text-2xs font-semibold text-muted-foreground">
            {file.status[0]}
          </span>
          <span dir="ltr" className="min-w-0 flex-1 truncate">
            {file.oldPath ? `${file.oldPath} → ` : ""}
            {file.path}
          </span>
        </button>
      ))}
    </>
  );
}

export function DiffReview({
  target,
  review,
  container,
}: {
  readonly target: HistoryTarget;
  readonly review: ReviewSelection;
  readonly container: HTMLElement;
}) {
  const gt = useGT();
  const [showFiles, setShowFiles] = useState(true);
  const files = review.detail ? review.detail.files : review.compare.files;
  const truncated = review.detail ? review.detail.truncated : Boolean(review.compare.truncated);
  const titleLabel = review.detail
    ? review.detail.commit.sha.slice(0, 8)
    : review.compare.titleLabel;
  const currentFile = files.find((item) => item.path === review.path);

  const select = (nextPath: string) => {
    if (review.detail) {
      openGitHistoryWindow(target, { detail: review.detail, path: nextPath });
    } else {
      openGitHistoryWindow(target, {
        compare: { ...review.compare, path: nextPath },
        path: nextPath,
      });
    }
  };

  return (
    <PortalContainerProvider value={container}>
      <SharedTooltipProvider>
        <main className="flex h-screen min-h-0 flex-col bg-background text-foreground">
          <h1 className="sr-only">{review.path}</h1>
          <div className="flex min-h-0 flex-1">
            {showFiles ? (
              <nav aria-label={gt("Files")} className="w-64 shrink-0 overflow-auto border-e py-1">
                <ReviewFileList files={files} selectedPath={review.path} onSelect={select} />
              </nav>
            ) : null}
            <div className="min-w-0 flex-1 overflow-hidden">
              <GitDiffViewer
                key={JSON.stringify([
                  review.detail?.commit.sha ?? review.compare?.revision ?? null,
                  review.detail?.parent ?? review.compare?.parent ?? null,
                  review.compare?.workingTree ?? false,
                  review.compare?.stashRef ?? null,
                  review.path,
                ])}
                source={{
                  target,
                  path: review.path,
                  oldPath: currentFile?.oldPath ?? null,
                  status: currentFile?.status,
                  ...(review.detail
                    ? {
                        revision: review.detail.commit.sha,
                        parent: review.detail.parent,
                      }
                    : {
                        ...(review.compare.revision !== undefined
                          ? { revision: review.compare.revision }
                          : {}),
                        ...(review.compare.parent !== undefined
                          ? { parent: review.compare.parent }
                          : {}),
                        ...(review.compare.workingTree ? { workingTree: true } : {}),
                        ...(review.compare.stashRef ? { stashRef: review.compare.stashRef } : {}),
                      }),
                }}
                files={files}
                truncatedFiles={truncated}
                onSelectFile={select}
                headerLeading={
                  <div className="flex items-center gap-1.5 pe-1">
                    <Button
                      size="xs"
                      variant="ghost"
                      aria-expanded={showFiles}
                      onClick={() => setShowFiles((prev) => !prev)}
                    >
                      <PanelLeftIcon aria-hidden />
                      {gt("Files")}
                    </Button>
                    <code className="text-xs text-muted-foreground">{titleLabel}</code>
                  </div>
                }
              />
            </div>
          </div>
        </main>
      </SharedTooltipProvider>
    </PortalContainerProvider>
  );
}
