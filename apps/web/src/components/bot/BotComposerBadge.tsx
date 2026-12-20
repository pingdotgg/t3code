import { effectiveBotName, type EnvironmentId } from "@t3tools/contracts";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { part, plural, useGT } from "gt-react";
import { memo } from "react";

import {
  resolveBotIndicatorState,
  resolveBotTarget,
  summarizeBotStatus,
  type BotEnvironmentTarget,
} from "../../lib/bot";
import { useQuietThreadShells, useServerConfigs } from "../../state/entities";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "../../state/environments";
import { cn } from "../../lib/utils";
import { ComposerBanner } from "../chat/ComposerBanner";
import { BotPetIcon } from "./BotPetIcon";

function BotComposerBadgeContent({
  target,
  hasLeadingShoulder,
}: {
  readonly target: BotEnvironmentTarget;
  readonly hasLeadingShoulder: boolean;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const visibleThreads = useQuietThreadShells();

  const status = summarizeBotStatus({
    environmentId: target.environmentId,
    settings: target.settings,
    threads: visibleThreads,
  });
  const indicator = resolveBotIndicatorState(status);
  const name = effectiveBotName(target.settings.botName);

  let statusText: string | null = null;
  if (status.botNeedsInput) {
    statusText = gt`Needs input`;
  } else if (status.botWorking) {
    statusText = gt`Working`;
  } else if (status.pendingSupervisedCount > 0) {
    const count = status.pendingSupervisedCount;
    statusText = gt`${plural({ count }, { one: part`${{ count }} pending`, other: part`${{ count }} pending` })}`;
  } else if (status.workingSupervisedCount > 0) {
    const count = status.workingSupervisedCount;
    statusText = gt`${plural({ count }, { one: part`${{ count }} active`, other: part`${{ count }} active` })}`;
  }

  const tooltipLabel = statusText !== null ? `${name} · ${statusText}` : name;

  return (
    <ComposerBanner.Root
      density="comfortable"
      width="content"
      data-composer-shoulder-tab
      className={cn(!hasLeadingShoulder && "ml-auto")}
    >
      <ComposerBanner.Row
        render={<button type="button" />}
        data-testid="bot-composer-badge"
        aria-label={tooltipLabel}
        className="text-muted-foreground transition-colors duration-200 hover:text-foreground"
        onPointerDown={(event) => event.preventDefault()}
        onClick={() => {
          void navigate({ to: "/bot", search: { env: target.environmentId } });
        }}
      >
        <ComposerBanner.Icon>
          <BotPetIcon icon={target.settings.botIcon} status={indicator} />
        </ComposerBanner.Icon>
        <ComposerBanner.Content>{name}</ComposerBanner.Content>
        {statusText !== null ? (
          <ComposerBanner.Actions className="max-sm:hidden">
            <span className="ps-1 pe-2 text-2xs text-muted-foreground">{statusText}</span>
          </ComposerBanner.Actions>
        ) : null}
      </ComposerBanner.Row>
    </ComposerBanner.Root>
  );
}

export const BotComposerBadge = memo(function BotComposerBadge(props: {
  /** Whether the stash badge already claims the left side of the shoulder row. */
  readonly hasLeadingShoulder: boolean;
  /** The active thread's environment; scopes the badge to that environment's Bot. */
  readonly environmentId?: EnvironmentId | null;
  /** Hides the badge when banners, pending questions, or completion menus claim the dock width. */
  readonly hidden?: boolean;
}) {
  const pathname = useLocation({ select: (location) => location.pathname });
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const serverConfigs = useServerConfigs();

  if (props.hidden || pathname === "/bot") return null;

  const target = resolveBotTarget({
    connectedEnvironmentIds,
    serverConfigs,
    preferredEnvironmentId: props.environmentId ?? primaryEnvironmentId,
    strictPreferred: props.environmentId != null,
  });
  if (target === null || target.settings.botEntryPlacement !== "composer_top") return null;

  return <BotComposerBadgeContent target={target} hasLeadingShoulder={props.hasLeadingShoulder} />;
});
