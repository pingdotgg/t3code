import type { BotId, EnvironmentId } from "@t3tools/contracts";
import { Link, Navigate, Outlet, useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ArrowUpRightIcon, BotIcon, PlusIcon } from "lucide-react";
import { useState } from "react";

import { isElectron } from "~/env";
import { botsEnvironment } from "~/state/bots";
import { useEnvironmentIdentities } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { useTeamRelayChatEnvironmentId } from "../teamRelay/teamRelayAvailability";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Button } from "../ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../ui/empty";
import { SidebarInset } from "../ui/sidebar";
import { Skeleton } from "../ui/skeleton";
import { BotEditorForm, EMPTY_BOT_DRAFT } from "./BotEditorForm";
import { BotHostChoice } from "./BotHosting";
import { buildBotRouteParams, useBotsEnabledEnvironmentIds } from "./botPresentation";

export function BotsLayout() {
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 flex-1 flex-col bg-background">
        <Outlet />
      </div>
    </SidebarInset>
  );
}

/** `/bots`: opens the first bot when one exists, else offers a clean create/enable landing page. */
export function BotsIndexPage() {
  const gt = useGT();
  const environmentIds = useBotsEnabledEnvironmentIds();
  const relayEnvironmentId = useTeamRelayChatEnvironmentId();
  const primaryEnvironmentId = environmentIds[0] ?? null;

  if (primaryEnvironmentId === null) {
    return (
      <>
        <WorkspacePageHeader electron={isElectron} className="relative bg-background">
          <WorkspaceBreadcrumb ariaLabel={gt`Bots breadcrumb`}>
            <WorkspaceBreadcrumbItem current>
              <h1 className="truncate">
                <T>Bots</T>
              </h1>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
        </WorkspacePageHeader>
        <Empty className="flex-1">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <BotIcon />
            </EmptyMedia>
            <EmptyTitle>
              <T>Bots are turned off</T>
            </EmptyTitle>
            <EmptyDescription>
              <T>
                Enable Bots in Settings → Labs to create named agents with fenced tools, routines,
                and skills.
              </T>
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button size="sm" render={<Link to="/settings/labs" />}>
              <T>Open Settings → Labs</T>
            </Button>
          </EmptyContent>
        </Empty>
      </>
    );
  }

  return (
    <BotsIndexBody
      key={primaryEnvironmentId}
      environmentId={primaryEnvironmentId}
      hasComms={relayEnvironmentId !== null}
    />
  );
}

function BotsIndexBody({
  environmentId,
  hasComms,
}: {
  readonly environmentId: EnvironmentId;
  readonly hasComms: boolean;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(botsEnvironment.list({ environmentId, input: {} }));
  const firstBot = query.data?.bots[0] ?? null;

  if (firstBot !== null) {
    return (
      <Navigate
        to="/bots/$environmentId/$botId"
        params={buildBotRouteParams(environmentId, firstBot.id)}
        replace
      />
    );
  }

  return (
    <>
      <WorkspacePageHeader electron={isElectron} className="relative bg-background">
        <WorkspaceBreadcrumb ariaLabel={gt`Bots breadcrumb`}>
          <WorkspaceBreadcrumbItem current>
            <h1 className="truncate">
              <T>Bots</T>
            </h1>
          </WorkspaceBreadcrumbItem>
        </WorkspaceBreadcrumb>
      </WorkspacePageHeader>
      {query.data === null && query.isPending ? (
        <div className="grid gap-3 p-6">
          <Skeleton className="h-10 w-64" />
          <Skeleton className="h-24 w-full max-w-lg" />
        </div>
      ) : (
        <Empty className="flex-1">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <BotIcon />
            </EmptyMedia>
            <EmptyTitle>
              <T>Create your first bot</T>
            </EmptyTitle>
            <EmptyDescription>
              <T>
                Give a bot a purpose, pick what it may use, and add routines or skills. New bots
                work on their own by default; each one shows exactly what it can do.
              </T>
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button size="sm" render={<Link to="/bots/new" />}>
                <PlusIcon className="size-4" />
                <T>New bot</T>
              </Button>
              {hasComms ? (
                <Button size="sm" variant="outline" render={<Link to="/bots/org" />}>
                  <T>Org team bots</T>
                  <ArrowUpRightIcon className="size-3.5" />
                </Button>
              ) : null}
            </div>
          </EmptyContent>
        </Empty>
      )}
    </>
  );
}

/** `/bots/new`: dedicated creation flow that drops straight into the new bot's hub on save. */
export function BotCreatePage({
  embedded = false,
  onCreated,
  onCancel,
}: {
  readonly embedded?: boolean;
  readonly onCreated?: (environmentId: EnvironmentId, botId: BotId) => void;
  readonly onCancel?: () => void;
} = {}) {
  const gt = useGT();
  const navigate = useNavigate();
  const environmentIds = useBotsEnabledEnvironmentIds();
  const identities = useEnvironmentIdentities();
  const environmentLabelById = new Map(
    identities.map((identity) => [identity.environmentId, identity.label] as const),
  );
  const [selectedEnvId, setSelectedEnvId] = useState<EnvironmentId | null>(null);
  const environmentId =
    selectedEnvId && environmentIds.includes(selectedEnvId)
      ? selectedEnvId
      : (environmentIds[0] ?? null);

  if (environmentId === null) {
    if (embedded) {
      return (
        <Empty className="flex-1">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <BotIcon />
            </EmptyMedia>
            <EmptyTitle>
              <T>Bots are turned off</T>
            </EmptyTitle>
            <EmptyDescription>
              <T>Enable Bots in Settings to create a bot on this server.</T>
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      );
    }
    return <Navigate to="/bots" replace />;
  }

  return (
    <>
      {!embedded ? (
        <WorkspacePageHeader electron={isElectron} className="relative bg-background">
          <WorkspaceBreadcrumb ariaLabel={gt`Bots breadcrumb`}>
            <WorkspaceBreadcrumbItem>
              <Link to="/bots" className="hover:text-foreground">
                <T>Bots</T>
              </Link>
            </WorkspaceBreadcrumbItem>
            <WorkspaceBreadcrumbItem current>
              <h1 className="truncate">
                <T>New bot</T>
              </h1>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
        </WorkspacePageHeader>
      ) : null}
      <div className="topbar-scroll-fade flex-1 overflow-y-auto">
        <WorkspacePageContainer className="gap-8">
          <div className="space-y-1 px-3 sm:px-4">
            <h2 className="text-lg font-semibold text-foreground">
              <T>Create a bot</T>
            </h2>
            <p className="text-sm text-muted-foreground">
              <T>
                A bot is a named Claude agent with its own thread, tool fence, routines and skills.
              </T>
            </p>
          </div>
          <BotEditorForm
            environmentId={environmentId}
            initial={EMPTY_BOT_DRAFT}
            wizard
            hostingControl={
              <BotHostChoice
                environmentIds={environmentIds}
                environmentId={environmentId}
                labelById={environmentLabelById}
                onChange={setSelectedEnvId}
              />
            }
            saveLabel={gt`Create bot`}
            onClose={() => (onCancel ? onCancel() : void navigate({ to: "/bots" }))}
            onSaved={(bot) =>
              onCreated
                ? onCreated(environmentId, bot.id)
                : void navigate({
                    to: "/bots/$environmentId/$botId",
                    params: buildBotRouteParams(environmentId, bot.id),
                    replace: true,
                  })
            }
          />
        </WorkspacePageContainer>
      </div>
    </>
  );
}
