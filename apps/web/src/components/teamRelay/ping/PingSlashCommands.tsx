import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { reminderTarget, scheduleMessage } from "@t3tools/client-runtime/state/ping-later";
import { githubEmojiMap } from "@t3tools/client-runtime/pull-request-markdown";
import { isPingFeatureOn } from "@t3tools/client-runtime/ping-features";
import {
  parsePingCommand,
  parsePingStatus,
  pingCommandsFor,
  pingLocalReplies,
  pingMe,
  pingPeopleNamed,
  pingShrug,
  withLocalReply,
  type PingCommand,
  type PingCommandId,
  type PingLocalReply,
} from "@t3tools/client-runtime/state/ping-commands";
import { parsePingReminder, parsePingTime } from "@t3tools/client-runtime/state/ping-command-times";
import type { PingDraft } from "@t3tools/client-runtime/state/ping-sidebar";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { teamRelayFailure } from "@t3tools/client-runtime/state/team-relay";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PingStateUpdate } from "@t3tools/contracts/pingState";
import {
  teamRelayConversationKey,
  type TeamRelayChatAction,
  type TeamRelayChatChannel,
  type TeamRelayChatOverview,
  type TeamRelayConversation,
} from "@t3tools/contracts/teamRelayChat";
import { TEAM_RELAY_STATUS_TEXT_MAX } from "@t3tools/contracts/teamRelayPeople";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { useContext, useState } from "react";

import { randomUUID } from "~/lib/utils";
import { useServerConfigs } from "~/state/entities";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { useAtomCommand } from "~/state/use-atom-command";
import { TeamRelayChannelInfoDialog } from "../TeamRelayChannelDialogs";
import type { PingCommandOutcome, TeamRelayComposerCommands } from "../TeamRelayComposer";
import { openMessagingDialog } from "../messagingDialog";
import { channelPeople } from "../teamRelayChat.logic";
import { usePingCards } from "../usePingSidebar";
import { PingEphemeral, pingLocalReplyElementId } from "./PingEphemeral";
import { canHuddleIn, huddleCall, joinHuddleIn } from "./pingHuddleClient";
import { pingViewsOn } from "./pingViews";

interface CommandInput {
  readonly args: string;
  readonly picked: PingDraft["picked"];
  /** The commands offered here, for `/help`. */
  readonly commands: ReadonlyArray<PingCommand>;
  readonly reply: (text: string, extra?: Partial<PingLocalReply>) => void;
  /** Answers why it didn't happen, and keeps the draft to fix. */
  readonly refuse: (text: string) => PingCommandOutcome;
}
type Handler = (input: CommandInput) => PingCommandOutcome | Promise<PingCommandOutcome>;

const DONE: PingCommandOutcome = { _tag: "done" };

/** "3:00 PM" today, with the day otherwise. */
const timeLabel = (at: number) => {
  const date = new Date(at);
  return date.toDateString() === new Date().toDateString()
    ? date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : date.toLocaleString([], {
        weekday: "short",
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      });
};

/**
 * Runs Ping's slash commands for one conversation. The commands themselves are the table in
 * client-runtime; a command without a handler here isn't offered.
 */
export function usePingSlashCommands({
  environmentId,
  overview,
  channel,
  isOrgAdmin,
  onOverviewChanged,
  onLeft,
  onShowPreviews,
  onSummarize,
}: {
  readonly environmentId: EnvironmentId;
  readonly overview: TeamRelayChatOverview;
  readonly channel: TeamRelayChatChannel | undefined;
  readonly isOrgAdmin: boolean;
  readonly onOverviewChanged: () => void;
  readonly onLeft: () => void;
  readonly onShowPreviews: (show: boolean) => void;
  /** Opens a summary of the conversation; undefined where summaries are off. */
  readonly onSummarize: (() => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const navigate = useNavigate();
  const config = useServerConfigs().get(environmentId);
  const trusphere = usePingCards(environmentId, overview).data?.source === "trusphere";
  const chatAction = useAtomCommand(teamRelayEnvironment.chatAction, {
    label: "Ping command",
    reportFailure: false,
  });
  const updateProfile = useAtomCommand(teamRelayEnvironment.updateMyProfile, {
    label: "Ping status",
    reportFailure: false,
  });
  const updatePingState = useAtomCommand(teamRelayEnvironment.updatePingState, {
    label: "Ping reminder",
    reportFailure: false,
  });
  const mayHuddle = useAtomValue(teamRelayEnvironment.huddleAction.permissionAtom(environmentId));
  const [confirming, setConfirming] = useState<"leave" | "archive" | null>(null);

  const failed = (result: Parameters<typeof squashAtomCommandFailure>[0]) =>
    teamRelayFailure(squashAtomCommandFailure(result)) ?? gt`The request failed.`;
  const act = async (input: TeamRelayChatAction, { refuse }: CommandInput) => {
    const result = await chatAction({ environmentId, input });
    return result._tag === "Success"
      ? { value: result.value, refused: null }
      : { value: null, refused: refuse(failed(result)) };
  };
  const open = (next: TeamRelayConversation) =>
    void navigate({ to: "/ping/chat", search: { c: teamRelayConversationKey(next) } });

  /** Opens a direct message with the people named, or answers with `missing`. */
  const startDm = async (input: CommandInput, missing: (name: string) => string) => {
    const { args, picked, refuse } = input;
    const { people, rest } = pingPeopleNamed(
      args.startsWith("@") ? args : `@${args}`,
      overview,
      picked,
    );
    if (people.length === 0 || rest !== "") return refuse(missing(rest.replace(/^@/, "") || args));
    const { value, refused } = await act(
      { _tag: "startDm", people: people.map((person) => person.pubkey) },
      input,
    );
    if (refused) return refused;
    onOverviewChanged();
    if (value?.groupId) open({ _tag: "group", groupId: value.groupId });
    return DONE;
  };

  const openConversation: Handler = (input) => {
    const { args } = input;
    const named = args.replace(/^#/, "").trim().toLowerCase();
    const target = args.startsWith("@")
      ? undefined
      : overview.channels.find(
          (candidate) =>
            (candidate.kind === "public" || candidate.kind === "private") &&
            candidate.name.toLowerCase() === named,
        );
    if (!target)
      return startDm(input, (name) => gt`Nobody and no channel here is called “${{ name }}”.`);
    open({ _tag: "group", groupId: target.groupId });
    return DONE;
  };

  const setPresence =
    (away: boolean): Handler =>
    async (input) => {
      const { refused } = await act({ _tag: "setPresence", away }, input);
      if (refused) return refused;
      input.reply(
        away
          ? gt`You show as away on this computer until you use /active.`
          : gt`You no longer show as away on this computer.`,
      );
      return DONE;
    };

  const editChannel =
    (change: (args: string) => { readonly name?: string; readonly about?: string }): Handler =>
    async (input) => {
      if (!channel) return DONE;
      const { refused } = await act(
        { _tag: "editMetadata", groupId: channel.groupId, ...change(input.args) },
        input,
      );
      if (refused) return refused;
      onOverviewChanged();
      input.reply(gt`Channel updated.`);
      return DONE;
    };

  const handlers: Partial<Record<PingCommandId, Handler>> = {
    remind: async (command) => {
      const { args, reply, refuse, picked } = command;
      if (/^[@#]/.test(args)) {
        if (!channel || !isPingFeatureOn(config, "scheduledSend"))
          return refuse(
            gt`Turn on Scheduled messages in Labs and use a standard conversation to remind others.`,
          );
        const target = reminderTarget(args, overview, picked);
        if (!target) return refuse(gt`Choose one person or a channel you’ve joined.`);
        const parsed = parsePingReminder(target.rest, new Date());
        if (!parsed)
          return refuse(
            gt`Say what and when, such as “/remind #design post notes tomorrow at 9am”.`,
          );
        let groupId = target.groupId;
        if (target.pubkey) {
          const { value, refused } = await act(
            { _tag: "startDm", people: [target.pubkey] },
            command,
          );
          if (refused) return refused;
          groupId = value?.groupId;
          onOverviewChanged();
        }
        if (!groupId) return refuse(gt`Could not open this conversation.`);
        const result = await updatePingState({
          environmentId,
          input: scheduleMessage(randomUUID(), {
            groupId,
            content: gt`Reminder: ${{ what: parsed.what }}`,
            attachments: [],
            sendAt: parsed.at,
            hostKey: overview.me,
          }),
        });
        if (result._tag !== "Success") return refuse(failed(result));
        reply(
          gt`Reminder scheduled for ${{ time: timeLabel(parsed.at) }}. This computer sends it when it’s on.`,
        );
        return DONE;
      }
      const reminder = parsePingReminder(args.replace(/^me(?:\s+|$)/i, ""), new Date());
      if (!reminder)
        return refuse(gt`Say what and when, such as “/remind me send the notes tomorrow at 9am”.`);
      const input: PingStateUpdate = {
        doc: "later",
        changes: [
          {
            id: randomUUID(),
            value: {
              text: reminder.what,
              state: "in_progress",
              remindAt: reminder.at,
              createdAt: Date.now(),
            },
          },
        ],
      };
      const result = await updatePingState({ environmentId, input });
      if (result._tag !== "Success") return refuse(failed(result));
      reply(gt`Saved to Later for ${{ time: timeLabel(reminder.at) }}: ${{ what: reminder.what }}`);
      return DONE;
    },
    ...(trusphere
      ? {
          status: async ({ args, reply, refuse }) => {
            const status = parsePingStatus(args, (code) => githubEmojiMap().get(code));
            if (status === "too-long")
              return refuse(
                gt`A status can be up to ${{ max: TEAM_RELAY_STATUS_TEXT_MAX }} characters.`,
              );
            const result = await updateProfile({ environmentId, input: { status } });
            if (result._tag !== "Success") return refuse(failed(result));
            reply(
              status === null
                ? gt`Your status is cleared.`
                : gt`Your status is ${{ status: [status.emoji, status.text].filter(Boolean).join(" ") }}`,
            );
            return DONE;
          },
        }
      : {}),
    away: setPresence(true),
    active: setPresence(false),
    dnd: async (input) => {
      const phrase = input.args.replace(/^(?:for|until)\s+/i, "");
      const until = /^(?:off|end|stop)$/i.test(phrase) ? null : parsePingTime(phrase, new Date());
      if (until === null && !/^(?:off|end|stop)$/i.test(phrase))
        return input.refuse(gt`Say for how long, such as “/dnd 1 hour” or “/dnd until 3pm”.`);
      const { refused } = await act({ _tag: "setPresence", doNotDisturbUntil: until }, input);
      if (refused) return refused;
      input.reply(
        until === null
          ? gt`Do Not Disturb is off on this computer.`
          : gt`Do Not Disturb is on for this computer until ${{ time: timeLabel(until) }}.`,
      );
      return DONE;
    },
    topic: editChannel((about) => ({ about })),
    rename: editChannel((name) => ({ name: name.replace(/^#/, "") })),
    invite: async (input) => {
      if (!channel) return DONE;
      const { people, rest } = pingPeopleNamed(input.args, overview, input.picked);
      if (people.length === 0 || rest !== "")
        return input.refuse(gt`Nobody here is called “${{ name: rest || input.args }}”.`);
      const joinable = channelPeople(overview);
      const barred = people.find(
        (person) => !joinable.some((candidate) => candidate.pubkey === person.pubkey),
      );
      if (barred)
        return input.refuse(gt`${{ name: barred.displayName }} can't be added to channels.`);
      const adding = people.filter((person) => !channel.members.includes(person.pubkey));
      if (adding.length === 0) return input.refuse(gt`They're already in this channel.`);
      const { refused } = await act(
        {
          _tag: "putUser",
          groupId: channel.groupId,
          people: adding.map((person) => person.pubkey),
        },
        input,
      );
      if (refused) return refused;
      onOverviewChanged();
      input.reply(gt`Added ${{ names: adding.map((person) => person.displayName).join(", ") }}.`);
      return DONE;
    },
    // As Channel details does: only leaving a private channel asks first.
    leave: async (input) => {
      if (!channel) return DONE;
      if (channel.kind === "private") {
        setConfirming("leave");
        return DONE;
      }
      const { refused } = await act({ _tag: "leave", groupId: channel.groupId }, input);
      if (refused) return refused;
      onOverviewChanged();
      onLeft();
      return DONE;
    },
    archive: () => {
      setConfirming("archive");
      return DONE;
    },
    msg: openConversation,
    dm: (input) => {
      if (input.args !== "")
        return startDm(input, (name) => gt`Nobody here is called “${{ name }}”.`);
      openMessagingDialog("dm");
      return DONE;
    },
    search: ({ args }) => {
      openMessagingDialog("search", { initialQuery: args });
      return DONE;
    },
    ...Object.fromEntries(
      pingViewsOn(config).views.flatMap(({ replaces, to }) =>
        replaces === "saved" || replaces === "drafts" || replaces === "mentions"
          ? [
              [
                replaces,
                () => {
                  void navigate({ to });
                  return DONE;
                },
              ],
            ]
          : [],
      ),
    ),
    ...(mayHuddle && canHuddleIn(config, channel)
      ? {
          huddle: ({ reply }) => {
            const { call } = huddleCall.getState();
            if (call?.groupId === channel.groupId && call.environmentId === environmentId)
              reply(gt`You're already in this huddle.`);
            else void joinHuddleIn(environmentId, channel.groupId);
            return DONE;
          },
        }
      : {}),
    shrug: ({ args }) => ({ _tag: "message", content: pingShrug(args) }),
    me: ({ args }) => ({ _tag: "message", content: pingMe(args) }),
    collapse: ({ reply }) => {
      onShowPreviews(false);
      reply(gt`Image previews are hidden until you use /expand or reopen this conversation.`);
      return DONE;
    },
    expand: ({ reply }) => {
      onShowPreviews(true);
      reply(gt`Image previews are showing.`);
      return DONE;
    },
    ...(onSummarize
      ? {
          summarize: () => {
            onSummarize();
            return DONE;
          },
        }
      : {}),
    shortcuts: () => {
      void navigate({ to: "/settings/keybindings" });
      return DONE;
    },
    help: ({ reply, commands }) => {
      reply(gt`Commands you can use here:`, { commands });
      return DONE;
    },
  };

  const list = isPingFeatureOn(config, "slashCommands")
    ? pingCommandsFor(
        {
          kind: channel?.kind ?? "confidential",
          orgAdmin: isOrgAdmin,
          isOn: (feature) => isPingFeatureOn(config, feature),
        },
        (id) => handlers[id as PingCommandId] !== undefined,
      )
    : [];

  /** The composer's commands, answering in `place`; undefined while the flag is off. */
  const commandsIn = (place: string): TeamRelayComposerCommands | undefined => {
    if (list.length === 0) return undefined;
    const say = (text: string, extra: Partial<PingLocalReply> = {}) => {
      const reply = { id: randomUUID(), tone: "info" as const, text, ...extra };
      registry.update(pingLocalReplies(place), (all) => withLocalReply(all, reply));
      requestAnimationFrame(() =>
        document
          .getElementById(pingLocalReplyElementId(reply.id))
          ?.scrollIntoView({ block: "nearest" }),
      );
    };
    const refuse = (text: string): PingCommandOutcome => {
      say(text, { tone: "error" });
      return { _tag: "keep" };
    };
    return {
      list,
      run: async (text, picked) => {
        const parsed = parsePingCommand(text, list);
        if (parsed === null) return null;
        if (parsed.command === null)
          return refuse(
            gt`There's no /${{ name: parsed.name }} command here. Type /help for the list, or put a space first to send it as a message.`,
          );
        const { command, args } = parsed;
        if (command.needsArgs && args === "")
          return refuse(
            gt`Add more after it: /${{ name: command.name }} ${{ args: m(command.args) ?? "" }}`,
          );
        const handler = handlers[command.id as PingCommandId];
        return handler ? await handler({ args, picked, commands: list, reply: say, refuse }) : null;
      },
    };
  };

  const dialog =
    confirming && channel ? (
      <TeamRelayChannelInfoDialog
        environmentId={environmentId}
        overview={overview}
        channel={channel}
        isOrgAdmin={isOrgAdmin}
        confirmLeave={confirming === "leave"}
        confirmArchive={confirming === "archive"}
        onClose={() => setConfirming(null)}
        onChanged={onOverviewChanged}
        onLeft={onLeft}
      />
    ) : null;

  /** Where this conversation or thread shows its answers. */
  const repliesIn = (place: string) => (list.length === 0 ? null : <PingEphemeral place={place} />);

  return { commandsIn, repliesIn, dialog };
}
