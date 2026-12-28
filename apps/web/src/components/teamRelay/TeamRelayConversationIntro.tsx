import type { TeamRelayLiveState } from "@t3tools/client-runtime/state/team-relay";
import type {
  TeamRelayChatChannel,
  TeamRelayChatOverview,
  TeamRelayConversation,
} from "@t3tools/contracts/teamRelayChat";
import { T, useGT } from "gt-react";
import { HashIcon, LockIcon, PencilIcon, ShieldIcon, UserPlusIcon } from "lucide-react";

import { Button } from "../ui/button";
import { TeamRelayAvatar, TeamRelayGroupAvatar } from "./TeamRelayAvatar";
import { distinctPeople, personKey, presenceOf } from "./teamRelayAvatar.logic";
import { useOpenTeamRelayProfile } from "./TeamRelayProfile";

/**
 * The top of a conversation's history, and the whole of an empty one: what this place is and
 * who is in it, as Slack opens every channel and DM.
 */
export function TeamRelayConversationIntro({
  overview,
  conversation,
  channel,
  title,
  canEdit,
  onAddPeople,
  onEditDetails,
  presence,
}: {
  readonly presence?: TeamRelayLiveState["presence"];
  readonly overview: TeamRelayChatOverview;
  readonly conversation: TeamRelayConversation;
  readonly channel: TeamRelayChatChannel | undefined;
  readonly title: string;
  /** A member of a live channel: they can add people and edit its details. */
  readonly canEdit: boolean;
  readonly onAddPeople: () => void;
  readonly onEditDetails: () => void;
}) {
  const gt = useGT();
  const openProfile = useOpenTeamRelayProfile();
  const confidential = conversation._tag === "confidential";
  const me = personKey(overview.me, overview.people);
  const others = confidential
    ? [conversation.peer]
    : distinctPeople(channel?.members ?? [], overview.people).filter((key) => key !== me);

  if (confidential || channel?.kind === "dm") {
    return (
      <section
        aria-label={gt`Conversation start`}
        className="grid justify-items-start gap-3 px-3 pt-8 pb-4 @md/pane:px-5"
      >
        {others.length <= 1 ? (
          <TeamRelayAvatar
            pubkey={others[0] ?? me}
            people={overview.people}
            size={72}
            presence={presenceOf(others[0] ?? me, overview.people, presence)}
          />
        ) : (
          <TeamRelayGroupAvatar pubkeys={others} people={overview.people} size={72} />
        )}
        <div className="grid gap-1.5">
          <h2 className="font-bold text-xl">{title}</h2>
          <p className="flex items-center gap-1.5 text-messaging-muted text-xs">
            {confidential ? (
              <>
                <LockIcon aria-hidden className="size-3 shrink-0" />
                {gt`End-to-end encrypted. Only you and this person can read it.`}
              </>
            ) : (
              <>
                <ShieldIcon aria-hidden className="size-3 shrink-0" />
                {gt`Your org can read standard DMs. Messages are kept forever and legal holds apply.`}
              </>
            )}
          </p>
        </div>
        {others.length === 1 && openProfile ? (
          <Button variant="outline" size="sm" onClick={() => openProfile(others[0]!)}>
            <T>View profile</T>
          </Button>
        ) : null}
      </section>
    );
  }

  if (!channel || channel.kind === "t3_thread") return null;
  const Icon = channel.kind === "private" ? LockIcon : HashIcon;
  return (
    <section
      aria-label={gt`Channel start`}
      className="grid justify-items-start gap-3 px-3 pt-8 pb-4 @md/pane:px-5"
    >
      <div className="grid gap-1">
        <h2 className="flex items-center gap-1.5 font-bold text-2xl">
          <Icon aria-hidden strokeWidth={2.5} className="size-6 shrink-0" />
          <span className="min-w-0 truncate">{channel.name}</span>
        </h2>
        {channel.about ? <p className="text-foreground text-relay">{channel.about}</p> : null}
        <p className="text-messaging-muted text-sm">
          {channel.kind === "private"
            ? gt`Only people added to this channel can see it.`
            : gt`Anyone in your org can find and join this channel.`}
        </p>
      </div>
      {canEdit ? (
        <div className="flex flex-wrap gap-2">
          <Button onClick={onAddPeople}>
            <UserPlusIcon />
            <T>Add people</T>
          </Button>
          <Button variant="outline" onClick={onEditDetails}>
            <PencilIcon />
            <T>Edit details</T>
          </Button>
        </div>
      ) : null}
    </section>
  );
}
