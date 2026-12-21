import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, IssueDetail, ProjectId } from "@t3tools/contracts";
import { T, Var } from "gt-react";
import type { ComponentPropsWithoutRef, ReactElement, ReactNode } from "react";

import { RelativeTime } from "~/components/RelativeTime";
import { useProjects } from "~/state/entities";
import { issueTrackerEnvironment } from "~/state/issueTrackers";
import { environmentPresentations } from "~/state/presentation";
import { useEnvironmentQueryData } from "~/state/query";
import { textDirection } from "~/textDirection";

import { IssueLinkPreview } from "../issue/IssueLinkPreview";
import { issueStatePresentation } from "../issue/issuePresentation";
import { PullRequestActorAvatar } from "../pullRequest/pullRequestPresentation";
import { resolveJiraIssueRef } from "./threadLinks";

export function JiraLinkPreview({
  environmentId,
  href,
  preferredProjectId,
  link,
  fallback,
}: {
  environmentId: EnvironmentId;
  href: string;
  preferredProjectId: ProjectId | undefined;
  link: ReactElement<ComponentPropsWithoutRef<"a">>;
  fallback: ReactNode;
}) {
  const offersIssues = useAtomValue(
    environmentPresentations.serverConfigsAtom,
    (configs) => configs.get(environmentId)?.environment.capabilities.issues === true,
  );
  const projects = useProjects();
  const trackers =
    useEnvironmentQueryData(
      offersIssues ? issueTrackerEnvironment.connections({ environmentId, input: {} }) : null,
    ) ?? undefined;
  const ref = resolveJiraIssueRef({
    url: href,
    projectIds: projects
      .filter((project) => project.environmentId === environmentId)
      .map((project) => project.id),
    preferredProjectId,
    trackers,
  });
  if (ref === null) return fallback;
  return (
    <IssueLinkPreview
      link={link}
      originalUrl={href}
      target={{ environmentId, input: ref }}
      renderBody={(detail) => <JiraIssueCardBody detail={detail} />}
    />
  );
}

function JiraIssueCardBody({ detail }: { detail: IssueDetail }) {
  const state = issueStatePresentation(detail.state);
  const assignee = detail.assignees[0] ?? null;
  const updatedAt = <RelativeTime timestamp={detail.updatedAt} />;
  return (
    <div className="min-w-0">
      <div className="flex min-w-0 items-center gap-1.5 text-2xs text-muted-foreground">
        <span className="shrink-0">{detail.displayKey}</span>
        <span aria-hidden>·</span>
        <span className="inline-flex min-w-0 items-center gap-1">
          <state.Icon aria-hidden className={`size-3 shrink-0 ${state.toneClassName}`} />
          <span className="truncate">{state.label}</span>
        </span>
      </div>
      <p
        dir={textDirection(detail.title)}
        className="mt-1 text-sm font-medium leading-snug text-foreground text-pretty"
      >
        {detail.title}
      </p>
      <div className="mt-2 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
        <PullRequestActorAvatar actor={assignee} className="size-4" />
        <span className="min-w-0 truncate">
          {assignee === null ? <T>Unassigned</T> : assignee.name || assignee.login}
        </span>
        <span aria-hidden>·</span>
        <span className="shrink-0">
          <T>
            updated <Var>{updatedAt}</Var>
          </T>
        </span>
      </div>
    </div>
  );
}
