import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useGT } from "gt-react";
import {
  PuzzleIcon,
  BotIcon,
  BuildingIcon,
  ChartNoAxesColumnIcon,
  Code2Icon,
  HashIcon,
  LockIcon,
  MessagesSquareIcon,
  MonitorIcon,
  SettingsIcon,
  ShieldIcon,
  UsersIcon,
  WorkflowIcon,
} from "lucide-react";

import { botsEnvironment } from "../../state/bots";
import { useQuietThreadShell } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { teamRelayEnvironment } from "../../state/teamRelay";
import { useTeamRelayChatEnvironmentId } from "../teamRelay/teamRelayAvailability";
import { channelTitle, displayName, parseConversationKey } from "../teamRelay/teamRelayChat.logic";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { IssueGlyph } from "../issue/issuePresentation";
import { extensionPaneTitle, useWebExtension } from "../../extensions/webExtension";
import type { PaneTarget } from "./paneTargets";

export function PaneTargetIcon({
  target,
  className = "size-3.5 shrink-0 text-muted-foreground",
}: {
  readonly target: PaneTarget;
  readonly className?: string;
}) {
  switch (target.kind) {
    case "thread":
    case "draft":
      return <Code2Icon aria-hidden className={className} />;
    case "shared-thread":
      return <UsersIcon aria-hidden className={className} />;
    case "messaging-chat":
      return target.conversationKey.startsWith("c:") ? (
        <LockIcon aria-hidden className={className} />
      ) : target.conversationKey.startsWith("g:") ? (
        <HashIcon aria-hidden className={className} />
      ) : (
        <MessagesSquareIcon aria-hidden className={className} />
      );
    case "messaging-manage":
      if (target.tab === "people") return <UsersIcon aria-hidden className={className} />;
      if (target.tab === "org") return <BuildingIcon aria-hidden className={className} />;
      return <ShieldIcon aria-hidden className={className} />;
    case "bot-hub":
    case "bot-new":
    case "bot-org":
      return <BotIcon aria-hidden className={className} />;
    case "bot-computer":
      return <MonitorIcon aria-hidden className={className} />;
    case "settings":
      return <SettingsIcon aria-hidden className={className} />;
    case "utility":
      if (target.page === "pull-requests") {
        return <PullRequestGlyph.pullRequest aria-hidden className={className} />;
      }
      if (target.page === "issues") {
        return <IssueGlyph.issue aria-hidden className={className} />;
      }
      if (target.page === "usage") {
        return <ChartNoAxesColumnIcon aria-hidden className={className} />;
      }
      return <WorkflowIcon aria-hidden className={className} />;
    case "extension":
      return <ExtensionPaneIcon className={className} />;
  }
}

export function usePaneTargetTitle(target: PaneTarget): string {
  const gt = useGT();
  const extension = useWebExtension();
  const threadRef =
    target.kind === "thread" ? scopeThreadRef(target.environmentId, target.threadId) : null;
  const threadShell = useQuietThreadShell(threadRef);
  const fallbackRelayEnvId = useTeamRelayChatEnvironmentId();
  const messagingEnvId =
    target.kind === "messaging-chat" || target.kind === "shared-thread"
      ? target.environmentId || fallbackRelayEnvId
      : null;
  const messagingOverview = useEnvironmentQuery(
    messagingEnvId
      ? teamRelayEnvironment.chatOverview({ environmentId: messagingEnvId, input: {} })
      : null,
  );
  const localBotEnvId =
    target.kind === "bot-hub" && target.scope === "local" ? target.environmentId : null;
  const botsQuery = useEnvironmentQuery(
    localBotEnvId ? botsEnvironment.list({ environmentId: localBotEnvId, input: {} }) : null,
  );

  switch (target.kind) {
    case "thread":
      return threadShell?.title?.trim() || gt`Thread`;
    case "draft":
      return gt`New thread`;
    case "shared-thread":
      return (
        messagingOverview.data?.channels.find((c) => c.groupId === target.groupId)?.name ??
        gt`Shared thread`
      );
    case "messaging-chat": {
      const parsed = parseConversationKey(target.conversationKey);
      const data = messagingOverview.data;
      if (parsed && data) {
        if (parsed._tag === "confidential") {
          return displayName(parsed.peer, data.people);
        }
        const channel = data.channels.find((c) => c.groupId === parsed.groupId);
        if (channel) return channelTitle(channel, data);
      }
      if (target.conversationKey.startsWith("g:")) return target.conversationKey.slice(2);
      return gt`Ping`;
    }
    case "messaging-manage":
      if (target.tab === "people") return gt`People`;
      if (target.tab === "org") return gt`Org & migration`;
      return gt`Compliance`;
    case "bot-hub":
      if (target.scope === "local") {
        const bot = botsQuery.data?.bots.find((entry) => entry.id === target.botId);
        return bot?.name ?? gt`Bot`;
      }
      return gt`Bot`;
    case "bot-computer":
      return gt`Bot Computer`;
    case "bot-new":
      return gt`New bot`;
    case "bot-org":
      return target.tab === "approvals" ? gt`Team bot approvals` : gt`Org team bots`;
    case "settings":
      return gt`Settings`;
    case "utility":
      if (target.page === "pull-requests") return gt`Pull requests`;
      if (target.page === "issues") return gt`Issues`;
      if (target.page === "usage") return gt`Usage`;
      return gt`Workflows`;
    case "extension":
      return extensionPaneTitle(target.path, extension);
  }
}

function ExtensionPaneIcon({ className }: { readonly className: string }) {
  const ExtensionIcon = useWebExtension()?.mode?.icon ?? PuzzleIcon;
  return <ExtensionIcon className={className} />;
}
