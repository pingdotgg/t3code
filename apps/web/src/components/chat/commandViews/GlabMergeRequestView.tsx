import type { GlabMergeRequestView as MergeRequestViewModel } from "@t3tools/shared/commandViews/types";
import { useGT } from "gt-react";
import { ArrowRightIcon, ExternalLinkIcon, GitBranchIcon } from "lucide-react";
import type { ComponentProps } from "react";

import { Badge } from "../../ui/badge";
import { InlineButton } from "../../ui/button";
import { resolveExternalWebLinkHref } from "../externalLinkContextMenu";
import { PipelineStatusBadge } from "./GlabPipelineView";

type Gt = ReturnType<typeof useGT>;
type BadgeVariant = NonNullable<ComponentProps<typeof Badge>["variant"]>;

function stateBadge(gt: Gt, state: string): { text: string; variant: BadgeVariant } {
  switch (state) {
    case "opened":
      return { text: gt("Open"), variant: "info" };
    case "merged":
      return { text: gt("Merged"), variant: "success" };
    case "closed":
      return { text: gt("Closed"), variant: "secondary" };
    default:
      return { text: state, variant: "secondary" };
  }
}

export function GlabMergeRequestView({ view }: { readonly view: MergeRequestViewModel }) {
  const gt = useGT();
  const state = stateBadge(gt, view.state);
  const href = resolveExternalWebLinkHref(view.webUrl);
  const pipelineHref = resolveExternalWebLinkHref(view.pipeline?.webUrl);
  return (
    <div className="space-y-1.5">
      <div className="flex min-w-0 items-baseline gap-2">
        <span className="shrink-0 font-mono text-muted-foreground">!{view.iid}</span>
        <span className="min-w-0 truncate text-sm font-medium text-foreground">{view.title}</span>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
        <Badge variant={state.variant}>{state.text}</Badge>
        {view.draft ? <Badge variant="outline">{gt("Draft")}</Badge> : null}
        {view.hasConflicts ? <Badge variant="warning">{gt("Conflicts")}</Badge> : null}
        {view.blockingDiscussionsResolved === false ? (
          <Badge variant="warning">{gt("Unresolved threads")}</Badge>
        ) : null}
        {view.sourceBranch || view.targetBranch ? (
          <span className="inline-flex min-w-0 items-center gap-1">
            <GitBranchIcon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
            {view.sourceBranch ? (
              <span className="truncate font-mono">{view.sourceBranch}</span>
            ) : null}
            {view.sourceBranch && view.targetBranch ? (
              <ArrowRightIcon aria-label={gt("into")} className="size-3 shrink-0 text-icon-muted" />
            ) : null}
            {view.targetBranch ? (
              <span className="shrink-0 font-mono">{view.targetBranch}</span>
            ) : null}
          </span>
        ) : null}
        {view.author ? <span>{view.author}</span> : null}
        {view.pipeline ? (
          <span className="inline-flex items-center gap-1.5">
            {pipelineHref ? (
              <InlineButton
                tone="muted"
                render={<a href={pipelineHref} target="_blank" rel="noreferrer" />}
              >
                {gt("Pipeline #{id}", { id: view.pipeline.id })}
              </InlineButton>
            ) : (
              <span>{gt("Pipeline #{id}", { id: view.pipeline.id })}</span>
            )}
            <PipelineStatusBadge status={view.pipeline.status} />
          </span>
        ) : null}
        {href ? (
          <InlineButton tone="muted" render={<a href={href} target="_blank" rel="noreferrer" />}>
            {gt("Open merge request")}
            <ExternalLinkIcon aria-hidden className="size-3 shrink-0" />
          </InlineButton>
        ) : null}
      </div>
    </div>
  );
}
