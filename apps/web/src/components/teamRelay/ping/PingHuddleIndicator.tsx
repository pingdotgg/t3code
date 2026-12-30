import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  TeamRelayChatOverview,
  TeamRelayConversation,
} from "@t3tools/contracts/teamRelayChat";
import { useGT } from "gt-react";
import { HeadphonesIcon } from "lucide-react";

import { teamRelayEnvironment } from "~/state/teamRelay";
import { SharedTooltipTrigger } from "../../ui/shared-tooltip";
import { displayName } from "../teamRelayChat.logic";

/** In a conversation's row while people huddle there: how many, and who. */
export function PingHuddleIndicator({
  environmentId,
  conversation,
  people,
}: {
  readonly environmentId: EnvironmentId;
  readonly conversation: TeamRelayConversation;
  readonly people: TeamRelayChatOverview["people"];
}) {
  if (conversation._tag !== "group") return null;
  return <Indicator environmentId={environmentId} groupId={conversation.groupId} people={people} />;
}

function Indicator({
  environmentId,
  groupId,
  people,
}: {
  readonly environmentId: EnvironmentId;
  readonly groupId: string;
  readonly people: TeamRelayChatOverview["people"];
}) {
  const gt = useGT();
  const huddle = useAtomValue(teamRelayEnvironment.huddleIn(environmentId, groupId));
  if (!huddle) return null;
  const names = huddle.participants.map(({ pubkey }) => displayName(pubkey, people)).join(", ");
  return (
    <SharedTooltipTrigger
      label={names}
      render={
        <span
          role="img"
          aria-label={gt`In a huddle: ${{ names }}`}
          className="flex shrink-0 items-center gap-0.5 text-success-foreground text-xs tabular-nums"
        />
      }
    >
      <HeadphonesIcon aria-hidden className="size-3.5" />
      {huddle.participants.length}
    </SharedTooltipTrigger>
  );
}
