import { isPingFeatureOn } from "@t3tools/client-runtime/ping-features";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  TeamRelayChatChannel,
  TeamRelayChatOverview,
  TeamRelayConversation,
} from "@t3tools/contracts/teamRelayChat";
import { T, useGT } from "gt-react";
import { ArchiveIcon, BotIcon, HashIcon, LockIcon, UserMinusIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { PingWebhooks } from "./ping/PingWebhooks";
import { cn } from "~/lib/utils";
import { useServerConfigs } from "~/state/entities";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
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
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Radio, RadioGroup } from "../ui/radio-group";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { dialogPrimaryVariant } from "./messagingDialog";
import { channelPeople, displayName, otherPeople } from "./teamRelayChat.logic";
import { TeamRelayAvatar } from "./TeamRelayAvatar";
import { TeamRelayPersonPopover } from "./TeamRelayProfile";
import { TeamRelayPeoplePicker } from "./TeamRelayPeoplePicker";
import { useTeamRelayChatAction } from "./useTeamRelayChatAction";

/** New channel: name, topic, public or private, and the people and bots to add. */
export function TeamRelayCreateChannelDialog({
  environmentId,
  overview,
  onClose,
  onCreated,
}: {
  readonly environmentId: EnvironmentId;
  readonly overview: TeamRelayChatOverview;
  readonly onClose: () => void;
  readonly onCreated: (groupId: string, warning: string | null) => void;
}) {
  const gt = useGT();
  const { act, failure, busy } = useTeamRelayChatAction(environmentId);
  const [name, setName] = useState("");
  const [about, setAbout] = useState("");
  const [isPrivate, setPrivate] = useState(false);
  const [filter, setFilter] = useState("");
  const [people, setPeople] = useState<ReadonlyArray<string>>([]);
  const candidates = channelPeople(overview).filter((person) =>
    person.displayName.toLowerCase().includes(filter.trim().toLowerCase()),
  );

  const create = async () => {
    const trimmed = name.trim();
    if (!trimmed) return;
    const created = await act({ _tag: "createChannel", name: trimmed, private: isPrivate });
    const groupId = created?.groupId;
    if (!groupId) return;
    const problems: string[] = [];
    if (about.trim()) {
      const set = await act({ _tag: "editMetadata", groupId, about: about.trim() });
      if (set === null) problems.push(gt`the topic`);
    }
    if (people.length > 0) {
      const added = await act({ _tag: "putUser", groupId, people: [...people] });
      if (added === null) problems.push(gt`the people you picked`);
    }
    onCreated(
      groupId,
      problems.length > 0
        ? gt`The channel was created, but ${{ what: problems.join(", ") }} couldn't be added. Try again from Channel details.`
        : null,
    );
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>New channel</T>
          </DialogTitle>
          <DialogDescription>
            <T>Messages are kept forever. Nothing posted here is ever deleted.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="team-relay-create-channel"
            className="grid gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              void create();
            }}
          >
            <label className="grid gap-1 text-sm">
              <T>Name</T>
              <InputGroup>
                <InputGroupAddon aria-hidden>
                  {isPrivate ? <LockIcon /> : <HashIcon />}
                </InputGroupAddon>
                <InputGroupInput
                  autoFocus
                  value={name}
                  placeholder={gt`e.g. launch-plans`}
                  onChange={(event) => setName(event.currentTarget.value)}
                />
              </InputGroup>
            </label>
            <label className="grid gap-1 text-sm">
              <T>Topic (optional)</T>
              <Input value={about} onChange={(event) => setAbout(event.currentTarget.value)} />
            </label>
            <fieldset className="grid gap-1">
              <legend className="mb-1 text-sm">
                <T>Visibility</T>
              </legend>
              <RadioGroup
                aria-label={gt`Visibility`}
                value={isPrivate ? "private" : "public"}
                onValueChange={(value) => setPrivate(value === "private")}
              >
                <div className="grid gap-2 sm:grid-cols-2">
                  <VisibilityOption
                    value="public"
                    checked={!isPrivate}
                    icon={<HashIcon aria-hidden />}
                    title={gt`Public`}
                    description={gt`Anyone in the org can find and join it`}
                  />
                  <VisibilityOption
                    value="private"
                    checked={isPrivate}
                    icon={<LockIcon aria-hidden />}
                    title={gt`Private`}
                    description={gt`Only people you add can find and read it`}
                  />
                </div>
              </RadioGroup>
            </fieldset>
            <fieldset className="grid gap-1.5">
              <legend className="mb-1 text-sm">
                <T>Add people and bots (optional)</T>
              </legend>
              <Input
                size="sm"
                aria-label={gt`Filter people`}
                placeholder={gt`Filter people`}
                value={filter}
                onChange={(event) => setFilter(event.currentTarget.value)}
              />
              <TeamRelayPeoplePicker
                overview={overview}
                candidates={candidates}
                selected={people}
                onChange={setPeople}
                label={gt`People and bots to add`}
              />
            </fieldset>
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
            form="team-relay-create-channel"
            variant={dialogPrimaryVariant(name.trim() !== "")}
            disabled={busy || !name.trim()}
          >
            <T context="verb, create a channel">Create</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function VisibilityOption({
  value,
  checked,
  icon,
  title,
  description,
}: {
  readonly value: "public" | "private";
  readonly checked: boolean;
  readonly icon: ReactNode;
  readonly title: string;
  readonly description: string;
}) {
  return (
    <label
      className={cn(
        "flex cursor-pointer items-start gap-2.5 rounded-lg border p-3 hover:bg-accent/50",
        checked && "border-primary bg-primary/6 hover:bg-primary/6",
      )}
    >
      <Radio value={value} className="mt-0.5" />
      <span className="grid min-w-0 gap-0.5">
        <span className="flex items-center gap-1.5 font-medium text-foreground text-sm [&_svg]:size-3.5 [&_svg]:shrink-0">
          {icon}
          {title}
        </span>
        <span className="text-messaging-muted text-xs">{description}</span>
      </span>
    </label>
  );
}

/** Every channel this person can find, with archived ones behind a toggle. */
export function TeamRelayBrowseChannelsDialog({
  environmentId,
  overview,
  onClose,
  onOpen,
  onChanged,
}: {
  readonly environmentId: EnvironmentId;
  readonly overview: TeamRelayChatOverview;
  readonly onClose: () => void;
  readonly onOpen: (groupId: string) => void;
  readonly onChanged: () => void;
}) {
  const gt = useGT();
  const { act, failure, busy } = useTeamRelayChatAction(environmentId);
  const [filter, setFilter] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const needle = filter.trim().toLowerCase();
  const channels = overview.channels
    .filter((channel) => channel.kind === "public" || channel.kind === "private")
    .filter((channel) => showArchived || !channel.archived)
    .filter(
      (channel) =>
        channel.name.toLowerCase().includes(needle) ||
        (channel.about ?? "").toLowerCase().includes(needle),
    )
    .toSorted(
      (a, b) =>
        Number(a.archived ?? false) - Number(b.archived ?? false) || a.name.localeCompare(b.name),
    );

  const join = async (groupId: string) => {
    if ((await act({ _tag: "join", groupId })) === null) return;
    onChanged();
    onOpen(groupId);
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>Browse channels</T>
          </DialogTitle>
          <Input
            autoFocus
            className="mt-2"
            aria-label={gt`Find a channel`}
            placeholder={gt`Find a channel`}
            value={filter}
            onChange={(event) => setFilter(event.currentTarget.value)}
          />
          <label className="flex items-center gap-2 text-sm">
            <Switch size="sm" checked={showArchived} onCheckedChange={setShowArchived} />
            <T>Show archived</T>
          </label>
        </DialogHeader>
        <DialogPanel>
          <div className="grid gap-3">
            {failure ? (
              <p className="text-destructive text-sm" role="alert">
                {failure}
              </p>
            ) : null}
            {channels.length === 0 ? (
              <p className="px-2 py-4 text-center text-messaging-muted text-sm">
                {gt`No channels match.`}
              </p>
            ) : (
              <div className="overflow-hidden rounded-lg border">
                <ScrollArea scrollFade className="max-h-80">
                  <ul className="divide-y">
                    {channels.map((channel) => (
                      <li
                        key={channel.groupId}
                        className="flex min-h-14 items-center gap-3 px-3 py-2 hover:bg-accent/50"
                      >
                        <span
                          aria-hidden
                          className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-messaging-muted [&_svg]:size-4"
                        >
                          {channel.kind === "private" ? <LockIcon /> : <HashIcon />}
                        </span>
                        <div className="grid min-w-0 flex-1 gap-0.5">
                          <span className="flex min-w-0 items-center gap-1.5 font-medium text-sm">
                            <span className="truncate">{channel.name}</span>
                            {channel.archived ? (
                              <Badge variant="outline" size="sm">
                                <T context="channel state">Archived</T>
                              </Badge>
                            ) : null}
                          </span>
                          <span className="truncate text-messaging-muted text-xs">
                            {[
                              channel.members.length === 1
                                ? gt`1 member`
                                : gt`${{ count: channel.members.length }} members`,
                              channel.about || null,
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                          </span>
                        </div>
                        {channel.member || channel.archived ? (
                          <Button
                            size="xs"
                            variant="outline"
                            onClick={() => onOpen(channel.groupId)}
                          >
                            <T context="open a channel">Open</T>
                          </Button>
                        ) : (
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={busy}
                            onClick={() => void join(channel.groupId)}
                          >
                            <T context="join a chat channel">Join</T>
                          </Button>
                        )}
                      </li>
                    ))}
                  </ul>
                </ScrollArea>
              </div>
            )}
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}

/**
 * Channel details: topic and name, members, leaving, and archiving. Controls show to members;
 * the relay decides who may change what and its refusal is shown as said.
 */
export function TeamRelayChannelInfoDialog({
  environmentId,
  overview,
  channel,
  isOrgAdmin,
  onClose,
  onChanged,
  onLeft,
  confirmLeave = false,
  confirmArchive = false,
}: {
  /** Shows only the question, closing the dialog with the answer. */
  readonly confirmLeave?: boolean;
  readonly confirmArchive?: boolean;
  readonly environmentId: EnvironmentId;
  readonly overview: TeamRelayChatOverview;
  readonly channel: TeamRelayChatChannel;
  readonly isOrgAdmin: boolean;
  readonly onClose: () => void;
  readonly onChanged: () => void;
  readonly onLeft: () => void;
}) {
  const gt = useGT();
  const { act, failure, busy } = useTeamRelayChatAction(environmentId);
  const [name, setName] = useState(channel.name);
  const [about, setAbout] = useState(channel.about ?? "");
  const [confirm, setConfirm] = useState<"leave" | "archive" | null>(
    confirmLeave ? "leave" : confirmArchive ? "archive" : null,
  );
  const onlyConfirm = confirmLeave || confirmArchive;
  const editable = channel.member && !channel.archived && channel.kind !== "dm";
  // Group mentions also say who is an admin; changing the rules has its own flag.
  const managed = isPingFeatureOn(useServerConfigs().get(environmentId), "channelAdmin");
  const metadataChanged = name.trim() !== channel.name || about.trim() !== (channel.about ?? "");
  const addable = channelPeople(overview).filter(
    (person) => !channel.members.includes(person.pubkey),
  );

  const run = async (input: Parameters<typeof act>[0]) => {
    const result = await act(input);
    if (result !== null) onChanged();
    return result;
  };
  const saveMetadata = () =>
    run({
      _tag: "editMetadata",
      groupId: channel.groupId,
      ...(name.trim() && name.trim() !== channel.name ? { name: name.trim() } : {}),
      ...(about.trim() !== (channel.about ?? "") ? { about: about.trim() } : {}),
    });
  const leave = async () => {
    if (!onlyConfirm) setConfirm(null);
    if ((await run({ _tag: "leave", groupId: channel.groupId })) !== null) onLeft();
  };
  const archive = async () => {
    if (!onlyConfirm) setConfirm(null);
    const archived = await run({ _tag: "archiveChannel", groupId: channel.groupId });
    if (onlyConfirm && archived !== null) onClose();
  };

  const confirmation = (
    <AlertDialog
      open={confirm !== null}
      onOpenChange={(open) => {
        if (!open && !busy) {
          if (onlyConfirm) onClose();
          else setConfirm(null);
        }
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {confirm === "archive"
              ? gt`Archive ${{ channel: channel.name }}?`
              : gt`Leave ${{ channel: channel.name }}?`}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {confirm === "archive"
              ? gt`It becomes read-only for everyone. Nothing is deleted. Restoring it requires a relay that supports restoring channels.`
              : channel.kind === "private"
                ? gt`It's private, so you'll need someone in it to add you back.`
                : gt`You can rejoin this channel from Browse channels.`}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {onlyConfirm && failure ? (
          <p role="alert" className="text-sm text-destructive">
            {failure}
          </p>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button
            disabled={busy}
            variant="destructive"
            onClick={() => void (confirm === "archive" ? archive() : leave())}
          >
            {confirm === "archive" ? gt`Archive` : gt`Leave`}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
  if (onlyConfirm) return confirmation;

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>Channel details</T>
          </DialogTitle>
          <DialogDescription>
            {channel.archived
              ? gt`Archived: read-only for everyone. Its history is kept forever.`
              : gt`Messages here are kept forever.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="grid gap-4">
            {channel.kind !== "dm" ? (
              <form
                className="grid gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (metadataChanged) void saveMetadata();
                }}
              >
                <label className="grid gap-1 text-sm">
                  <T>Name</T>
                  <Input
                    value={name}
                    disabled={!editable}
                    onChange={(event) => setName(event.currentTarget.value)}
                  />
                </label>
                <label className="grid gap-1 text-sm">
                  <T>Topic</T>
                  <Textarea
                    value={about}
                    disabled={!editable}
                    className="min-h-14"
                    onChange={(event) => setAbout(event.currentTarget.value)}
                  />
                </label>
                {editable ? (
                  <div className="flex justify-end">
                    <Button
                      type="submit"
                      size="sm"
                      variant={dialogPrimaryVariant(metadataChanged)}
                      disabled={busy || !metadataChanged}
                    >
                      <T>Save</T>
                    </Button>
                  </div>
                ) : null}
              </form>
            ) : null}
            {editable && channel.admin && managed ? (
              <fieldset className="grid gap-2 text-sm">
                <legend className="mb-2 font-medium">
                  <T>Channel permissions</T>
                </legend>
                {(["posting", "mentionAll"] as const).map((field) => (
                  <label className="flex items-center justify-between gap-2" key={field}>
                    {field === "posting"
                      ? gt`Only admins can post in the channel`
                      : gt`Only admins can mention everyone`}
                    <Switch
                      checked={channel[field] === "admins"}
                      disabled={busy}
                      onCheckedChange={(checked) =>
                        void run({
                          _tag: "channelRules",
                          groupId: channel.groupId,
                          ...(field === "posting"
                            ? { posting: checked ? "admins" : "everyone" }
                            : { mentionAll: checked ? "admins" : "everyone" }),
                        })
                      }
                    />
                  </label>
                ))}
                <p className="text-messaging-muted text-xs">
                  <T>Members can always reply in threads.</T>
                </p>
              </fieldset>
            ) : null}
            {channel.kind === "private" || channel.kind === "public" ? (
              <PingWebhooks
                environmentId={environmentId}
                groupId={channel.groupId}
                canCreate={editable}
              />
            ) : null}
            <section className="grid gap-1.5" aria-label={gt`Members`}>
              <h3 className="font-medium text-sm">
                {channel.members.length === 1
                  ? gt`1 member`
                  : gt`${{ count: channel.members.length }} members`}
              </h3>
              <div className="overflow-hidden rounded-lg border">
                <ScrollArea scrollFade className="max-h-80">
                  <ul className="grid gap-0.5 p-1">
                    {channel.members.map((member) => {
                      return (
                        <li
                          key={member}
                          className="flex min-h-9 items-center gap-2.5 rounded-md px-2 py-1 text-sm"
                        >
                          <TeamRelayPersonPopover
                            pubkey={member}
                            overview={overview}
                            trigger={
                              <span className="flex min-w-0 items-center gap-2.5">
                                <TeamRelayAvatar
                                  pubkey={member}
                                  people={overview.people}
                                  size={24}
                                  surface="elevated"
                                />
                                <span className="truncate">
                                  {displayName(member, overview.people)}
                                  {member === overview.me ? ` ${gt`(you)`}` : ""}
                                </span>
                              </span>
                            }
                          />
                          <span className="flex-1" />
                          {editable && member !== overview.me ? (
                            <Button
                              size="icon-xs"
                              variant="ghost"
                              disabled={busy}
                              aria-label={gt`Remove ${{ name: displayName(member, overview.people) }}`}
                              onClick={() =>
                                void run({
                                  _tag: "removeUser",
                                  groupId: channel.groupId,
                                  pubkey: member,
                                })
                              }
                            >
                              <UserMinusIcon />
                            </Button>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                </ScrollArea>
              </div>
              {editable ? (
                <p className="text-messaging-muted text-xs">
                  <T>Only approved team bots can join channels. Type @ to mention one.</T>
                </p>
              ) : null}
              {editable && addable.length > 0 ? (
                <Select
                  value=""
                  disabled={busy}
                  onValueChange={(value) => {
                    if (value)
                      void run({
                        _tag: "putUser",
                        groupId: channel.groupId,
                        people: [value as string],
                      });
                  }}
                >
                  <SelectTrigger size="sm" aria-label={gt`Add a person or bot`}>
                    <SelectValue>{gt`Add a person or bot`}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {addable.map((person) => (
                      <SelectItem key={person.pubkey} value={person.pubkey}>
                        {person.bot ? (
                          <BotIcon aria-hidden className="size-3.5 opacity-70" />
                        ) : null}
                        {person.displayName}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              ) : null}
            </section>
            {failure ? (
              <p className="text-destructive text-sm" role="alert">
                {failure}
              </p>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter className="flex-wrap">
          {isOrgAdmin && channel.kind !== "dm" ? (
            channel.archived ? (
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => void run({ _tag: "restoreChannel", groupId: channel.groupId })}
              >
                <T>Restore channel</T>
              </Button>
            ) : (
              <Button variant="outline" disabled={busy} onClick={() => setConfirm("archive")}>
                <ArchiveIcon />
                <T>Archive channel</T>
              </Button>
            )
          ) : null}
          {channel.member && (channel.kind === "public" || channel.kind === "private") ? (
            <Button
              variant="ghost-destructive"
              disabled={busy}
              onClick={() => (channel.kind === "private" ? setConfirm("leave") : void leave())}
            >
              <T context="leave a chat channel">Leave channel</T>
            </Button>
          ) : null}
          <Button onClick={onClose}>
            <T context="button that closes the dialog">Done</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
      {confirmation}
    </Dialog>
  );
}

const MAX_DM_SEATS = 9;

/**
 * New DM: up to nine people counting you. Confidential (end-to-end encrypted) works only one to
 * one with a person, and only when the org gave you confidential mode.
 */
export function TeamRelayNewDmDialog({
  environmentId,
  overview,
  onClose,
  onStarted,
}: {
  readonly environmentId: EnvironmentId;
  readonly overview: TeamRelayChatOverview;
  readonly onClose: () => void;
  readonly onStarted: (conversation: TeamRelayConversation) => void;
}) {
  const gt = useGT();
  const { act, failure, busy } = useTeamRelayChatAction(environmentId);
  const [filter, setFilter] = useState("");
  const [people, setPeople] = useState<ReadonlyArray<string>>([]);
  const [confidential, setConfidential] = useState(false);
  const others = otherPeople(overview);
  const candidates = others.filter((person) =>
    person.displayName.toLowerCase().includes(filter.trim().toLowerCase()),
  );
  const seats = people.length + 1;
  const full = seats >= MAX_DM_SEATS;
  const pickedBot = others.some((person) => people.includes(person.pubkey) && person.bot);
  const confidentialBlocked = !overview.confidentialMode
    ? gt`Confidential DMs are off for you. Ask an admin to turn them on.`
    : people.length > 1
      ? gt`Confidential DMs are one to one.`
      : pickedBot
        ? gt`Bots can't join confidential DMs.`
        : null;
  const useConfidential = confidential && confidentialBlocked === null;

  const start = async () => {
    if (people.length === 0) return;
    if (useConfidential) return onStarted({ _tag: "confidential", peer: people[0]! });
    const result = await act({ _tag: "startDm", people: [...people] });
    if (result?.groupId) onStarted({ _tag: "group", groupId: result.groupId });
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>New message</T>
          </DialogTitle>
          {useConfidential ? (
            <DialogDescription>
              {gt`Only you and this person can read it. It isn't covered by your org's records.`}
            </DialogDescription>
          ) : null}
          <Input
            autoFocus
            className="mt-2"
            aria-label={gt`Find people and bots`}
            placeholder={gt`Find people and bots`}
            value={filter}
            onChange={(event) => setFilter(event.currentTarget.value)}
          />
          <p className="text-messaging-muted text-xs" role="status">
            {people.length === 0
              ? gt`Pick up to ${{ max: MAX_DM_SEATS - 1 }} people or bots.`
              : gt`${{ picked: people.length }} of ${{ max: MAX_DM_SEATS - 1 }} picked`}
          </p>
        </DialogHeader>
        <DialogPanel>
          <div className="grid gap-3">
            <TeamRelayPeoplePicker
              overview={overview}
              candidates={candidates}
              selected={people}
              onChange={setPeople}
              full={full}
              label={gt`People and bots`}
            />
            {overview.confidentialMode ? (
              <div className="grid gap-1">
                <label className="flex items-center gap-2 text-sm">
                  <Switch
                    checked={useConfidential}
                    disabled={confidentialBlocked !== null}
                    onCheckedChange={setConfidential}
                  />
                  <LockIcon aria-hidden className="size-3.5 opacity-70" />
                  <T>Confidential (end-to-end encrypted)</T>
                </label>
                {confidentialBlocked !== null && people.length > 0 ? (
                  <p className="text-messaging-muted text-xs">{confidentialBlocked}</p>
                ) : null}
              </div>
            ) : null}
            {failure ? (
              <p className="text-destructive text-sm" role="alert">
                {failure}
              </p>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy}>
            <T>Cancel</T>
          </Button>
          <Button
            variant={dialogPrimaryVariant(people.length > 0)}
            disabled={busy || people.length === 0}
            onClick={() => void start()}
          >
            <T context="start a conversation">Start</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
