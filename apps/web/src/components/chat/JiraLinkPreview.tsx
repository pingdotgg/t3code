import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import type { ComponentPropsWithoutRef, ReactElement, ReactNode } from "react";

import { useProjects } from "~/state/entities";
import { issueTrackerEnvironment } from "~/state/issueTrackers";
import { environmentPresentations } from "~/state/presentation";
import { useEnvironmentQueryData } from "~/state/query";

import { IssueLinkPreview } from "../issue/IssueLinkPreview";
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
  return <IssueLinkPreview link={link} originalUrl={href} target={{ environmentId, input: ref }} />;
}
