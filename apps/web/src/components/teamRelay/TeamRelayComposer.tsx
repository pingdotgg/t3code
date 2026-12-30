import { isPingFeatureOn } from "@t3tools/client-runtime/ping-features";
import {
  matchPingCommands,
  parsePingCommand,
  pingCommandQuery,
  type PingCommand,
} from "@t3tools/client-runtime/state/ping-commands";
import {
  matchPingGroupTargets,
  pingGroupMentionFields,
  pingGroupMentionsIn,
  type PingGroupTarget,
} from "@t3tools/client-runtime/state/ping-mentions";
import { scheduleMessage } from "@t3tools/client-runtime/state/ping-later";
import { pingBotCommands, pingEmojiMatches } from "@t3tools/client-runtime/state/ping-emoji";
import { PingEmojiGlyph, usePingEmoji } from "./ping/PingEmojiAdminImages";
import type { PingDraft } from "@t3tools/client-runtime/state/ping-sidebar";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  TEAM_RELAY_MAX_UPLOAD_BYTES,
  type TeamRelayAttachment,
  type TeamRelayChatOverview,
  type TeamRelayChatPerson,
  type TeamRelayGroupMention,
} from "@t3tools/contracts/teamRelayChat";
import { T, useGT, useMessages } from "gt-react";
import {
  AtSignIcon,
  BotIcon,
  CaseSensitiveIcon,
  LoaderIcon,
  PaperclipIcon,
  PlusIcon,
  UsersIcon,
  XIcon,
} from "lucide-react";
import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { ComposerSurface, composerMainSurfaceClassName } from "../chat/ComposerSurface";
import { ComposerBanner } from "../chat/ComposerBanner";
import { emojiMatches } from "./teamRelayEmoji";
import { PingSchedule } from "./ping/PingSchedule";
import { useComposerDraft, type RelayDrafts } from "./ping/PingDraftsComposer";
import { toastManager } from "../ui/toast";
import { cn, randomUUID } from "~/lib/utils";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Toggle } from "../ui/toggle";
import {
  applyMention,
  displayName,
  mentionAt,
  mentionCandidates,
  mentionedPubkeys,
  operationIdFor,
  readFileAsBase64,
} from "./teamRelayChat.logic";
import { pingFileUploadLimit, uploadPingFile } from "./ping/PingFilesHttp";
import { useServerConfigs } from "~/state/entities";
import { applyFormat, FORMAT_SHORTCUT_KEYS, type TeamRelayFormat } from "./teamRelayComposerFormat";
import {
  COMPOSER_ICON,
  ComposerTool,
  ComposerToolDivider,
  keepComposerFocus,
  TeamRelayComposerEmoji,
  TeamRelayFormattingBar,
  TeamRelaySendButton,
} from "./TeamRelayComposerToolbar";
import { TeamRelayAvatar } from "./TeamRelayAvatar";
import { PingCommandOption, PingGroupOption } from "./ping/PingSlashMenu";
import { useTeamRelayChatAction } from "./useTeamRelayChatAction";

// At rest the edge is the divider token, so the box never outshines the messages; only a
// focused field turns the ring colour.
const RELAY_COMPOSER_OUTLINE =
  "[--chat-composer-contrast-outline:var(--border)] has-[textarea:focus-visible]:[--chat-composer-contrast-outline:var(--ring)]";

export type { RelayDrafts } from "./ping/PingDraftsComposer";

export interface TeamRelayComposerSubmit {
  readonly replyTo?: string;
  readonly alsoToChannel?: boolean;
  readonly content: string;
  readonly bot?: string;
  readonly mentions: ReadonlyArray<string>;
  readonly groupMention?: TeamRelayGroupMention;
  /** User groups it mentions, by id. */
  readonly userGroups?: ReadonlyArray<string>;
  readonly attachments: ReadonlyArray<TeamRelayAttachment>;
  readonly clientOperationId: string;
}

/** What a slash command did: it sends `content`, it's finished, or it kept the draft to fix. */
export type PingCommandOutcome =
  | { readonly _tag: "message"; readonly content: string }
  | { readonly _tag: "done" }
  | { readonly _tag: "keep" };

export interface TeamRelayComposerCommands {
  readonly list: ReadonlyArray<PingCommand>;
  /** Runs the command a draft holds; null when the draft is a message. */
  readonly run: (text: string, picked: PingDraft["picked"]) => Promise<PingCommandOutcome | null>;
}

const NO_GROUPS: ReadonlyArray<PingGroupTarget> = [];

/**
 * The message box: `@` opens a picker of people and bots, files upload as they're picked and
 * can be removed before sending, and a retried send keeps its operation id.
 */
export function TeamRelayComposer({
  environmentId,
  overview,
  groupId,
  channelName,
  members,
  drafts,
  draftKey,
  initialDraft = "",
  label,
  placeholder,
  submitLabel,
  allowAttachments,
  allowMentions,
  busy,
  banner,
  extra,
  renderFooter,
  autoFocus,
  onSubmit,
  onEditLast,
  onEscape,
  onTyping,
  invite,
  commands,
  groups = NO_GROUPS,
}: {
  readonly environmentId: EnvironmentId;
  readonly overview: TeamRelayChatOverview;
  /** The channel files upload to and bots join; null for a confidential DM. */
  readonly groupId: string | null;
  readonly channelName: string;
  readonly members: ReadonlyArray<string>;
  readonly drafts: RelayDrafts;
  readonly draftKey: string | null;
  readonly initialDraft?: string;
  readonly label: string;
  readonly placeholder: string;
  readonly submitLabel: string;
  readonly allowAttachments: boolean;
  readonly allowMentions: boolean;
  readonly busy: boolean;
  readonly banner?: ReactNode;
  /** Sits in the toolbar, just before Send. */
  readonly extra?: ReactNode;
  /** A row under the box, for options that change who receives the message. */
  readonly renderFooter?: ((also: boolean, set: (next: boolean) => void) => ReactNode) | undefined;
  readonly autoFocus?: boolean;
  /** Resolves true once sent; false keeps the draft for another try. */
  readonly onSubmit: (submit: TeamRelayComposerSubmit) => Promise<boolean>;
  readonly onEditLast?: (() => void) | undefined;
  readonly onEscape?: (() => void) | undefined;
  /** Called on each edit that leaves text; the caller throttles what it sends. */
  readonly onTyping?: (() => void) | undefined;
  /** "Invite to The Hub thread…" in the + menu; `disabled` says why it can't be used here. */
  readonly invite?: { readonly onInvite: () => void; readonly disabled?: string } | undefined;
  /** Slash commands; without them a leading `/` is text. */
  readonly commands?: TeamRelayComposerCommands | undefined;
  /** Mentions of everyone or a user group that this person can use here. */
  readonly groups?: ReadonlyArray<PingGroupTarget> | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const listId = useId();
  const textarea = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const { act, failure, setFailure, busy: uploading } = useTeamRelayChatAction(environmentId);
  const {
    current,
    latest,
    changeDraft: editDraft,
    resolveConflict,
    actions,
  } = useComposerDraft(environmentId, overview, drafts, draftKey, initialDraft, groups);
  const serverConfig = useServerConfigs().get(environmentId);
  const filesEnabled = isPingFeatureOn(serverConfig, "files");
  const uploadLimit = filesEnabled
    ? pingFileUploadLimit(serverConfig, environmentId)
    : { maxBytes: TEAM_RELAY_MAX_UPLOAD_BYTES, indirect: false };
  const maxUploadBytes = uploadLimit.maxBytes;
  const maxUploadMb = Math.floor(maxUploadBytes / (1024 * 1024));
  const { text: draft, picked, attachments } = current;
  const [caret, setCaret] = useState(draft.length);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const [active, setActive] = useState(0);
  const [selectedCommand, setSelectedCommand] = useState<string | null>(null);
  const changeDraft = (patch: Partial<PingDraft>) => {
    if (patch.text !== undefined && patch.text.split(/\s/, 1)[0] !== draft.split(/\s/, 1)[0])
      setSelectedCommand(null);
    editDraft(patch);
  };
  const [uploadingNames, setUploadingNames] = useState<ReadonlyArray<string>>([]);
  const [operation, setOperation] = useState<{ key: string; id: string } | null>(null);
  const [botsToAdd, setBotsToAdd] = useState<ReadonlyArray<TeamRelayChatPerson>>([]);
  const [sending, setSending] = useState(false);
  const [formatting, setFormatting] = useState(false);

  const mention = allowMentions && dismissedAt !== caret ? mentionAt(draft, caret) : null;
  const inDm = overview.channels.some(
    (channel) => channel.groupId === groupId && channel.kind === "dm",
  );
  const shortcode =
    dismissedAt !== caret && /(?:^|\s):([a-z0-9_+-]{1,40}:?)$/i.exec(draft.slice(0, caret));
  const custom = usePingEmoji();
  const botCommands =
    allowMentions && groupId
      ? pingBotCommands(overview.channels.find((c) => c.groupId === groupId)?.botCommands)
      : [];
  const commandName = draft.startsWith("/") ? draft.split(/\s/, 1)[0] : undefined;
  const botMatches = botCommands.filter((c) => "/" + c.name === commandName);
  const botCommand = selectedCommand
    ? botMatches.find((c) => c.id === selectedCommand)
    : botMatches.length === 1
      ? botMatches[0]
      : undefined;
  const commandQuery =
    (commands || botCommands.length > 0) && dismissedAt !== caret && !sending
      ? pingCommandQuery(draft, caret)
      : null;
  const parsedCommand = commands ? parsePingCommand(draft, commands.list) : null;
  const command = parsedCommand?.command;
  const canSchedule = !parsedCommand && !botMatches.length && !selectedCommand;
  // A command that sends nothing only acts on the people it names.
  const notifies = !command || command.sends === true;
  // A bot's command goes to that bot, so it can't mention a group.
  const matchedGroups =
    mention && notifies && !botCommand
      ? matchPingGroupTargets(mention.query, groups).map((group) => ({ group }))
      : [];
  const isExact = ({ group }: { readonly group: PingGroupTarget }) =>
    group.handle.toLowerCase() === mention?.query.toLowerCase();
  const candidates =
    commandQuery !== null
      ? [
          ...matchPingCommands(commandQuery, commands?.list ?? []).map((match) => ({
            command: match,
          })),
          ...botCommands.filter((c) => c.name.startsWith(commandQuery)).slice(0, 8),
        ]
      : mention
        ? [
            ...matchedGroups.filter(isExact),
            ...mentionCandidates(mention.query, overview, members)
              .filter((person) => !inDm || !person.bot || members.includes(person.pubkey))
              // Leaves the groups in view when nothing narrows the list yet.
              .slice(0, Math.max(8 - matchedGroups.length, 4)),
            ...matchedGroups.filter((match) => !isExact(match)),
          ]
        : shortcode
          ? [
              ...pingEmojiMatches(custom, shortcode[1]!, 8),
              ...emojiMatches(shortcode[1]!, 8),
            ].slice(0, 8)
          : [];
  const open = candidates.length > 0;
  const activeIndex = Math.min(active, Math.max(candidates.length - 1, 0));
  const mentioned = allowMentions
    ? mentionedPubkeys(draft, picked, overview).filter((key) => !inDm || members.includes(key))
    : [];
  const botsNotified =
    mentioned.length === 0 || !notifies
      ? []
      : overview.people.filter(
          (person) => person.bot === true && mentioned.includes(person.pubkey),
        );
  const groupsNamed =
    allowMentions && notifies && !botCommand ? pingGroupMentionsIn(draft, groups, picked) : [];
  const canSend =
    !busy &&
    !sending &&
    uploadingNames.length === 0 &&
    (draft.trim() !== "" || attachments.length > 0);

  // Restore the selection as soon as React commits the edit. Waiting for a
  // frame can move the caret backwards after the user has already typed.
  const pendingSelection = useRef<{ start: number; end: number } | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- DOM selection must follow the controlled textarea value before the next keystroke.
  useLayoutEffect(() => {
    const selection = pendingSelection.current;
    if (selection === null) return;
    pendingSelection.current = null;
    textarea.current?.focus();
    textarea.current?.setSelectionRange(selection.start, selection.end);
  });

  const select = (start: number, end = start) => {
    pendingSelection.current = { start, end };
    setCaret(end);
  };

  const pick = (person: (typeof candidates)[number]) => {
    if ("command" in person || "help" in person) {
      const { name, args } = "command" in person ? person.command : person;
      const text = `/${name}${args || "help" in person ? " " : ""}`;
      changeDraft({ text: text + draft.slice(caret).trimStart() });
      if ("help" in person) setSelectedCommand(person.id);
      select(text.length);
      setActive(0);
      return;
    }
    if ("group" in person) {
      if (!mention) return;
      const next = applyMention(draft, mention.start, caret, person.group.handle);
      changeDraft({ text: next.text });
      select(next.caret);
      setActive(0);
      return;
    }
    const next =
      "emoji" in person && shortcode
        ? {
            text:
              draft.slice(0, caret - shortcode[1]!.length - 1) +
              person.emoji +
              " " +
              draft.slice(caret),
            caret: caret - shortcode[1]!.length + person.emoji.length,
          }
        : "pubkey" in person && mention
          ? applyMention(draft, mention.start, caret, person.displayName)
          : null;
    if (!next) return;
    changeDraft({
      text: next.text,
      picked:
        "pubkey" in person && !picked.some((p) => p.pubkey === person.pubkey)
          ? [...picked, person]
          : picked,
    });
    select(next.caret);
    setActive(0);
  };

  const format = (kind: TeamRelayFormat) => {
    const box = textarea.current;
    if (!box || sending) return;
    const next = applyFormat(draft, box.selectionStart, box.selectionEnd, kind);
    changeDraft({ text: next.text });
    select(next.start, next.end);
  };

  const insert = (text: string) => {
    const box = textarea.current;
    if (sending) return;
    const start = box?.selectionStart ?? draft.length;
    const end = box?.selectionEnd ?? draft.length;
    changeDraft({ text: draft.slice(0, start) + text + draft.slice(end) });
    setDismissedAt(null);
    setActive(0);
    select(start + text.length);
  };

  const replyOptions = {
    ...(current.replyTo ? { replyTo: current.replyTo } : {}),
    ...(renderFooter && current.alsoToChannel ? { alsoToChannel: true } : {}),
  };
  const schedule = async (sendAt: number) => {
    if (!canSend || !groupId || !draftKey || !canSchedule) return;
    const rootId = draftKey.split("/")[1];
    const { groupMention, userGroups } = pingGroupMentionFields(groupsNamed);
    if (userGroups || botsNotified.some((bot) => !members.includes(bot.pubkey))) {
      setFailure(gt`Send user group mentions now and invite bots before scheduling.`);
      return;
    }
    setSending(true);
    const ok = await actions.save(
      scheduleMessage(randomUUID(), {
        groupId,
        hostKey: overview.me,
        sendAt,
        content: draft.trim(),
        attachments,
        mentions: mentioned,
        ...(groupMention ? { groupMention } : {}),
        ...(rootId ? { rootId, ...replyOptions } : {}),
      }),
    );
    setSending(false);
    if (!ok) return;
    changeDraft({ text: "", picked: [], attachments: [], alsoToChannel: false });
    setCaret(0);
    setOperation(null);
    toastManager.add({
      type: "success",
      title: gt`Message scheduled`,
      description: new Date(sendAt).toLocaleString(),
    });
  };

  const send = async (skipBotCheck = false) => {
    if (!canSend) return;
    if (!botCommand && (botMatches.length || selectedCommand)) {
      setFailure(gt`Choose a bot from the slash menu before sending.`);
      return;
    }
    if (botCommand && attachments.length) {
      setFailure(gt`Remove attachments before sending a bot command.`);
      return;
    }
    let content = draft.trim();
    if (commands && !botCommand) {
      setSending(true);
      const outcome = await commands.run(draft, picked);
      setSending(false);
      if (outcome?._tag === "keep") return;
      if (outcome?._tag === "done") {
        // Files picked for a message stay for the next one.
        changeDraft({ text: "", picked: [], ...(attachments.length ? {} : { attachments: [] }) });
        setCaret(0);
        return;
      }
      if (outcome) content = outcome.content;
    }
    if (!skipBotCheck && groupId !== null) {
      const outside = botsNotified.filter((bot) => !members.includes(bot.pubkey));
      if (outside.length > 0) {
        setBotsToAdd(outside);
        return;
      }
    }
    const op = operationIdFor(
      operation,
      `${content}\u0000${attachments.map((a) => a.sha256).join(",")}`,
    );
    setOperation(op);
    setSending(true);
    const ok = await onSubmit({
      ...(botCommand ? { bot: botCommand.bot } : {}),
      content,
      ...replyOptions,
      mentions: mentioned,
      ...pingGroupMentionFields(groupsNamed),
      attachments,
      clientOperationId: op.id,
    });
    setSending(false);
    if (!ok) return;
    changeDraft({ text: "", picked: [], attachments: [], alsoToChannel: false });
    setCaret(0);

    setOperation(null);
  };

  const addBotsAndSend = async () => {
    const bots = botsToAdd;
    setBotsToAdd([]);
    if (groupId === null) return;
    const result = await act({
      _tag: "putUser",
      groupId,
      people: bots.map((bot) => bot.pubkey),
    });
    if (result !== null) await send(true);
  };

  const upload = async (files: ReadonlyArray<File>) => {
    if (groupId === null) return;

    for (const file of files) {
      if (file.size > maxUploadBytes) {
        setFailure(
          uploadLimit.indirect
            ? gt`This connection accepts files up to 50 MB.`
            : gt`${{ name: file.name }} is larger than ${{ size: maxUploadMb }} MB.`,
        );
        continue;
      }
      if (file.size === 0) {
        setFailure(gt`${{ name: file.name }} is empty.`);
        continue;
      }
      setUploadingNames((names) => [...names, file.name]);
      let attachment: TeamRelayAttachment | undefined;
      if (filesEnabled) {
        const uploaded = await uploadPingFile(environmentId, groupId, file, m);
        if (uploaded.ok) attachment = uploaded.attachment;
        else setFailure(uploaded.error);
      } else {
        const result = await act({
          _tag: "upload",
          groupId,
          name: file.name,
          mime: file.type || "application/octet-stream",
          dataBase64: await readFileAsBase64(file),
        });
        attachment = result?.attachment;
      }
      setUploadingNames((names) => names.filter((name) => name !== file.name));
      if (attachment) {
        const files = latest().attachments;
        changeDraft({ attachments: [...files, attachment] });
      }
    }
  };

  const composer = (
    <ComposerSurface.Shell className={RELAY_COMPOSER_OUTLINE}>
      <ComposerSurface.Host>
        <form
          data-chat-composer-form="true"
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
        >
          {banner && (
            <ComposerBanner.Attachment>
              <ComposerBanner.Root variant="info">{banner}</ComposerBanner.Root>
            </ComposerBanner.Attachment>
          )}
          <div data-chat-composer-main-surface="true" className={composerMainSurfaceClassName()}>
            <div
              data-chat-composer-surface="true"
              className="relative grid rounded-2xl bg-messaging-elevated"
              onDragOver={(event) => {
                if (allowAttachments && event.dataTransfer.types.includes("Files"))
                  event.preventDefault();
              }}
              onDrop={(event) => {
                if (!allowAttachments || event.dataTransfer.files.length === 0) return;
                event.preventDefault();
                void upload([...event.dataTransfer.files]);
              }}
            >
              {open ? (
                <div
                  className={cn(
                    "absolute start-3 end-3 bottom-full z-20 mb-1 max-w-80 overflow-hidden rounded-lg border bg-popover text-popover-foreground shadow-lg",
                    (commandQuery !== null || matchedGroups.length > 0) && "max-w-md",
                  )}
                >
                  {/* An opaque base, so the elevated tint stays readable over messages. */}
                  <div className="bg-messaging-elevated">
                    <p
                      aria-hidden
                      className="px-3 pt-2 pb-1 font-medium text-messaging-muted text-xs"
                    >
                      {commandQuery !== null ? gt`Commands` : mention ? gt`People` : gt`Emoji`}
                    </p>
                    <ul
                      // A new list for each search, so it opens scrolled to its first match.
                      key={commandQuery ?? mention?.query}
                      id={listId}
                      role="listbox"
                      aria-label={
                        commandQuery !== null
                          ? gt`Commands`
                          : mention
                            ? gt`People and bots to mention`
                            : gt`Emoji`
                      }
                      className="grid max-h-64 overflow-y-auto px-1 pb-1"
                    >
                      {candidates.map((person, index) => {
                        const selected = index === activeIndex;
                        return (
                          <li
                            key={
                              "help" in person
                                ? person.id
                                : "emoji" in person
                                  ? person.emoji
                                  : "command" in person
                                    ? person.command.id
                                    : "group" in person
                                      ? `@${person.group.handle}`
                                      : person.pubkey
                            }
                            id={`${listId}-${index}`}
                            role="option"
                            aria-selected={selected}
                            className={cn(
                              "flex h-8 cursor-pointer items-center gap-2 rounded-md px-2 text-sm",
                              "command" in person && "h-11",
                              selected && "bg-messaging-selected",
                            )}
                            onPointerMove={() => {
                              if (!selected) setActive(index);
                            }}
                            onPointerDown={(event) => {
                              event.preventDefault();
                              pick(person);
                            }}
                          >
                            {"command" in person ? (
                              <PingCommandOption command={person.command} />
                            ) : "group" in person ? (
                              <PingGroupOption target={person.group} />
                            ) : "help" in person ? (
                              <>
                                <strong>/{person.name}</strong>
                                <span className="truncate font-medium">
                                  {displayName(person.bot, overview.people)}
                                </span>
                                <span className="truncate">
                                  {person.args} · {person.help}
                                </span>
                              </>
                            ) : "emoji" in person ? (
                              <>
                                <span
                                  aria-hidden
                                  className="w-5 text-center text-base leading-none"
                                >
                                  <PingEmojiGlyph text={person.emoji} />
                                </span>
                                <span className="truncate">:{person.alias}:</span>
                              </>
                            ) : (
                              <>
                                <TeamRelayAvatar
                                  pubkey={person.pubkey}
                                  people={overview.people}
                                  size={20}
                                  surface="elevated"
                                />
                                <span className="truncate font-medium">{person.displayName}</span>
                                {person.bot || !members.includes(person.pubkey) ? (
                                  <span
                                    // A bot's tag is visual only, so the option keeps the bot's name.
                                    aria-hidden={members.includes(person.pubkey) || undefined}
                                    className="ms-auto shrink-0 text-messaging-muted text-xs"
                                  >
                                    {members.includes(person.pubkey) ? gt`Bot` : gt`not in channel`}
                                  </span>
                                ) : null}
                              </>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                </div>
              ) : null}
              {formatting ? <TeamRelayFormattingBar onFormat={format} /> : null}
              {attachments.length > 0 || uploadingNames.length > 0 ? (
                <div className="flex flex-wrap gap-1 px-3 pt-2" aria-label={gt`Files to send`}>
                  {attachments.map((attachment) => (
                    <span
                      key={attachment.sha256}
                      className="inline-flex items-center gap-1 rounded-sm border py-0.5 ps-1.5 pe-0.5 text-xs"
                    >
                      <PaperclipIcon aria-hidden className="size-3" />
                      <span className="max-w-48 truncate">{attachment.name}</span>
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        aria-label={gt`Remove ${{ name: attachment.name }}`}
                        onClick={() =>
                          changeDraft({
                            attachments: attachments.filter((a) => a.sha256 !== attachment.sha256),
                          })
                        }
                      >
                        <XIcon />
                      </Button>
                    </span>
                  ))}
                  {uploadingNames.map((name) => (
                    <span
                      key={name}
                      className="inline-flex items-center gap-1 rounded-sm border px-1.5 py-0.5 text-messaging-muted text-xs"
                    >
                      <LoaderIcon aria-hidden className="size-3" />
                      <span className="max-w-48 truncate">{gt`Uploading ${{ name }}…`}</span>
                    </span>
                  ))}
                </div>
              ) : null}
              {botsNotified.length > 0 || groupsNamed.length > 0 ? (
                <p className="flex flex-wrap items-center gap-1 px-3 pt-2 text-messaging-muted text-xs">
                  {botsNotified.length > 0 ? (
                    <BotIcon aria-hidden className="size-3.5" />
                  ) : (
                    <UsersIcon aria-hidden className="size-3.5" />
                  )}
                  {gt`Will notify: ${{
                    bots: [
                      ...botsNotified.map((bot) => `@${bot.displayName}`),
                      ...groupsNamed.map(
                        ({ handle, count }) =>
                          `@${handle} (${count === 1 ? gt`1 person` : gt`${{ count }} people`})`,
                      ),
                    ].join(", "),
                  }}`}
                </p>
              ) : null}
              {command?.args && commandQuery === null ? (
                <p id={`${listId}-usage`} className="px-3 pt-2 text-messaging-muted text-xs">
                  <span className="font-medium text-foreground">
                    /{command.name} {m(command.args)}
                  </span>{" "}
                  {m(command.help)}
                </p>
              ) : null}
              <textarea
                rows={1}
                data-messaging-composer=""
                ref={textarea}
                aria-label={label}
                placeholder={placeholder}
                className="field-sizing-content max-h-64 min-h-11 w-full resize-none bg-transparent px-3 pt-2.5 pb-1 text-base text-foreground outline-none wrap-anywhere placeholder:text-messaging-muted sm:text-relay"
                value={draft}
                readOnly={sending}
                autoFocus={autoFocus}
                aria-controls={open ? listId : undefined}
                aria-autocomplete="list"
                aria-describedby={
                  command?.args && commandQuery === null ? `${listId}-usage` : undefined
                }
                aria-activedescendant={open ? `${listId}-${activeIndex}` : undefined}
                onChange={(event) => {
                  const { value } = event.currentTarget;
                  if (value.trim() !== "" && !(commands && value.startsWith("/"))) onTyping?.();
                  changeDraft({ text: event.currentTarget.value });
                  setActive(0);
                  setCaret(event.currentTarget.selectionStart);
                  setDismissedAt(null);
                }}
                onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
                onPaste={(event) => {
                  if (!allowAttachments || event.clipboardData.files.length === 0) return;
                  event.preventDefault();
                  void upload([...event.clipboardData.files]);
                }}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || sending || event.altKey) return;
                  if ((event.metaKey || event.ctrlKey) && !event.shiftKey) {
                    const kind = FORMAT_SHORTCUT_KEYS.get(event.key.toLowerCase());
                    if (!kind) return;
                    event.preventDefault();
                    event.stopPropagation();
                    format(kind);
                    return;
                  }
                  if (open) {
                    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                      event.preventDefault();
                      const step = event.key === "ArrowDown" ? 1 : -1;
                      const next = (activeIndex + step + candidates.length) % candidates.length;
                      setActive(next);
                      event.currentTarget.ownerDocument
                        .getElementById(`${listId}-${next}`)
                        ?.scrollIntoView({ block: "nearest" });
                      return;
                    }
                    if (!event.shiftKey && (event.key === "Enter" || event.key === "Tab")) {
                      event.preventDefault();
                      const choice = candidates[activeIndex]!;
                      if (
                        event.key === "Enter" &&
                        "command" in choice &&
                        choice.command.name === commandQuery &&
                        !choice.command.needsArgs
                      )
                        void send();
                      else pick(choice);
                      return;
                    }
                    if (event.key === "Escape") {
                      event.preventDefault();
                      event.stopPropagation();
                      setDismissedAt(caret);
                      return;
                    }
                  }
                  if (event.key === "Enter" && !event.shiftKey) {
                    event.preventDefault();
                    void send();
                  } else if (event.key === "ArrowUp" && draft === "" && onEditLast) {
                    event.preventDefault();
                    onEditLast();
                  } else if (event.key === "Escape" && onEscape) {
                    event.preventDefault();
                    event.stopPropagation();
                    onEscape();
                  }
                }}
              />
              <div className="flex items-center gap-0.5 px-1.5 pb-1.5">
                {(allowAttachments && groupId !== null) || invite ? (
                  <>
                    <input
                      ref={fileInput}
                      type="file"
                      multiple
                      hidden
                      onChange={(event) => {
                        const files = [...(event.currentTarget.files ?? [])];
                        event.currentTarget.value = "";
                        void upload(files);
                      }}
                    />
                    {invite ? (
                      <Menu>
                        <MenuTrigger
                          render={
                            <Button
                              type="button"
                              size="icon"
                              variant="ghost-muted"
                              aria-label={gt`Add files or a thread from The Hub`}
                            />
                          }
                        >
                          <PlusIcon className={COMPOSER_ICON} />
                        </MenuTrigger>
                        <MenuPopup align="start" side="top">
                          {allowAttachments && groupId !== null ? (
                            <MenuItem
                              disabled={uploading}
                              onClick={() => fileInput.current?.click()}
                            >
                              {gt`Attach files (up to ${{ size: maxUploadMb }} MB each)`}
                            </MenuItem>
                          ) : null}
                          <MenuItem
                            disabled={invite.disabled !== undefined}
                            onClick={invite.onInvite}
                          >
                            <span className="grid">
                              <T>Invite to The Hub thread…</T>
                              {invite.disabled ? (
                                <span className="text-muted-foreground text-xs">
                                  {invite.disabled}
                                </span>
                              ) : null}
                            </span>
                          </MenuItem>
                        </MenuPopup>
                      </Menu>
                    ) : (
                      <ComposerTool
                        label={gt`Attach files (up to ${{ size: maxUploadMb }} MB each)`}
                        render={
                          <Button
                            type="button"
                            size="icon"
                            variant="ghost-muted"
                            aria-label={gt`Attach files (up to ${{ size: maxUploadMb }} MB each)`}
                            disabled={uploading}
                            onClick={() => fileInput.current?.click()}
                          />
                        }
                      >
                        <PlusIcon className={COMPOSER_ICON} />
                      </ComposerTool>
                    )}
                    <ComposerToolDivider />
                  </>
                ) : null}
                <ComposerTool
                  label={formatting ? gt`Hide formatting` : gt`Show formatting`}
                  render={
                    <Toggle
                      size="default"
                      aria-label={gt`Formatting`}
                      pressed={formatting}
                      onPressedChange={setFormatting}
                      onMouseDown={keepComposerFocus}
                    />
                  }
                >
                  <CaseSensitiveIcon className="size-5 text-messaging-muted opacity-100 in-data-pressed:text-foreground [button:hover>&]:text-foreground" />
                </ComposerTool>
                <ComposerToolDivider />
                <TeamRelayComposerEmoji onPick={(emoji) => insert(emoji)} returnFocus={textarea} />
                {allowMentions ? (
                  <ComposerTool
                    label={gt`Mention someone`}
                    render={
                      <Button
                        type="button"
                        size="icon"
                        variant="ghost-muted"
                        aria-label={gt`Mention someone`}
                        onMouseDown={keepComposerFocus}
                        onClick={() => {
                          const at = textarea.current?.selectionStart ?? draft.length;
                          insert(at === 0 || /\s/.test(draft[at - 1]!) ? "@" : " @");
                        }}
                      />
                    }
                  >
                    <AtSignIcon className={COMPOSER_ICON} />
                  </ComposerTool>
                ) : null}
                <div className="ms-auto flex min-w-0 items-center gap-1 ps-2">
                  {extra ? (
                    <>
                      <div className="flex min-w-0 items-center pe-1">{extra}</div>
                      <ComposerToolDivider />
                    </>
                  ) : null}
                  <TeamRelaySendButton label={submitLabel} ready={canSend} />
                  {actions.scheduled && groupId && draftKey?.startsWith("g:") && canSchedule ? (
                    <PingSchedule disabled={!canSend} choose={(at) => void schedule(at)} />
                  ) : null}
                </div>
              </div>
              {resolveConflict ? (
                <div className="flex flex-wrap items-center gap-1 px-3 pb-2 text-xs">
                  <span>{gt`This copy is saved only on this device.`}</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => resolveConflict(true)}
                  >{gt`Replace synced draft`}</Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => resolveConflict(false)}
                  >{gt`Discard local copy`}</Button>
                </div>
              ) : null}
              {failure ? (
                <p className="px-3 pb-2 text-destructive text-xs" role="alert">
                  {failure}
                </p>
              ) : null}
            </div>
          </div>
        </form>
        <AlertDialog
          open={botsToAdd.length > 0}
          onOpenChange={(next) => {
            if (!next) setBotsToAdd([]);
          }}
        >
          <AlertDialogPopup>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {gt`Add ${{ bots: botsToAdd.map((bot) => bot.displayName).join(", ") }} to ${{ channel: channelName }}?`}
              </AlertDialogTitle>
              <AlertDialogDescription>
                <T>
                  A bot has to be in the channel to answer. Everyone in the channel will see its
                  replies, and it can read the channel's history. Your message stays here if you
                  cancel.
                </T>
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogClose render={<Button variant="outline" />}>
                <T>Cancel</T>
              </AlertDialogClose>
              <Button onClick={() => void addBotsAndSend()}>
                <T>Add and send</T>
              </Button>
            </AlertDialogFooter>
          </AlertDialogPopup>
        </AlertDialog>
      </ComposerSurface.Host>
    </ComposerSurface.Shell>
  );
  if (!renderFooter) return composer;
  return (
    <div className="grid gap-1.5">
      {composer}
      <div className="flex min-w-0 items-center px-1 text-messaging-muted text-sm">
        {renderFooter(current.alsoToChannel ?? false, (alsoToChannel) =>
          changeDraft({ alsoToChannel }),
        )}
      </div>
    </div>
  );
}
