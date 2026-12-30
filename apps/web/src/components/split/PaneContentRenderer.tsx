import { ExtensionRouteView } from "../../extensions/ExtensionRouteView";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { teamRelayConversationKey } from "@t3tools/contracts/teamRelayChat";
import { lazy, Suspense } from "react";

import { BotComputerPage } from "../bots/BotComputerTab";
import { BotHubPage } from "../bots/BotHubPage";
import { BotCreatePage } from "../bots/BotsWorkspace";
import { CommsEmbeddedHost, OrgBotsPage } from "../comms/CommsPage";
import { CommsBotsTab, CommsComplianceTab, CommsOrgTab, CommsPeopleTab } from "../comms/CommsTabs";
import { SharedThreadView } from "../sharedThread/SharedThreadView";
import { useTeamRelayChatEnvironmentId } from "../teamRelay/teamRelayAvailability";
import { TeamRelayChat } from "../teamRelay/TeamRelayChatPage";
import { ThreadRouteView } from "../ThreadRouteView";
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
  isSplit,
  background,
  onNavigateInPane,
  onGoBack,
  canGoBack,
  onClose,
}: {
  readonly target: PaneTarget;
  readonly isSplit: boolean;
  readonly background: boolean;
  readonly onNavigateInPane: (next: PaneTarget) => void;
  readonly onGoBack: () => void;
  readonly canGoBack: boolean;
  readonly onClose: () => void;
}) {
  const fallbackRelayEnvId = useTeamRelayChatEnvironmentId();

  switch (target.kind) {
    // Every thread pane is a full thread view, so its details card and panels stay a click away.
    case "thread":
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

    case "draft":
      return (
        <ThreadRouteView
          target={{ kind: "draft", draftId: target.draftId }}
          background={background}
          hosted
        />
      );

    case "shared-thread":
      return (
        <SharedThreadView
          key={target.groupId}
          environmentId={target.environmentId}
          groupId={target.groupId}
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
            chat={target.chat}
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
      return <ExtensionRouteView pathname={target.path} placement={isSplit ? "pane" : "page"} />;
  }
}
