import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { msg, useMessages } from "gt-react";

import { useClientSettings } from "~/hooks/useSettings";
import { useProjectIconFallbacks } from "~/state/projects";
import { ProjectFavicon } from "../ProjectFavicon";

import type { MessageResolver } from "../../i18n/messages";
import { useProject, useThreadWorkspace } from "../../state/entities";
import { DiscoveryListRow } from "../ui/discovery-list";

import { PreviewFaviconIcon } from "./PreviewFaviconIcon";
import type { PreviewableServer } from "./useDiscoveredLocalServers";

interface Props {
  threadRef: ScopedThreadRef;
  server: PreviewableServer;
  onOpen: () => void;
}

export function PreviewLocalServerCard({ threadRef, server, onOpen }: Props) {
  const m = useMessages();
  const ownerId = server.terminal?.threadId ?? server.agent?.threadId;
  const workspace = useThreadWorkspace(
    ownerId ? scopeThreadRef(threadRef.environmentId, ownerId) : null,
  );
  const project = useProject(
    workspace ? scopeProjectRef(threadRef.environmentId, workspace.projectId) : null,
  );
  const groupingSettings = useClientSettings(selectProjectGroupingSettings);
  const iconFallbacks = useProjectIconFallbacks(project, groupingSettings);
  const worktreePath =
    project && workspace?.worktreePath !== project.workspaceRoot ? workspace?.worktreePath : null;
  const worktreeName = worktreePath?.split(/[\\/]/).filter(Boolean).at(-1);
  const label = project?.title ?? describeServer(server, m);
  return (
    <DiscoveryListRow
      onClick={onOpen}
      icon={
        project ? (
          <ProjectFavicon
            project={project}
            fallbackProjects={iconFallbacks}
            className="size-7 shrink-0"
          />
        ) : (
          <PreviewFaviconIcon threadRef={threadRef} url={server.requestedUrl} />
        )
      }
      title={worktreeName ? `${label} · ${worktreeName}` : label}
      description={`${server.host}:${server.port}`}
    />
  );
}

function describeServer(server: PreviewableServer, resolve: MessageResolver): string {
  if (server.processName) return server.processName;
  return resolve(msg({ context: "a local server is listening on a port" })`Listening`);
}
