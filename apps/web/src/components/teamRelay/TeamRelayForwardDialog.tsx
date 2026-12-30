import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { teamRelayFailure } from "@t3tools/client-runtime/state/team-relay";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  TeamRelayAttachment,
  TeamRelayChatMessage,
  TeamRelayChatOverview,
} from "@t3tools/contracts/teamRelayChat";
import { teamRelayForwardComment } from "@t3tools/contracts/teamRelayChat";
import { T, useGT } from "gt-react";
import { HashIcon, LockIcon, PaperclipIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { useAtomCommand } from "~/state/use-atom-command";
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
import { Input } from "../ui/input";
import { ScrollArea } from "../ui/scroll-area";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { dialogPrimaryVariant } from "./messagingDialog";
import { TeamRelayAvatar, TeamRelayGroupAvatar } from "./TeamRelayAvatar";
import { displayName } from "./teamRelayChat.logic";
import { forwardDestinations, type ForwardDestination } from "./teamRelayForward.logic";
import { useTeamRelayChatAction } from "./useTeamRelayChatAction";

const keyOf = (destination: ForwardDestination) =>
  destination._tag === "conversation"
    ? `g:${destination.channel.groupId}`
    : `p:${destination.person.pubkey}`;

/** Forward: pick one conversation (or a person, which starts a DM), add a note, send. */
export function TeamRelayForwardDialog({
  environmentId,
  overview,
  sourceGroupId,
  message,
  filesEnabled = false,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly overview: TeamRelayChatOverview;
  readonly sourceGroupId: string;
  readonly message: TeamRelayChatMessage;
  readonly filesEnabled?: boolean | undefined;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { act, failure, busy } = useTeamRelayChatAction(environmentId);
  const [filter, setFilter] = useState("");
  const [picked, setPicked] = useState<ForwardDestination | null>(null);
  const [comment, setComment] = useState("");
  const destinations = forwardDestinations(overview, filter);
  const original = message.forwarded;
  const author = original?.author ?? message.author;
  const preview = original?.content ?? teamRelayForwardComment(message.content);
  const label = (destination: ForwardDestination) =>
    destination._tag === "person"
      ? destination.person.displayName
      : destination.channel.kind === "dm"
        ? destination.title
        : `#${destination.title}`;

  const send = async () => {
    if (!picked) return;
    let groupId: string | undefined;
    if (picked._tag === "conversation") groupId = picked.channel.groupId;
    else groupId = (await act({ _tag: "startDm", people: [picked.person.pubkey] }))?.groupId;
    if (!groupId) return;
    const sent = await act({
      _tag: "forward",
      sourceGroupId,
      eventId: message.id,
      groupId,
      ...(comment.trim() === "" ? {} : { comment: comment.trim() }),
    });
    if (sent === null) return;
    toastManager.add({ type: "success", title: gt`Forwarded to ${{ name: label(picked) }}` });
    onClose();
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogPopup className="max-w-lg" data-relay-forward-dialog="">
        <DialogHeader>
          <DialogTitle>
            <T>Forward message</T>
          </DialogTitle>
          <DialogDescription>
            <T>It's sent as a new message from you, with a copy of this message as it is now.</T>
          </DialogDescription>
          <Input
            autoFocus
            className="mt-2"
            aria-label={gt`Find a conversation or person`}
            placeholder={gt`Find a conversation or person`}
            value={filter}
            onChange={(event) => setFilter(event.currentTarget.value)}
          />
        </DialogHeader>
        <DialogPanel>
          <form
            id="team-relay-forward"
            className="grid gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              void send();
            }}
          >
            {destinations.length === 0 ? (
              <p className="rounded-lg border px-3 py-3 text-messaging-muted text-sm">
                {gt`No conversation or person matches.`}
              </p>
            ) : (
              <div className="overflow-hidden rounded-lg border">
                <ScrollArea scrollFade className="max-h-64">
                  <div role="radiogroup" aria-label={gt`Forward to`} className="grid gap-0.5 p-1">
                    {destinations.map((destination) => {
                      const checked = picked !== null && keyOf(picked) === keyOf(destination);
                      return (
                        <button
                          key={keyOf(destination)}
                          type="button"
                          role="radio"
                          aria-checked={checked}
                          data-forward-destination={keyOf(destination)}
                          className={cn(
                            "flex min-h-10 items-center gap-2.5 rounded-md px-2 py-1.5 text-start text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                            checked && "bg-accent",
                          )}
                          onClick={() => setPicked(destination)}
                        >
                          <DestinationIcon destination={destination} overview={overview} />
                          <span className="min-w-0 flex-1 truncate">{label(destination)}</span>
                          {destination._tag === "person" ? (
                            <span className="shrink-0 text-messaging-muted text-xs">
                              {gt`New DM`}
                            </span>
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                </ScrollArea>
              </div>
            )}
            <label className="grid gap-1 text-sm">
              <T>Add a message (optional)</T>
              <Textarea
                value={comment}
                rows={2}
                onChange={(event) => setComment(event.currentTarget.value)}
              />
            </label>
            <blockquote className="grid gap-0.5 border-input border-s-4 ps-3 text-sm">
              <span className="font-semibold">{displayName(author, overview.people)}</span>
              <span className="line-clamp-3 whitespace-pre-wrap break-words text-messaging-muted">
                {preview || gt`(no text)`}
              </span>
              {filesEnabled && message.attachments.length > 0 ? (
                <span className="mt-1 inline-flex items-center gap-1 text-messaging-muted text-xs">
                  <PaperclipIcon aria-hidden className="size-3" />
                  {gt`${{ count: message.attachments.length }} file(s): ${{ names: message.attachments.map((a) => a.name).join(", ") }}`}
                </span>
              ) : null}
            </blockquote>
            {failure ? (
              <p className="text-destructive text-sm" role="alert">
                {failure}
              </p>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy}>
            <T>Cancel</T>
          </Button>
          <Button
            type="submit"
            form="team-relay-forward"
            variant={dialogPrimaryVariant(picked !== null)}
            disabled={busy || picked === null}
          >
            <T context="verb, send a message">Send</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function DestinationIcon({
  destination,
  overview,
}: {
  readonly destination: ForwardDestination;
  readonly overview: TeamRelayChatOverview;
}) {
  if (destination._tag === "person")
    return (
      <TeamRelayAvatar
        pubkey={destination.person.pubkey}
        people={overview.people}
        size={24}
        className="size-6"
      />
    );
  const { channel } = destination;
  if (channel.kind === "dm")
    return (
      <TeamRelayGroupAvatar
        pubkeys={channel.members.filter((member) => member !== overview.me)}
        people={overview.people}
        size={24}
      />
    );
  return (
    <span aria-hidden className="flex size-6 items-center justify-center text-messaging-muted">
      {channel.kind === "private" ? (
        <LockIcon className="size-4" />
      ) : (
        <HashIcon className="size-4" />
      )}
    </span>
  );
}

/** Share one file into another channel or standard DM (flag `files`). */
export function TeamRelayShareFileDialog({
  environmentId,
  overview,
  sourceGroupId,
  attachment,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly overview: TeamRelayChatOverview;
  readonly sourceGroupId: string;
  readonly attachment: TeamRelayAttachment;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { act, busy: startingDm, failure: dmFailure } = useTeamRelayChatAction(environmentId);
  const shareFile = useAtomCommand(teamRelayEnvironment.pingFileShare, {
    label: "Share Ping file",
    reportFailure: false,
  });
  const [filter, setFilter] = useState("");
  const [picked, setPicked] = useState<ForwardDestination | null>(null);
  const [comment, setComment] = useState("");
  const [sharing, setSharing] = useState(false);
  const [shareError, setShareError] = useState<string | null>(null);
  const destinations = forwardDestinations(overview, filter);
  const busy = startingDm || sharing;
  const label = (destination: ForwardDestination) =>
    destination._tag === "person"
      ? destination.person.displayName
      : destination.channel.kind === "dm"
        ? destination.title
        : `#${destination.title}`;

  const send = async () => {
    if (!picked) return;
    setShareError(null);
    let destinationGroupId: string | undefined;
    if (picked._tag === "conversation") destinationGroupId = picked.channel.groupId;
    else
      destinationGroupId = (await act({ _tag: "startDm", people: [picked.person.pubkey] }))
        ?.groupId;
    if (!destinationGroupId) return;
    setSharing(true);
    const result = await shareFile({
      environmentId,
      input: {
        sourceGroupId,
        destinationGroupId,
        attachment,
        ...(comment.trim() === "" ? {} : { comment: comment.trim() }),
      },
    });
    setSharing(false);
    if (result._tag !== "Success") {
      setShareError(
        teamRelayFailure(squashAtomCommandFailure(result)) ?? gt`Could not share file.`,
      );
      return;
    }
    toastManager.add({ type: "success", title: gt`Shared to ${{ name: label(picked) }}` });
    onClose();
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogPopup className="max-w-lg" data-ping-share-file-dialog="">
        <DialogHeader>
          <DialogTitle>
            <T>Share file</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Copies this file into another channel or direct message as a new message from you.
            </T>
          </DialogDescription>
          <Input
            autoFocus
            className="mt-2"
            aria-label={gt`Find a conversation or person`}
            placeholder={gt`Find a conversation or person`}
            value={filter}
            onChange={(event) => setFilter(event.currentTarget.value)}
          />
        </DialogHeader>
        <DialogPanel>
          <form
            id="ping-share-file"
            className="grid gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              void send();
            }}
          >
            {destinations.length === 0 ? (
              <p className="rounded-lg border px-3 py-3 text-messaging-muted text-sm">
                {gt`No conversation or person matches.`}
              </p>
            ) : (
              <div className="overflow-hidden rounded-lg border">
                <ScrollArea scrollFade className="max-h-64">
                  <div role="radiogroup" aria-label={gt`Share to`} className="grid gap-0.5 p-1">
                    {destinations.map((destination) => {
                      const checked = picked !== null && keyOf(picked) === keyOf(destination);
                      return (
                        <button
                          key={keyOf(destination)}
                          type="button"
                          role="radio"
                          aria-checked={checked}
                          className={cn(
                            "flex min-h-10 items-center gap-2.5 rounded-md px-2 py-1.5 text-start text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                            checked && "bg-accent",
                          )}
                          onClick={() => setPicked(destination)}
                        >
                          <DestinationIcon destination={destination} overview={overview} />
                          <span className="min-w-0 flex-1 truncate">{label(destination)}</span>
                          {destination._tag === "person" ? (
                            <span className="shrink-0 text-messaging-muted text-xs">
                              {gt`New DM`}
                            </span>
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                </ScrollArea>
              </div>
            )}
            <label className="grid gap-1 text-sm">
              <T>Add a message (optional)</T>
              <Textarea
                value={comment}
                rows={2}
                onChange={(event) => setComment(event.currentTarget.value)}
              />
            </label>
            <div className="flex items-center gap-2 rounded-md border bg-messaging-elevated px-3 py-2 text-sm">
              <PaperclipIcon aria-hidden className="size-4 shrink-0 text-messaging-muted" />
              <span className="truncate font-medium">{attachment.name}</span>
            </div>
            {shareError || dmFailure ? (
              <p className="text-destructive text-sm" role="alert">
                {shareError ?? dmFailure}
              </p>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy}>
            <T>Cancel</T>
          </Button>
          <Button
            type="submit"
            form="ping-share-file"
            variant={dialogPrimaryVariant(picked !== null)}
            disabled={busy || picked === null}
          >
            <T>Share</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
