import { isBotsProject } from "@t3tools/client-runtime/state/projects";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import {
  defaultThreadInviteLevel,
  threadInviteConversationKind,
  threadInviteExpiryOptions,
  threadInviteLevels,
} from "@t3tools/client-runtime/state/team-relay-thread-invites";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { teamRelayFailure } from "@t3tools/client-runtime/state/team-relay";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  TeamRelayChatChannel,
  TeamRelayChatOverview,
  TeamRelayThreadInviteLevel,
} from "@t3tools/contracts/teamRelayChat";
import { T, useGT, useMessages } from "gt-react";
import { ChevronLeftIcon } from "lucide-react";
import { useState } from "react";

import { useProjects, useServerConfigs, useVisibleThreadShells } from "~/state/entities";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { useAtomCommand } from "~/state/use-atom-command";
import { cn } from "~/lib/utils";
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
import { Radio, RadioGroup } from "../ui/radio-group";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { dialogPrimaryVariant } from "./messagingDialog";
import { TeamRelayPeoplePicker } from "./TeamRelayPeoplePicker";
import { dmTitle } from "./teamRelayChat.logic";
import {
  INVITE_LEVEL_DETAILS,
  INVITE_LEVEL_LABELS,
  inviteExpiryLabel,
} from "./teamRelayThreadInvite.labels";
import { threadPickerSections, type PickerProject } from "./teamRelayThreadPicker.logic";

const NOTE_MAX = 500;

/**
 * Invites people to one of this person's threads in The Hub: pick the thread (from Messaging) or the
 * conversation (from Code), then who, what they may do and for how long. Sending posts the invite
 * in the conversation; each invitee joins from its card.
 */
export function TeamRelayThreadInviteDialog({
  environmentId,
  overview,
  conversation: fixedConversation,
  rootId,
  threadId: fixedThread,
  onClose,
  onSent,
}: {
  readonly environmentId: EnvironmentId;
  readonly overview: TeamRelayChatOverview;
  /** Where the invite is posted; without it the dialog asks. */
  readonly conversation?: string | undefined;
  /** Posts it as a reply in this message's thread. */
  readonly rootId?: string | undefined;
  /** The thread to invite to; without it the dialog asks. */
  readonly threadId?: ThreadId | undefined;
  readonly onClose: () => void;
  readonly onSent?: (() => void) | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [threadId, setThreadId] = useState<ThreadId | null>(fixedThread ?? null);
  const [conversation, setConversation] = useState<string | null>(fixedConversation ?? null);
  const shells = useVisibleThreadShells();
  const allProjects = useProjects();
  const serverConfigs = useServerConfigs();
  const botsRoot = serverConfigs.get(environmentId)?.botsWorkspaceRoot ?? null;
  const projects: PickerProject[] = allProjects
    .filter((project) => project.environmentId === environmentId)
    .map((project) => ({
      id: project.id,
      title: project.title,
      bots: isBotsProject(project, botsRoot),
    }));
  const threads = shells.filter((shell) => shell.environmentId === environmentId);
  const thread = threads.find((shell) => shell.id === threadId);
  const channel = overview.channels.find((candidate) => candidate.groupId === conversation);
  const shared = new Set(
    overview.channels.flatMap((candidate) =>
      candidate.kind === "t3_thread" && candidate.owner && candidate.threadId
        ? [candidate.threadId]
        : [],
    ),
  );

  const step = threadId === null ? "thread" : conversation === null ? "conversation" : "configure";
  const back =
    step === "configure"
      ? fixedThread === undefined
        ? () => setThreadId(null)
        : fixedConversation === undefined
          ? () => setConversation(null)
          : undefined
      : undefined;

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {step === "conversation" ? <T>Share to Messaging</T> : <T>Invite to The Hub thread</T>}
          </DialogTitle>
          <DialogDescription>
            {step === "thread"
              ? gt`Pick one of your threads. People see it from when they join, not before.`
              : step === "conversation"
                ? gt`Pick where to post the invite. Only the people there now can join.`
                : thread
                  ? thread.title
                  : null}
          </DialogDescription>
        </DialogHeader>
        {step === "thread" ? (
          <TeamRelayThreadPicker
            threads={threads}
            projects={projects}
            shared={shared}
            onPick={(id) => setThreadId(id)}
          />
        ) : step === "conversation" ? (
          <ConversationPicker overview={overview} onPick={setConversation} />
        ) : channel && threadId !== null ? (
          <InviteForm
            key={`${threadId}:${conversation}`}
            environmentId={environmentId}
            overview={overview}
            channel={channel}
            threadId={threadId}
            rootId={rootId}
            project={projects.find((project) => project.id === thread?.projectId)?.title}
            onBack={back}
            onSent={() => {
              onSent?.();
              onClose();
            }}
            onCancel={onClose}
            messages={messages}
          />
        ) : (
          <DialogPanel>
            <p className="text-messaging-muted text-sm">{gt`That conversation isn't available.`}</p>
          </DialogPanel>
        )}
        {step !== "configure" ? (
          <DialogFooter>
            <Button size="sm" variant="outline" onClick={onClose}>
              <T>Cancel</T>
            </Button>
          </DialogFooter>
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

type Shell = ReturnType<typeof useVisibleThreadShells>[number];

export function TeamRelayThreadPicker({
  threads,
  projects,
  shared,
  onPick,
}: {
  readonly threads: ReadonlyArray<Shell>;
  readonly projects: ReadonlyArray<PickerProject>;
  readonly shared: ReadonlySet<string>;
  readonly onPick: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const [view, setView] = useState<"recent" | "project">("recent");
  const sections = threadPickerSections({ threads, projects, query });
  const projectTitle = (id: string) => projects.find((project) => project.id === id)?.title ?? "";
  const row = (shell: Shell) => (
    <button
      key={shell.id}
      type="button"
      data-thread-option
      className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-start hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
      onClick={() => onPick(shell.id)}
    >
      <span className="grid min-w-0 flex-1">
        <span className="truncate text-sm">{shell.title}</span>
        <span className="truncate text-messaging-muted text-xs">
          {[projectTitle(shell.projectId), shell.branch].filter(Boolean).join(" · ")}
        </span>
      </span>
      {isThreadWorking(shell) ? (
        <Badge variant="outline" size="sm">
          {gt`Working`}
        </Badge>
      ) : null}
      {shared.has(shell.id) ? (
        <Badge variant="outline" size="sm">
          {gt({ context: "a thread already shared in Messaging" })`Shared`}
        </Badge>
      ) : null}
    </button>
  );
  const section = (label: string, list: ReadonlyArray<Shell>) =>
    list.length === 0 ? null : (
      <div role="group" aria-label={label} className="grid gap-0.5">
        <p className="px-2 pt-2 font-medium text-messaging-muted text-xs">{label}</p>
        {list.map(row)}
      </div>
    );
  const empty =
    sections.recent.length === 0 && sections.pinned.length === 0 && sections.byProject.length === 0;
  return (
    <DialogPanel>
      <div className="grid gap-2">
        <div className="flex gap-2">
          <Input
            size="sm"
            type="search"
            autoFocus
            aria-label={gt`Search threads`}
            placeholder={gt`Search threads`}
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
          />
          {query.trim() === "" ? (
            <Select value={view} onValueChange={(value) => value && setView(value)}>
              <SelectTrigger size="sm" className="w-auto" aria-label={gt`Group threads`}>
                <SelectValue>{view === "recent" ? gt`Recent` : gt`By project`}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="recent">{gt`Recent`}</SelectItem>
                <SelectItem value="project">{gt`By project`}</SelectItem>
              </SelectPopup>
            </Select>
          ) : null}
        </div>
        <div className="overflow-hidden rounded-lg border">
          <ScrollArea scrollFade className="max-h-80">
            <div className="grid gap-1 p-1">
              {empty ? (
                <p className="px-2 py-2 text-messaging-muted text-sm">
                  {query.trim() === "" ? gt`You have no threads to share.` : gt`No threads match.`}
                </p>
              ) : query.trim() !== "" ? (
                section(gt`Matches`, sections.recent)
              ) : view === "project" ? (
                sections.byProject.map((group) => (
                  <div key={group.project.id}>{section(group.project.title, group.threads)}</div>
                ))
              ) : (
                <>
                  {section(gt`Pinned`, sections.pinned)}
                  {section(gt`Working now`, sections.working)}
                  {section(gt`Recent`, sections.recent)}
                </>
              )}
            </div>
          </ScrollArea>
        </div>
      </div>
    </DialogPanel>
  );
}

function ConversationPicker({
  overview,
  onPick,
}: {
  readonly overview: TeamRelayChatOverview;
  readonly onPick: (groupId: string) => void;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const name = (channel: TeamRelayChatChannel) =>
    channel.kind === "dm" ? dmTitle(channel, overview) : `#${channel.name}`;
  const options = overview.channels
    .filter(
      (channel) =>
        channel.member &&
        !channel.archived &&
        channel.kind !== "t3_thread" &&
        name(channel).toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()),
    )
    .toSorted((a, b) => b.lastActivityAt - a.lastActivityAt);
  return (
    <DialogPanel>
      <div className="grid gap-2">
        <Input
          size="sm"
          type="search"
          autoFocus
          aria-label={gt`Search conversations`}
          placeholder={gt`Search channels and DMs`}
          value={query}
          onChange={(event) => setQuery(event.currentTarget.value)}
        />
        <div className="overflow-hidden rounded-lg border">
          <ScrollArea scrollFade className="max-h-80">
            <div className="grid gap-0.5 p-1">
              {options.length === 0 ? (
                <p className="px-2 py-2 text-messaging-muted text-sm">{gt`No conversations match.`}</p>
              ) : (
                options.map((channel) => (
                  <button
                    key={channel.groupId}
                    type="button"
                    data-conversation-option
                    className="truncate rounded-md px-2 py-1.5 text-start text-sm hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
                    onClick={() => onPick(channel.groupId)}
                  >
                    {name(channel)}
                  </button>
                ))
              )}
            </div>
          </ScrollArea>
        </div>
      </div>
    </DialogPanel>
  );
}

function InviteForm({
  environmentId,
  overview,
  channel,
  threadId,
  rootId,
  project,
  onBack,
  onSent,
  onCancel,
  messages,
}: {
  readonly environmentId: EnvironmentId;
  readonly overview: TeamRelayChatOverview;
  readonly channel: TeamRelayChatChannel;
  readonly threadId: ThreadId;
  readonly rootId: string | undefined;
  readonly project: string | undefined;
  readonly onBack: (() => void) | undefined;
  readonly onSent: () => void;
  readonly onCancel: () => void;
  readonly messages: ReturnType<typeof useMessages>;
}) {
  const gt = useGT();
  const kind = threadInviteConversationKind(channel);
  const bots = new Set(overview.people.flatMap((person) => (person.bot ? [person.pubkey] : [])));
  const candidates = channel.members
    .filter((key) => key !== overview.me && !bots.has(key))
    .flatMap((key) => {
      const person = overview.people.find((candidate) => candidate.pubkey === key);
      return [person ?? { pubkey: key, displayName: key.slice(0, 8) }];
    });
  const [everyone, setEveryone] = useState(true);
  const [people, setPeople] = useState<ReadonlyArray<string>>([]);
  const [level, setLevel] = useState<TeamRelayThreadInviteLevel>(defaultThreadInviteLevel(kind));
  const expiry = threadInviteExpiryOptions({ kind, everyone, level });
  const [picked, setPicked] = useState<number | null | undefined>(undefined);
  const seconds =
    picked !== undefined && expiry.options.includes(picked) ? picked : expiry.defaultSeconds;
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const shareAction = useAtomCommand(teamRelayEnvironment.threadShareAction, {
    label: "Thread invite",
    reportFailure: false,
  });
  const ready = candidates.length > 0 && (everyone || people.length > 0);

  const send = async () => {
    setBusy(true);
    setFailure(null);
    const trimmed = note.trim();
    const result = await shareAction({
      environmentId,
      input: {
        _tag: "invite",
        threadId,
        conversation: channel.groupId,
        ...(rootId ? { rootId } : {}),
        ...(everyone ? {} : { people: [...people] }),
        level,
        ...(project ? { project: project.slice(0, 120) } : {}),
        ...(trimmed ? { note: trimmed } : {}),
        expiresInSeconds: seconds,
      },
    });
    setBusy(false);
    if (result._tag === "Success") onSent();
    else setFailure(teamRelayFailure(squashAtomCommandFailure(result)) ?? gt`The request failed.`);
  };

  const levelLabel = (option: TeamRelayThreadInviteLevel) => messages(INVITE_LEVEL_LABELS[option]);
  return (
    <>
      <DialogPanel>
        <div className="grid gap-4">
          {candidates.length === 0 ? (
            <p className="text-messaging-muted text-sm">{gt`There's no one here to invite.`}</p>
          ) : kind === "one_to_one" ? null : (
            <div className="grid gap-2">
              <span id="invite-who" className="font-medium text-xs">
                {gt`Who can join`}
              </span>
              <RadioGroup
                aria-labelledby="invite-who"
                value={everyone ? "everyone" : "people"}
                onValueChange={(value) => setEveryone(value === "everyone")}
              >
                <label className="flex items-center gap-2 text-sm">
                  <Radio value="everyone" />
                  {gt`Everyone here now (${{ count: candidates.length }})`}
                </label>
                <label className="flex items-center gap-2 text-sm">
                  <Radio value="people" />
                  {gt`Only some people`}
                </label>
              </RadioGroup>
              {everyone ? (
                <p className="text-messaging-muted text-xs">
                  {gt`People who join the conversation later can't use this invite.`}
                </p>
              ) : (
                <TeamRelayPeoplePicker
                  overview={overview}
                  candidates={candidates}
                  selected={people}
                  onChange={setPeople}
                  label={gt`People to invite`}
                />
              )}
            </div>
          )}
          <div className="grid gap-2">
            <span id="invite-level" className="font-medium text-xs">
              {gt`What they can do`}
            </span>
            <RadioGroup
              aria-labelledby="invite-level"
              value={level}
              onValueChange={(value) => setLevel(value as TeamRelayThreadInviteLevel)}
            >
              {threadInviteLevels().map((option) => (
                <label
                  key={option}
                  className={cn(
                    "flex cursor-pointer items-start gap-2 rounded-lg border p-2 text-sm",
                    option === level ? "border-ring/60 bg-accent/40" : "border-border",
                  )}
                >
                  <Radio value={option} className="mt-0.5" />
                  <span className="grid">
                    <span>{levelLabel(option)}</span>
                    <span className="text-messaging-muted text-xs">
                      {messages(INVITE_LEVEL_DETAILS[option])}
                    </span>
                  </span>
                </label>
              ))}
            </RadioGroup>
            {level === "prompt" ? (
              <p className="text-warning text-xs" role="note">
                {gt`Their prompts run your agent on your plan and count against your usage. Approvals stay with you.`}
              </p>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-xs">{gt`Invite expires after`}</span>
            <Select
              value={seconds === null ? "never" : String(seconds)}
              onValueChange={(value) =>
                value && setPicked(value === "never" ? null : Number(value))
              }
            >
              <SelectTrigger size="sm" className="w-auto" aria-label={gt`Invite expires after`}>
                <SelectValue>{inviteExpiryLabel(seconds, gt)}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {expiry.options.map((option) => (
                  <SelectItem
                    key={option ?? "never"}
                    value={option === null ? "never" : String(option)}
                  >
                    {inviteExpiryLabel(option, gt)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
          <Textarea
            aria-label={gt`Note`}
            placeholder={gt`Add a note (optional)`}
            maxLength={NOTE_MAX}
            value={note}
            onChange={(event) => setNote(event.currentTarget.value)}
          />
          <p className="text-messaging-muted text-xs">
            {gt`They see the thread from when they join. Every invite and join is kept in your org's records.`}
          </p>
          {failure ? (
            <p role="alert" className="text-destructive text-xs">
              {failure}
            </p>
          ) : null}
        </div>
      </DialogPanel>
      <DialogFooter>
        {onBack ? (
          <Button size="sm" variant="ghost" className="me-auto" onClick={onBack} disabled={busy}>
            <ChevronLeftIcon aria-hidden />
            <T>Back</T>
          </Button>
        ) : null}
        <Button size="sm" variant="outline" onClick={onCancel} disabled={busy}>
          <T>Cancel</T>
        </Button>
        <Button
          size="sm"
          variant={dialogPrimaryVariant(ready)}
          disabled={!ready || busy}
          onClick={() => void send()}
        >
          <T context="send a thread invite">Send invite</T>
        </Button>
      </DialogFooter>
    </>
  );
}
