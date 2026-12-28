import {
  threadInviteCardState,
  type ThreadInviteCardState,
} from "@t3tools/client-runtime/state/team-relay-thread-invites";
import type {
  TeamRelayChatMessage,
  TeamRelayChatOverview,
  TeamRelayThreadInvite,
} from "@t3tools/contracts/teamRelayChat";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { T, useGT, useMessages } from "gt-react";
import { MessagesSquareIcon } from "lucide-react";

import { useNowMinuteSeconds } from "~/hooks/useNowMinute";
import { cn } from "~/lib/utils";
import { SHARE_LEVEL_LABELS } from "../settings/teamRelayCommon";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { displayName } from "./teamRelayChat.logic";
import { INVITE_LEVEL_LABELS } from "./teamRelayThreadInvite.labels";

export interface TeamRelayInviteHandlers {
  readonly onJoin: (message: TeamRelayChatMessage) => void;
  /** Opens the shared thread's conversation in Messaging. */
  readonly onOpenShared: (groupId: string) => void;
  /** The owner's own thread, in Code. */
  readonly onOpenOwn: (threadId: ThreadId) => void;
  readonly onManage: (threadId: ThreadId) => void;
  readonly onRevoke: (invite: TeamRelayThreadInvite) => void;
}

/** An invite to a thread in The Hub, as the person looking may act on it. */
export function TeamRelayInviteCard({
  message,
  invite,
  overview,
  handlers,
  busy,
}: {
  readonly message: TeamRelayChatMessage;
  readonly invite: TeamRelayThreadInvite;
  readonly overview: TeamRelayChatOverview;
  readonly handlers: TeamRelayInviteHandlers | undefined;
  readonly busy: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const now = useNowMinuteSeconds();
  const state = threadInviteCardState({
    message,
    invite,
    mine: new Set([overview.me]),
    channels: overview.channels,
    now,
  });
  const levelLabel = messages(
    invite.level in INVITE_LEVEL_LABELS
      ? INVITE_LEVEL_LABELS[invite.level as keyof typeof INVITE_LEVEL_LABELS]
      : SHARE_LEVEL_LABELS[invite.level],
  );
  const hidden = state.kind === "not_invited";
  const closed =
    state.kind === "expired" ||
    state.kind === "revoked" ||
    state.kind === "removed" ||
    state.kind === "deleted" ||
    hidden;
  const owner = displayName(message.author, overview.people);
  const joinedCount = new Set(
    invite.redemptions.filter((r) => r.outcome === "joined").map((r) => r.pubkey),
  ).size;
  const expiry =
    invite.expiresAt === null
      ? gt`No expiry`
      : gt`Expires ${{ when: new Date(invite.expiresAt * 1000).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) }}`;

  return (
    <div
      role="group"
      aria-label={gt`The Hub thread invite`}
      data-invite-state={state.kind}
      className={cn(
        "mt-1 grid max-w-md gap-1.5 rounded-lg border bg-messaging-elevated p-3",
        closed && "opacity-70",
      )}
    >
      <div className="flex items-center gap-2">
        <MessagesSquareIcon aria-hidden className="size-4 shrink-0 text-messaging-muted" />
        <span className="min-w-0 flex-1 truncate font-medium text-sm">
          {hidden || invite.title === undefined ? gt`The Hub thread` : invite.title}
        </span>
        {hidden ? null : (
          <Badge variant="outline" size="sm">
            {levelLabel}
          </Badge>
        )}
      </div>
      {!hidden && invite.project ? (
        <p className="truncate text-messaging-muted text-xs">{invite.project}</p>
      ) : null}
      <p className="text-messaging-muted text-xs" role="status">
        <InviteStatus
          state={state}
          owner={owner}
          scope={invite.scope}
          invited={invite.invitees.length}
          joined={joinedCount}
          expiry={expiry}
          open={invite.state === "open"}
        />
      </p>
      <InviteActions
        state={state}
        message={message}
        invite={invite}
        handlers={handlers}
        busy={busy}
        expired={invite.expiresAt !== null && now > invite.expiresAt}
      />
    </div>
  );
}

function InviteStatus({
  state,
  owner,
  scope,
  invited,
  joined,
  expiry,
  open,
}: {
  readonly state: ThreadInviteCardState;
  readonly owner: string;
  readonly scope: TeamRelayThreadInvite["scope"];
  readonly invited: number;
  readonly joined: number;
  readonly expiry: string;
  readonly open: boolean;
}) {
  const gt = useGT();
  switch (state.kind) {
    case "owner":
      return (
        <>
          {scope === "conversation"
            ? gt`You invited this conversation.`
            : gt`You invited ${{ count: invited }} people.`}{" "}
          {gt`${{ joined }} joined.`} {open ? expiry : gt`You withdrew it.`}
        </>
      );
    case "joined":
      return <T>You&apos;re in. It&apos;s under Messaging → Shared threads.</T>;
    case "pending":
      return gt`Asked to join. ${{ owner }}'s The Hub lets you in when it's online.`;
    case "open":
      return expiry;
    case "refused":
      return state.reason
        ? gt`Couldn't join: ${{ reason: state.reason }}`
        : gt`Couldn't join. You can ask again.`;
    case "not_invited":
      return gt`Shared with some people in this conversation.`;
    case "expired":
      return gt`This invite expired.`;
    case "revoked":
      return gt`${{ owner }} withdrew this invite.`;
    case "removed":
      return gt`${{ owner }} removed you from this thread.`;
    case "deleted":
      return gt`This thread was deleted.`;
  }
}

function InviteActions({
  state,
  message,
  invite,
  handlers,
  busy,
  expired,
}: {
  readonly state: ThreadInviteCardState;
  readonly message: TeamRelayChatMessage;
  readonly invite: TeamRelayThreadInvite;
  readonly handlers: TeamRelayInviteHandlers | undefined;
  readonly busy: boolean;
  readonly expired: boolean;
}) {
  if (!handlers) return null;
  const threadId = invite.threadId;
  switch (state.kind) {
    case "owner":
      return (
        <div className="flex flex-wrap gap-1">
          {threadId ? (
            <>
              <Button size="xs" variant="outline" onClick={() => handlers.onOpenOwn(threadId)}>
                <T>Open in Code</T>
              </Button>
              <Button size="xs" variant="outline" onClick={() => handlers.onManage(threadId)}>
                <T>Manage access</T>
              </Button>
            </>
          ) : null}
          {invite.state === "open" && !expired ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={busy}
              onClick={() => handlers.onRevoke(invite)}
            >
              <T context="withdraw an invite">Revoke</T>
            </Button>
          ) : null}
        </div>
      );
    case "joined":
      return (
        <div>
          <Button size="xs" variant="outline" onClick={() => handlers.onOpenShared(state.groupId)}>
            <T>Open thread</T>
          </Button>
        </div>
      );
    case "open":
    case "refused":
      return (
        <div>
          <Button size="xs" disabled={busy} onClick={() => handlers.onJoin(message)}>
            {state.kind === "open" ? <T context="join a shared thread">Join</T> : <T>Ask again</T>}
          </Button>
        </div>
      );
    case "pending":
      return (
        <div>
          <Button size="xs" disabled>
            <T>Waiting for the owner</T>
          </Button>
        </div>
      );
    default:
      return null;
  }
}
