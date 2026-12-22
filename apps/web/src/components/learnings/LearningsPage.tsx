import { EnvironmentId } from "@t3tools/contracts";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { MoonStarIcon } from "lucide-react";

import { isElectron } from "~/env";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { PageEmptyState } from "../PageEmptyState";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset } from "../ui/sidebar";
import { useEnvironmentsStarting } from "../workflows/useWorkflowEnvironmentIds";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { LearningsView } from "./LearningsView";

export interface LearningsSearch {
  readonly env?: string | undefined;
}

export function LearningsPage() {
  const search = useSearch({ from: "/_chat/learnings" });
  const navigate = useNavigate();
  const gt = useGT();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();
  const connected = environments.filter(({ connection }) => connection.phase === "connected");
  const available = connected.filter(
    ({ serverConfig }) => serverConfig?.environment.capabilities.dreaming === true,
  );
  const asked = search.env === undefined ? null : EnvironmentId.make(search.env);
  // An environment the address names is kept while it is away, rather than showing another's.
  const environment =
    asked !== null
      ? available.find(({ environmentId }) => environmentId === asked)
      : (available.find(({ environmentId }) => environmentId === primaryEnvironmentId) ??
        available[0]);
  const starting = useEnvironmentsStarting(asked) && environment === undefined;
  const askedLabel =
    environments.find(({ environmentId }) => environmentId === asked)?.label ?? asked ?? "";
  const unsupported =
    asked === null
      ? connected.length > 0
      : connected.some(({ environmentId }) => environmentId === asked);

  return (
    <SidebarInset
      {...workspaceAreaProps("learnings", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b">
          <WorkspaceBreadcrumb ariaLabel={gt`Learnings breadcrumb`} className="flex-1">
            <WorkspaceBreadcrumbItem current>
              <h1 className="truncate">
                <T context="what agents learned from past threads">Learnings</T>
              </h1>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
          {available.length > 1 || (available.length > 0 && environment === undefined) ? (
            <Select
              value={environment?.environmentId ?? asked}
              onValueChange={(env) => {
                if (env !== null)
                  void navigate({ to: "/learnings", search: { env }, replace: true });
              }}
            >
              <SelectTrigger
                size="sm"
                className="w-auto max-w-72"
                aria-label={gt({ context: "a T3 Code server to pick" })`Environment`}
              >
                <SelectValue>{environment?.label ?? askedLabel}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {available.map(({ environmentId, label }) => (
                  <SelectItem key={environmentId} value={environmentId}>
                    {label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : null}
        </WorkspacePageHeader>
        {environment !== undefined ? (
          <LearningsView
            key={environment.environmentId}
            environmentId={environment.environmentId}
            dreaming={
              environment.serverConfig?.settings.dreamingEnabled !== true
                ? "off"
                : environment.serverConfig.settings.dreamingModelSelection === null
                  ? "no-model"
                  : "on"
            }
          />
        ) : starting ? (
          <p className="p-6 text-sm text-muted-foreground" role="status">
            <T>Loading learnings…</T>
          </p>
        ) : (
          <div className="flex min-h-0 flex-1 items-center justify-center p-6">
            {unsupported ? (
              <PageEmptyState
                icon={<MoonStarIcon />}
                title={gt`This server has no learnings`}
                description={gt`Update T3 Code on this server to use Dreaming.`}
              />
            ) : asked !== null ? (
              <PageEmptyState
                icon={<MoonStarIcon />}
                title={gt`${{ name: askedLabel }} is not connected`}
                description={gt`Its learnings show again when it reconnects.`}
              />
            ) : (
              <PageEmptyState
                icon={<MoonStarIcon />}
                title={gt`No environment connected`}
                description={gt`Connect an environment to see its learnings.`}
              />
            )}
          </div>
        )}
      </div>
    </SidebarInset>
  );
}
