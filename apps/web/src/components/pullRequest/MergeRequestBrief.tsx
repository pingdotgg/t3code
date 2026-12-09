import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  selectEnvironmentQueryData,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { PullRequestRef, ScopedThreadRef, ThreadPullRequestLink } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { ExternalLinkIcon, ImageIcon, RefreshCwIcon } from "lucide-react";
import { useState } from "react";

import { openUrlInPreview } from "~/browser/openFileInPreview";
import { useThreadShell } from "~/state/entities";
import { previewEnvironment } from "~/state/preview";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { useEnvironmentQuerySelector } from "~/state/query";
import { textGenerate } from "~/state/textGeneration";
import { useAtomCommand } from "~/state/use-atom-command";
import { useKanbanStore } from "../kanban/kanbanStore";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import {
  mergeRequestBriefPrompt,
  mergeRequestImages,
  mergeRequestLinks,
  withoutDashes,
} from "./mergeRequestBrief.logic";

/**
 * A plain summary of the thread's open request, written by the thread's own model, with the
 * description's screenshots and links opening in the thread's browser.
 */
export function MergeRequestBrief(props: {
  readonly threadRef: ScopedThreadRef;
  readonly link: ThreadPullRequestLink;
  readonly reference: PullRequestRef;
}) {
  const { threadRef, link } = props;
  const gt = useGT();
  const messages = useMessages();
  const thread = useThreadShell(threadRef);
  const detailAtom = pullRequestEnvironment.detail({
    environmentId: threadRef.environmentId,
    input: props.reference,
  });
  const detail = useEnvironmentQuerySelector(detailAtom, selectEnvironmentQueryData);
  const cached = useKanbanStore((state) => state.mergeRequestSummaries[link.url] ?? null);
  const saveSummary = useKanbanStore((state) => state.saveMergeRequestSummary);
  const generate = useAtomCommand(textGenerate, { reportFailure: false });
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [brokenImages, setBrokenImages] = useState<ReadonlySet<string>>(new Set());

  const summary = cached !== null && cached.updatedAt === detail?.updatedAt ? cached.text : null;
  const images = detail === null ? [] : mergeRequestImages(detail.body, link.url);
  const links = detail === null ? [] : mergeRequestLinks(detail.body, images);
  const openInApp = (url: string) =>
    void openUrlInPreview({ threadRef, url, openPreview }).then((result) => {
      if (result._tag === "Failure") window.open(url, "_blank", "noopener,noreferrer");
    });

  const summarize = async () => {
    if (detail === null || thread === null || running) return;
    setRunning(true);
    setError(null);
    const result = await generate({
      environmentId: threadRef.environmentId,
      input: {
        prompt: mergeRequestBriefPrompt({
          title: detail.title,
          body: detail.body,
          sourceBranch: detail.headBranch,
          targetBranch: detail.baseBranch,
          changedFiles: detail.changedFiles,
          additions: detail.additions,
          deletions: detail.deletions,
        }),
        modelSelection: thread.modelSelection,
      },
    });
    setRunning(false);
    if (result._tag === "Failure") {
      setError(
        thrownErrorMessage(squashAtomCommandFailure(result), messages) ??
          gt`The summary could not be written.`,
      );
      return;
    }
    saveSummary(link.url, { updatedAt: detail.updatedAt, text: withoutDashes(result.value.text) });
  };

  return (
    <section aria-label={gt`Merge request summary`} className="flex flex-col gap-2 px-2 py-2">
      <div className="flex items-center gap-1">
        <h2 className="flex-1 text-xs font-medium text-muted-foreground">
          <T>Summary</T>
        </h2>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={summary === null ? gt`Write a summary` : gt`Write the summary again`}
          disabled={detail === null || thread === null || running}
          onClick={() => void summarize()}
        >
          {running ? <Spinner /> : <RefreshCwIcon />}
        </Button>
        <Button size="xs" variant="ghost" onClick={() => openInApp(link.url)}>
          <ExternalLinkIcon />
          <T>Open in browser</T>
        </Button>
      </div>
      {summary !== null ? (
        <p className="text-sm whitespace-pre-wrap text-foreground/85">{summary}</p>
      ) : (
        <Button
          size="sm"
          variant="outline"
          disabled={detail === null || thread === null || running}
          onClick={() => void summarize()}
        >
          {running ? <Spinner /> : null}
          <T>Summarize with the thread's model</T>
        </Button>
      )}
      {error !== null ? <p className="text-xs text-destructive-foreground">{error}</p> : null}
      {images.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {images.map((url) => (
            <button
              key={url}
              type="button"
              className="overflow-hidden rounded-sm border hover:border-foreground/30"
              aria-label={gt`Open the screenshot`}
              onClick={() => openInApp(url)}
            >
              {brokenImages.has(url) ? (
                // Uploads behind a sign-in do not load here; the browser has the session.
                <span className="flex size-16 items-center justify-center text-muted-foreground">
                  <ImageIcon className="size-4" />
                </span>
              ) : (
                <img
                  src={url}
                  alt=""
                  loading="lazy"
                  className="size-16 object-cover"
                  onError={() => setBrokenImages((current) => new Set([...current, url]))}
                />
              )}
            </button>
          ))}
        </div>
      ) : null}
      {links.length > 0 ? (
        <div className="flex flex-col items-start gap-0.5">
          {links.map((url) => (
            <button
              key={url}
              type="button"
              className="max-w-full truncate text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
              onClick={() => openInApp(url)}
            >
              {url}
            </button>
          ))}
        </div>
      ) : null}
    </section>
  );
}
