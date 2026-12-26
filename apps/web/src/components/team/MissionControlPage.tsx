import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, useMessages, Var } from "gt-react";
import { ActivityIcon, CheckIcon, InboxIcon, RadioIcon, ServerIcon, UsersIcon } from "lucide-react";
import { useState } from "react";

import { RelativeTime } from "~/components/RelativeTime";
import { isElectron } from "~/env";
import { useProjects, useQuietThreadShells } from "~/state/entities";
import { useEnvironments } from "~/state/environments";
import { teamMeshEnvironment } from "~/state/teamMesh";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { THREAD_ACTIVITY_LABELS, threadActivity } from "../companyHub/companyPeople.logic";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SidebarInset } from "../ui/sidebar";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { MachineMeshPanel } from "./MachineMeshPanel";
import { MemberProvidersSection } from "./MemberProvidersSection";
import { TeamJoinLinksCard } from "./TeamJoinLinksCard";

type MissionTab = "live" | "mesh" | "byos";

/**
 * Live Mission Control: one real-time surface where humans, AI agents, and team machines come
 * together. Reads only lightweight thread shells and ephemeral presence (never eager transcripts).
 */
export function MissionControlPage() {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const { environments } = useEnvironments();
  const projects = useProjects();
  const allShells = useQuietThreadShells();
  const [tab, setTab] = useState<MissionTab>("live");

  const companyProjects = projects.filter((project) => project.isCompany === true);
  const defaultCompany = companyProjects[0] ?? projects[0] ?? null;
  const [selectedKey, setSelectedKey] = useState<string>(
    defaultCompany ? `${defaultCompany.environmentId}:${defaultCompany.id}` : "",
  );
  const activeCompany =
    companyProjects.find((p) => `${p.environmentId}:${p.id}` === selectedKey) ??
    projects.find((p) => `${p.environmentId}:${p.id}` === selectedKey) ??
    defaultCompany;

  const hubEnvironmentId = (activeCompany?.environmentId ??
    environments[0]?.environmentId ??
    null) as EnvironmentId | null;
  const companyProjectId = (activeCompany?.id ?? null) as ProjectId | null;

  const envNameById = new Map<string, string>(
    environments.map((env) => [env.environmentId, env.label]),
  );

  const liveThreads = allShells
    .filter(
      (thread) =>
        thread.archivedAt === null &&
        thread.source.deletedAt === null &&
        thread.source.lineage.relationshipToParent !== "subagent",
    )
    .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  const attentionThreads = liveThreads.filter((thread) => {
    const state = threadActivity(thread);
    return state === "approval" || state === "input" || state === "failed";
  });

  const activeThreads = liveThreads.filter((thread) => threadActivity(thread) === "working");

  const openThread = (thread: EnvironmentThreadShell) => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(thread.environmentId, thread.id)),
    });
  };

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <WorkspacePageHeader electron={isElectron} className="bg-background">
        <WorkspaceBreadcrumb ariaLabel={gt`Mission Control`} className="overflow-hidden">
          <WorkspaceBreadcrumbItem current>
            <h1 className="flex items-center gap-2 truncate">
              <RadioIcon className="size-4" aria-hidden />
              <T>Mission Control</T>
            </h1>
          </WorkspaceBreadcrumbItem>
        </WorkspaceBreadcrumb>
        <div className="ml-auto flex items-center gap-2">
          <ToggleGroup
            aria-label={gt`Mission Control view`}
            value={[tab]}
            onValueChange={(next) => {
              const v = next[0];
              if (v === "live" || v === "mesh" || v === "byos") setTab(v);
            }}
          >
            <Toggle value="live">
              <T>Live</T>
            </Toggle>
            <Toggle value="mesh">
              <T>Machines & Invites</T>
            </Toggle>
            <Toggle value="byos">
              <T>My Keys (BYOS)</T>
            </Toggle>
          </ToggleGroup>
        </div>
      </WorkspacePageHeader>

      <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-4 pt-4 pb-10 scrollbar-gutter-both">
        <div className="mx-auto flex w-full max-w-5xl flex-col gap-5">
          {companyProjects.length > 1 ? (
            <div className="flex flex-wrap items-center gap-1.5">
              {companyProjects.map((company) => {
                const key = `${company.environmentId}:${company.id}`;
                return (
                  <Button
                    key={key}
                    size="xs"
                    variant={activeCompany?.id === company.id ? "default" : "outline"}
                    onClick={() => setSelectedKey(key)}
                  >
                    {company.title}
                  </Button>
                );
              })}
            </div>
          ) : null}

          {hubEnvironmentId !== null ? (
            <LivePresenceBanner environmentId={hubEnvironmentId} />
          ) : null}

          {tab === "live" ? (
            <>
              {hubEnvironmentId !== null ? (
                <ThreadInboxSection
                  environmentId={hubEnvironmentId}
                  onOpenThreadId={(threadId) =>
                    void navigate({
                      to: "/$environmentId/$threadId",
                      params: buildThreadRouteParams(scopeThreadRef(hubEnvironmentId, threadId)),
                    })
                  }
                />
              ) : null}

              <section className="flex flex-col gap-2.5">
                <div className="flex items-center gap-2">
                  <ActivityIcon className="size-4 text-muted-foreground" aria-hidden />
                  <h2 className="text-sm font-medium">
                    <T>
                      Needs attention (<Var>{attentionThreads.length}</Var>)
                    </T>
                  </h2>
                </div>
                {attentionThreads.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    <T>No blocked agents or pending approvals across connected machines.</T>
                  </p>
                ) : (
                  <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                    {attentionThreads.slice(0, 12).map((thread) => (
                      <ThreadRunCard
                        key={`${thread.environmentId}:${thread.id}`}
                        thread={thread}
                        machineName={envNameById.get(thread.environmentId) ?? thread.environmentId}
                        statusLabel={messages(THREAD_ACTIVITY_LABELS[threadActivity(thread)])}
                        onOpen={() => openThread(thread)}
                      />
                    ))}
                  </div>
                )}
              </section>

              <section className="flex flex-col gap-2.5">
                <div className="flex items-center gap-2">
                  <ServerIcon className="size-4 text-muted-foreground" aria-hidden />
                  <h2 className="text-sm font-medium">
                    <T>
                      Running across the fleet (<Var>{activeThreads.length}</Var>)
                    </T>
                  </h2>
                </div>
                {activeThreads.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    <T>No active agent turns right now. Recent team threads appear below.</T>
                  </p>
                ) : (
                  <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                    {activeThreads.slice(0, 18).map((thread) => (
                      <ThreadRunCard
                        key={`${thread.environmentId}:${thread.id}`}
                        thread={thread}
                        machineName={envNameById.get(thread.environmentId) ?? thread.environmentId}
                        statusLabel={messages(THREAD_ACTIVITY_LABELS[threadActivity(thread)])}
                        onOpen={() => openThread(thread)}
                      />
                    ))}
                  </div>
                )}
              </section>

              <section className="flex flex-col gap-2.5">
                <h2 className="text-sm font-medium text-muted-foreground">
                  <T>Recent across all machines</T>
                </h2>
                <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                  {liveThreads.slice(0, 15).map((thread) => (
                    <ThreadRunCard
                      key={`${thread.environmentId}:${thread.id}`}
                      thread={thread}
                      machineName={envNameById.get(thread.environmentId) ?? thread.environmentId}
                      statusLabel={messages(THREAD_ACTIVITY_LABELS[threadActivity(thread)])}
                      onOpen={() => openThread(thread)}
                    />
                  ))}
                </div>
              </section>
            </>
          ) : tab === "mesh" ? (
            hubEnvironmentId !== null && companyProjectId !== null ? (
              <div className="flex flex-col gap-4">
                <TeamJoinLinksCard environmentId={hubEnvironmentId} projectId={companyProjectId} />
                <MachineMeshPanel
                  hubEnvironmentId={hubEnvironmentId}
                  projectId={companyProjectId}
                />
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">
                <T>Create or open a company workspace first to manage team links and machines.</T>
              </p>
            )
          ) : hubEnvironmentId !== null ? (
            <MemberProvidersSection environmentId={hubEnvironmentId} />
          ) : null}
        </div>
      </div>
    </SidebarInset>
  );
}

function LivePresenceBanner(props: { readonly environmentId: EnvironmentId }) {
  const presenceResult = useAtomValue(
    teamMeshEnvironment.presence({
      environmentId: props.environmentId,
      input: {},
    }),
  );
  const online = AsyncResult.getOrElse(presenceResult, () => null)?.online ?? [];
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border/70 bg-background/60 px-3 py-2 text-xs">
      <div className="flex items-center gap-1.5 font-medium">
        <UsersIcon className="size-3.5 text-muted-foreground" aria-hidden />
        <T>
          Online now (<Var>{online.length}</Var>)
        </T>
      </div>
      {online.length === 0 ? (
        <span className="text-muted-foreground">
          <T>You are live on this hub.</T>
        </span>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          {online.map((person) => (
            <Badge key={person.sessionId} variant="secondary">
              {person.name}
            </Badge>
          ))}
        </div>
      )}
    </div>
  );
}

function ThreadInboxSection(props: {
  readonly environmentId: EnvironmentId;
  readonly onOpenThreadId: (threadId: EnvironmentThreadShell["id"]) => void;
}) {
  const inboxResult = useAtomValue(
    teamMeshEnvironment.threadInbox({
      environmentId: props.environmentId,
      input: {},
    }),
  );
  const resolveItem = useAtomCommand(teamMeshEnvironment.resolveThreadInbox, {
    label: "resolve sent thread",
  });
  const items = AsyncResult.getOrElse(inboxResult, () => null)?.items ?? [];
  if (items.length === 0) return null;

  return (
    <section className="flex flex-col gap-2 rounded-lg border border-border/70 bg-card/70 p-3">
      <div className="flex items-center gap-1.5 text-sm font-medium">
        <InboxIcon className="size-4" aria-hidden />
        <T>
          Sent to you (<Var>{items.length}</Var>)
        </T>
      </div>
      <div className="flex flex-col gap-2">
        {items.map((item) => (
          <div
            key={item.id}
            className="flex flex-wrap items-center gap-2 rounded-md border border-border/60 bg-background px-3 py-2 text-xs"
          >
            <div className="min-w-0 flex-1">
              <div className="truncate font-medium">{item.threadTitle}</div>
              <div className="text-muted-foreground">
                <T>
                  From <Var>{item.fromName}</Var>
                </T>
                {item.note ? ` · ${item.note}` : ""}
              </div>
            </div>
            <Button size="xs" onClick={() => props.onOpenThreadId(item.threadId)}>
              <T>Open & co-prompt</T>
            </Button>
            <Button
              size="xs"
              variant="ghost"
              onClick={() =>
                void resolveItem({
                  environmentId: props.environmentId,
                  input: { inboxId: item.id },
                })
              }
            >
              <CheckIcon aria-hidden />
              <T>Done</T>
            </Button>
          </div>
        ))}
      </div>
    </section>
  );
}

function ThreadRunCard(props: {
  readonly thread: EnvironmentThreadShell;
  readonly machineName: string;
  readonly statusLabel: string;
  readonly onOpen: () => void;
}) {
  return (
    <button
      type="button"
      onClick={props.onOpen}
      className="flex min-w-0 cursor-pointer flex-col items-start gap-1.5 rounded-lg border border-border/70 bg-background/70 px-3 py-2.5 text-left outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <div className="flex w-full items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{props.thread.title}</span>
        <Badge variant="outline">{props.statusLabel}</Badge>
      </div>
      <div className="flex w-full items-center gap-2 text-xs text-muted-foreground">
        <span className="truncate">{props.machineName}</span>
        <span className="ml-auto shrink-0">
          <RelativeTime timestamp={props.thread.updatedAt} />
        </span>
      </div>
    </button>
  );
}
