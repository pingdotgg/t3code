import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { teamRelayFailure } from "@t3tools/client-runtime/state/team-relay";
import {
  teamRelayShareLevelRank,
  type TeamRelayThreadShareAction,
} from "@t3tools/contracts/teamRelayChat";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  type TeamRelayShareSubjectType,
  type TeamRelayThreadShareLevel,
} from "@t3tools/contracts/teamRelay";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";
import { MessagesSquareIcon } from "lucide-react";

import { useNowMinuteSeconds } from "~/hooks/useNowMinute";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useEnvironmentQuery } from "~/state/query";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { useAtomCommand } from "~/state/use-atom-command";
import { ROLE_LABELS, ROLES, SHARE_LEVEL_LABELS } from "../settings/teamRelayCommon";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { TeamRelayThreadInviteDialog } from "./TeamRelayThreadInviteDialog";
import { INVITE_LEVEL_LABELS } from "./teamRelayThreadInvite.labels";
import { dialogPrimaryVariant } from "./messagingDialog";
import { dmTitle } from "./teamRelayChat.logic";
import { teamRelayShareDialogThreadAtom } from "./teamRelayShareDialogState";

/** Suggestions aren't supported by this host yet, and Full access is held back for now. */
const OFFERED_LEVELS: ReadonlyArray<TeamRelayThreadShareLevel> = ["view", "comment", "prompt"];

export function TeamRelayShareDialogHost() {
  const threadRef = useAtomValue(teamRelayShareDialogThreadAtom);
  if (threadRef === null) return null;
  return (
    <TeamRelayShareDialog
      key={`${threadRef.environmentId}:${threadRef.threadId}`}
      threadRef={threadRef}
      onClose={() => appAtomRegistry.set(teamRelayShareDialogThreadAtom, null)}
    />
  );
}

function TeamRelayShareDialog({
  threadRef,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const environmentId = threadRef.environmentId;
  const sharing = useEnvironmentQuery(
    teamRelayEnvironment.threadSharing({ environmentId, input: { threadId: threadRef.threadId } }),
    messages,
  );
  const canEdit = useAtomValue(
    teamRelayEnvironment.threadShareAction.permissionAtom(environmentId),
  );
  const shareAction = useAtomCommand(teamRelayEnvironment.threadShareAction, {
    label: "Team Relay share",
    reportFailure: false,
  });
  const [subjectType, setSubjectType] = useState<TeamRelayShareSubjectType>("person");
  const [subjectId, setSubjectId] = useState("");
  const [level, setLevel] = useState<TeamRelayThreadShareLevel>("view");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [inviting, setInviting] = useState(false);
  const nowSeconds = useNowMinuteSeconds();
  const [stopping, setStopping] = useState(false);
  const overview = useEnvironmentQuery(
    teamRelayEnvironment.chatOverview({ environmentId, input: {} }),
    messages,
  ).data;
  const levelLabel = (level: TeamRelayThreadShareLevel) =>
    messages(
      level in INVITE_LEVEL_LABELS
        ? INVITE_LEVEL_LABELS[level as keyof typeof INVITE_LEVEL_LABELS]
        : SHARE_LEVEL_LABELS[level],
    );

  const act = async (input: TeamRelayThreadShareAction) => {
    setBusy(true);
    setFailure(null);
    const result = await shareAction({ environmentId, input });
    setBusy(false);
    if (result._tag === "Success") {
      // Thread actions refresh the sharing query themselves; revoking an invite names no thread.
      if (!("threadId" in input)) sharing.refresh();
      return true;
    }
    setFailure(teamRelayFailure(squashAtomCommandFailure(result)) ?? gt`The request failed.`);
    return false;
  };
  const add = async () => {
    const id = subjectId.trim();
    if (!id) return;
    const shared = await act({
      _tag: "share",
      threadId: threadRef.threadId,
      subjectType,
      subjectId: id,
      level,
    });
    if (shared) setSubjectId("");
  };

  const data = sharing.data;
  const candidates =
    subjectType === "person"
      ? (data?.candidates.people ?? []).map((person) => ({
          id: person.id,
          name: person.displayName,
        }))
      : subjectType === "group"
        ? (data?.candidates.groups ?? [])
        : (data?.candidates.channels ?? []).map((channel) => ({
            id: channel.id,
            name: `#${channel.name}`,
          }));
  const subjectName = (type: TeamRelayShareSubjectType, id: string) =>
    (type === "person"
      ? (data?.people.find((person) => person.personId === id)?.displayName ??
        data?.candidates.people.find((person) => person.id === id)?.displayName)
      : type === "group"
        ? data?.candidates.groups.find((group) => group.id === id)?.name
        : data?.candidates.channels.find((channel) => channel.id === id)?.name) ?? id;
  const typeLabels = {
    person: gt({ context: "share a thread with one person" })`Person`,
    group: gt({ context: "share a thread with a people group" })`Group`,
    channel: gt({ context: "share a thread with a chat channel" })`Channel`,
  } as const;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            <T>Share in Ping</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              People you share with find this thread under Shared threads in their Threads list,
              with its earlier messages, and act only within their level. This server checks the
              level on every action. Shared threads are stored on the relay, so your org&apos;s
              retention and legal holds cover them.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="grid gap-4">
            {sharing.isPending && data === null ? (
              <p className="text-messaging-muted text-sm">{gt`Loading…`}</p>
            ) : null}
            {data && data.shares.length > 0 ? (
              <ul className="grid gap-2" aria-label={gt`Current shares`}>
                {data.shares.map((share) => (
                  <li
                    key={`${share.subjectType}:${share.subjectId}`}
                    className="flex items-center gap-2"
                  >
                    <span className="min-w-0 flex-1 truncate text-sm">
                      {subjectName(share.subjectType, share.subjectId)}
                      <span className="ml-2 text-messaging-muted text-xs">
                        {typeLabels[share.subjectType]}
                      </span>
                    </span>
                    <Select
                      value={share.level}
                      disabled={!canEdit || busy}
                      onValueChange={(value) => {
                        if (value && value !== share.level)
                          void act({
                            _tag: "share",
                            threadId: threadRef.threadId,
                            subjectType: share.subjectType,
                            subjectId: share.subjectId,
                            level: value as TeamRelayThreadShareLevel,
                          });
                      }}
                    >
                      <SelectTrigger
                        size="sm"
                        aria-label={gt`Level for ${{ name: subjectName(share.subjectType, share.subjectId) }}`}
                      >
                        <SelectValue>{messages(SHARE_LEVEL_LABELS[share.level])}</SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        {OFFERED_LEVELS.map((option) => (
                          <SelectItem key={option} value={option}>
                            {messages(SHARE_LEVEL_LABELS[option])}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={!canEdit || busy}
                      onClick={() =>
                        void act({
                          _tag: "unshare",
                          threadId: threadRef.threadId,
                          subjectType: share.subjectType,
                          subjectId: share.subjectId,
                        })
                      }
                    >
                      <T context="stop sharing a thread with someone">Revoke</T>
                    </Button>
                  </li>
                ))}
              </ul>
            ) : data ? (
              <p className="text-messaging-muted text-sm">{gt`Not shared with anyone yet.`}</p>
            ) : null}

            <div className="grid gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <Select
                  value={subjectType}
                  onValueChange={(value) => {
                    if (!value) return;
                    setSubjectType(value as TeamRelayShareSubjectType);
                    setSubjectId("");
                  }}
                >
                  <SelectTrigger size="sm" aria-label={gt`Share with`}>
                    <SelectValue>{typeLabels[subjectType]}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {(["person", "group", "channel"] as const).map((type) => (
                      <SelectItem key={type} value={type}>
                        {typeLabels[type]}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                <Select
                  value={subjectId}
                  disabled={candidates.length === 0}
                  onValueChange={(value) => setSubjectId((value as string) ?? "")}
                >
                  <SelectTrigger size="sm" className="min-w-44" aria-label={gt`Who`}>
                    <SelectValue>
                      {candidates.find((candidate) => candidate.id === subjectId)?.name ??
                        gt`Choose…`}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {candidates.map((candidate) => (
                      <SelectItem key={candidate.id} value={candidate.id}>
                        {candidate.name}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                <Select
                  value={level}
                  onValueChange={(value) => value && setLevel(value as TeamRelayThreadShareLevel)}
                >
                  <SelectTrigger size="sm" aria-label={gt`Level`}>
                    <SelectValue>{messages(SHARE_LEVEL_LABELS[level])}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {OFFERED_LEVELS.map((option) => (
                      <SelectItem key={option} value={option}>
                        {messages(SHARE_LEVEL_LABELS[option])}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                <Button
                  size="sm"
                  variant={dialogPrimaryVariant(canEdit && subjectId.trim() !== "")}
                  disabled={!canEdit || busy || subjectId.trim() === ""}
                  onClick={() => void add()}
                >
                  <T context="verb, share the thread">Share</T>
                </Button>
              </div>
              {data && candidates.length === 0 ? (
                <p className="text-messaging-muted text-xs">
                  {gt`There's no one of this kind you can share with.`}
                </p>
              ) : null}
              {data?.caps ? (
                <p className="text-messaging-muted text-xs">
                  {gt`Your org caps each role's level:`}{" "}
                  {ROLES.map(
                    (role) =>
                      `${messages(ROLE_LABELS[role])} ${messages(SHARE_LEVEL_LABELS[data.caps![role]])}`,
                  ).join(" · ")}
                </p>
              ) : null}
            </div>
            {data && data.people.length > 0 ? (
              <div className="grid gap-1">
                <p className="font-medium text-xs">{gt`Who can open it`}</p>
                <ul className="grid gap-1" aria-label={gt`Who can open it`}>
                  {data.people
                    .toSorted(
                      (a, b) => teamRelayShareLevelRank(b.level) - teamRelayShareLevelRank(a.level),
                    )
                    .map((person) => {
                      const name = person.displayName ?? person.personId;
                      return (
                        <li key={person.personId} className="flex items-center gap-2 text-sm">
                          <span className="min-w-0 flex-1 truncate">{name}</span>
                          <Select
                            value={person.level}
                            disabled={!canEdit || busy}
                            onValueChange={(value) => {
                              if (value && value !== person.level)
                                void act({
                                  _tag: "share",
                                  threadId: threadRef.threadId,
                                  subjectType: "person",
                                  subjectId: person.personId,
                                  level: value as TeamRelayThreadShareLevel,
                                });
                            }}
                          >
                            <SelectTrigger size="sm" aria-label={gt`What ${{ name }} can do`}>
                              <SelectValue>{levelLabel(person.level)}</SelectValue>
                            </SelectTrigger>
                            <SelectPopup>
                              {OFFERED_LEVELS.map((option) => (
                                <SelectItem key={option} value={option}>
                                  {levelLabel(option)}
                                </SelectItem>
                              ))}
                            </SelectPopup>
                          </Select>
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={!canEdit || busy}
                            aria-label={gt`Remove ${{ name }}`}
                            onClick={() =>
                              void act({
                                _tag: "removePerson",
                                threadId: threadRef.threadId,
                                personId: person.personId,
                              })
                            }
                          >
                            <T context="take away someone's access to a thread">Remove</T>
                          </Button>
                        </li>
                      );
                    })}
                </ul>
                <p className="text-messaging-muted text-xs">
                  {gt`Removing someone also keeps them from joining again through an invite.`}
                </p>
              </div>
            ) : null}
            {data?.invites && data.invites.length > 0 ? (
              <div className="grid gap-1">
                <p className="font-medium text-xs">{gt`Invites in Ping`}</p>
                <ul className="grid gap-1" aria-label={gt`Invites in Ping`}>
                  {data.invites.map((invite) => {
                    const channel = overview?.channels.find(
                      (candidate) => candidate.groupId === invite.conversation,
                    );
                    const where = !channel
                      ? invite.conversation
                      : channel.kind === "dm"
                        ? dmTitle(channel, overview!)
                        : `#${channel.name}`;
                    const expired = invite.expiresAt !== null && invite.expiresAt < nowSeconds;
                    return (
                      <li key={invite.inviteId} className="flex items-center gap-2 text-sm">
                        <span className="min-w-0 flex-1 truncate">
                          {where}
                          <span className="ml-2 text-messaging-muted text-xs">
                            {levelLabel(invite.level)} ·{" "}
                            {gt`${{ joined: invite.joined }} of ${{ invited: invite.invitees }} joined`}
                            {invite.state === "revoked"
                              ? ` · ${gt`Revoked`}`
                              : expired
                                ? ` · ${gt`Expired`}`
                                : ""}
                          </span>
                        </span>
                        {invite.state === "open" && !expired ? (
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={!canEdit || busy}
                            onClick={() =>
                              void act({ _tag: "revokeInvite", inviteId: invite.inviteId })
                            }
                          >
                            <T context="withdraw an invite">Revoke</T>
                          </Button>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              </div>
            ) : null}
            {failure ? (
              <p role="alert" className="text-destructive text-xs">
                {failure}
              </p>
            ) : null}
            {sharing.error && data === null ? (
              <p role="alert" className="text-destructive text-xs">
                {teamRelayFailure(sharing.failure) ?? sharing.error}
              </p>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          {data && (data.shares.length > 0 || data.people.length > 0) ? (
            <Button
              size="sm"
              variant="ghost-destructive"
              className="me-auto"
              disabled={!canEdit || busy}
              onClick={() => setStopping(true)}
            >
              <T>Stop sharing</T>
            </Button>
          ) : null}
          {overview ? (
            <Button
              size="sm"
              variant="outline"
              disabled={!canEdit || busy}
              onClick={() => setInviting(true)}
            >
              <MessagesSquareIcon aria-hidden />
              <T>Share to Ping</T>
            </Button>
          ) : null}
          <Button size="sm" onClick={onClose} disabled={busy}>
            <T context="button that closes the dialog">Done</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
      {inviting && overview ? (
        <TeamRelayThreadInviteDialog
          environmentId={environmentId}
          overview={overview}
          threadId={threadRef.threadId}
          onClose={() => setInviting(false)}
          onSent={() => sharing.refresh()}
        />
      ) : null}
      <AlertDialog open={stopping} onOpenChange={(open) => !open && setStopping(false)}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>Stop sharing this thread?</T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>
                Everyone loses access and open invites stop working. What they saw stays in your
                org&apos;s records.
              </T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                setStopping(false);
                void act({ _tag: "stopSharing", threadId: threadRef.threadId });
              }}
            >
              <T>Stop sharing</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </Dialog>
  );
}
