import { ExtensionRouteView } from "../../extensions/ExtensionRouteView";
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { teamRelayConversationKey } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { lazy, Suspense } from "react";

import { ComposerHandleContext } from "../../composerHandleContext";
import type { SideChatParentPanel } from "../../lib/sideChatPane";
import { useQuietThreadShell } from "../../state/entities";
import { environmentUnreachableAtom } from "../../state/presentation";
import { useEnvironmentShellStatus } from "../../state/shell";
import { environmentThreadShells, useEnvironmentThread } from "../../state/threads";
import {
  isThreadRouteSnapshotAuthoritative,
  resolveThreadRouteRenderState,
} from "../../threadRoutes";
import { BotComputerPage } from "../bots/BotComputerTab";
import { BotHubPage } from "../bots/BotHubPage";
import { BotCreatePage } from "../bots/BotsWorkspace";
import ChatView from "../ChatView";
import { BackgroundThreadContext } from "../chat/backgroundThread";
import { CommsEmbeddedHost, OrgBotsPage } from "../comms/CommsPage";
import { CommsBotsTab, CommsComplianceTab, CommsOrgTab, CommsPeopleTab } from "../comms/CommsTabs";
import { useTeamRelayChatEnvironmentId } from "../teamRelay/teamRelayAvailability";
import { TeamRelayChat } from "../teamRelay/TeamRelayChatPage";
import { ThreadRouteView, useOpenThreadFamily } from "../ThreadRouteView";
import { Button } from "../ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { Skeleton } from "../ui/skeleton";
import { EmbeddedSettingsPane } from "./EmbeddedSettingsPane";
import type { PaneTarget } from "./paneTargets";

const PullRequestsPage = lazy(() =>
  import("../pullRequest/PullRequestsPage").then((m) => ({ default: m.PullRequestsPage })),
);
const IssuesPage = lazy(() =>
  import("../issue/IssuesPage").then((m) => ({ default: m.IssuesPage })),
);
const UsagePage = lazy(() => import("../usage/UsagePage").then((m) => ({ default: m.UsagePage })));
const WorkflowsPage = lazy(() =>
  import("../workflows/WorkflowsPage").then((m) => ({ default: m.WorkflowsPage })),
);

function SecondaryThreadPaneBody({
  target,
  onPromoteToPrimary,
  onGoBack,
  canGoBack,
  onClose,
}: {
  readonly target: Extract<PaneTarget, { kind: "thread" }>;
  readonly onPromoteToPrimary: () => void;
  readonly onGoBack: () => void;
  readonly canGoBack: boolean;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const threadRef = scopeThreadRef(target.environmentId, target.threadId);
  const shell = useQuietThreadShell(threadRef);
  const bootstrapComplete = isThreadRouteSnapshotAuthoritative(
    useEnvironmentShellStatus(threadRef.environmentId),
  );
  const unreachable = useAtomValue(environmentUnreachableAtom(threadRef.environmentId));
  const unlistedDetail = useEnvironmentThread(
    shell === null ? threadRef.environmentId : null,
    shell === null ? threadRef.threadId : null,
  );
  useOpenThreadFamily(threadRef, bootstrapComplete && shell === null);
  const hiddenKeys = useAtomValue(environmentThreadShells.hiddenThreadKeysAtom);
  const renderState = resolveThreadRouteRenderState({
    bootstrapComplete,
    serverThreadExists: shell !== null,
    serverThreadDeleted: shell?.deletedAt != null,
    unlistedThreadDetail: unlistedDetail,
    draftThreadExists: false,
    environmentUnreachable: unreachable,
  });
  const hidden = hiddenKeys.has(threadKey(threadRef));

  if (renderState === "unreachable") {
    return (
      <Empty className="flex-1">
        <EmptyHeader>
          <EmptyTitle>
            <T>Environment offline</T>
          </EmptyTitle>
          <EmptyDescription>
            <T>This thread is on an environment this app is not connected to.</T>
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Button render={<Link to="/settings/connections" />} size="sm">
              {gt`Choose environment`}
            </Button>
            <Button size="sm" variant="outline" onClick={onClose}>
              <T>Close pane</T>
            </Button>
          </div>
        </EmptyContent>
      </Empty>
    );
  }

  if (renderState === "missing" || hidden) {
    return (
      <Empty className="flex-1">
        <EmptyHeader>
          <EmptyTitle>
            <T>Thread unavailable</T>
          </EmptyTitle>
          <EmptyDescription>
            <T>This thread is no longer available.</T>
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <div className="flex items-center gap-2">
            {canGoBack ? (
              <Button size="sm" variant="outline" onClick={onGoBack}>
                <T>Back</T>
              </Button>
            ) : null}
            <Button size="sm" variant="outline" onClick={onClose}>
              <T>Close pane</T>
            </Button>
          </div>
        </EmptyContent>
      </Empty>
    );
  }

  if (renderState === "loading" && shell === null) {
    return (
      <p className="p-4 text-sm text-muted-foreground" role="status">
        {gt`Loading the thread…`}
      </p>
    );
  }

  const panel: SideChatParentPanel = {
    hostRef: threadRef,
    openToolDiff: onPromoteToPrimary,
    runShellCommand: onPromoteToPrimary,
  };

  return (
    <BackgroundThreadContext value>
      <ComposerHandleContext value={null}>
        <ChatView
          environmentId={threadRef.environmentId}
          threadId={threadRef.threadId}
          routeKind="server"
          embedded={panel}
        />
      </ComposerHandleContext>
    </BackgroundThreadContext>
  );
}

function PaneLoadingFallback() {
  return (
    <div className="grid gap-3 p-6">
      <Skeleton className="h-8 w-48" />
      <Skeleton className="h-32 w-full" />
    </div>
  );
}

/**
 * Renders any PaneTarget cleanly inside WorkspacePaneFrame without duplicating SidebarInset or
 * AppRouteModal wrappers.
 */
export function PaneContentRenderer({
  target,
  isPrimaryCodePane,
  isSplit,
  background,
  onNavigateInPane,
  onPromoteToPrimary,
  onGoBack,
  canGoBack,
  onClose,
}: {
  readonly target: PaneTarget;
  readonly isPrimaryCodePane: boolean;
  readonly isSplit: boolean;
  readonly background: boolean;
  readonly onNavigateInPane: (next: PaneTarget) => void;
  readonly onPromoteToPrimary: () => void;
  readonly onGoBack: () => void;
  readonly canGoBack: boolean;
  readonly onClose: () => void;
}) {
  const fallbackRelayEnvId = useTeamRelayChatEnvironmentId();

  switch (target.kind) {
    case "thread": {
      if (isPrimaryCodePane) {
        return (
          <ThreadRouteView
            target={{
              kind: "server",
              threadRef: scopeThreadRef(target.environmentId, target.threadId),
            }}
            background={background}
            hosted
          />
        );
      }
      return (
        <SecondaryThreadPaneBody
          target={target}
          onPromoteToPrimary={onPromoteToPrimary}
          onGoBack={onGoBack}
          canGoBack={canGoBack}
          onClose={onClose}
        />
      );
    }

    case "draft":
      return (
        <ThreadRouteView
          target={{ kind: "draft", draftId: target.draftId }}
          background={background}
          hosted
        />
      );

    case "messaging-chat": {
      const envId = target.environmentId || fallbackRelayEnvId;
      return (
        <CommsEmbeddedHost environmentId={envId} embedded={isSplit}>
          {envId ? (
            <TeamRelayChat
              key={envId}
              environmentId={envId}
              conversationKeyOverride={target.conversationKey}
              onSelectConversation={(next) =>
                onNavigateInPane({
                  kind: "messaging-chat",
                  environmentId: envId,
                  conversationKey: next ? teamRelayConversationKey(next) : "",
                })
              }
            />
          ) : null}
        </CommsEmbeddedHost>
      );
    }

    case "messaging-manage": {
      const envId = target.environmentId || fallbackRelayEnvId;
      return (
        <CommsEmbeddedHost environmentId={envId} embedded={isSplit}>
          {target.tab === "people" ? (
            <CommsPeopleTab />
          ) : target.tab === "org" ? (
            <CommsOrgTab />
          ) : (
            <CommsComplianceTab />
          )}
        </CommsEmbeddedHost>
      );
    }

    case "bot-hub":
      if (target.scope === "local") {
        return (
          <BotHubPage
            environmentId={target.environmentId}
            botId={target.botId}
            drawerSection={target.tab ?? null}
            embedded={isSplit}
            onDrawerSectionChange={(next) =>
              onNavigateInPane({
                kind: "bot-hub",
                scope: "local",
                environmentId: target.environmentId,
                botId: target.botId,
                ...(next !== null ? { tab: next } : {}),
              })
            }
          />
        );
      }
      return <BotComputerPage trusphereBotId={target.botId} embedded={isSplit} />;

    case "bot-computer":
      return <BotComputerPage trusphereBotId={target.botId} embedded={isSplit} />;

    case "bot-new":
      return (
        <BotCreatePage
          embedded={isSplit}
          onCancel={canGoBack ? onGoBack : onClose}
          onCreated={(environmentId, botId) =>
            onNavigateInPane({ kind: "bot-hub", scope: "local", environmentId, botId })
          }
        />
      );

    case "bot-org":
      return (
        <OrgBotsPage embedded={isSplit}>
          <CommsBotsTab />
        </OrgBotsPage>
      );

    case "settings":
      return (
        <EmbeddedSettingsPane
          section={target.section}
          onSelectSection={(section) => onNavigateInPane({ kind: "settings", section })}
        />
      );

    case "utility":
      return (
        <Suspense fallback={<PaneLoadingFallback />}>
          {target.page === "pull-requests" ? (
            <PullRequestsPage embedded={isSplit} />
          ) : target.page === "issues" ? (
            <IssuesPage embedded={isSplit} />
          ) : target.page === "usage" ? (
            <UsagePage embedded={isSplit} />
          ) : (
            <WorkflowsPage embedded={isSplit} />
          )}
        </Suspense>
      );

    case "extension":
      return <ExtensionRouteView pathname={target.path} placement="pane" />;
  }
}
