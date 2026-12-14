// fork: comma-drafts. apps/mobile's CommaDraftCard: a draft the agent placed in Comma.
import { forkBotDraftClarificationMessage } from "@t3tools/client-runtime/state/fork-bots";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { refreshInbox, sendInboxMessage } from "../../state/forkInbox.ts";
import { environmentThreadDetails } from "../../state/threads.ts";
import { prompt } from "../../ui/uikit.ts";
import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  ForkCommaDraftAction,
  ForkCommaDraftPlatform,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useRef, useState } from "react";
import { Image, Text, TextInput, View } from "nitro-ui-renderer";
import type { ImageLoader } from "nitro-ui-renderer/hybrids";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import gmail from "./commaIcons/gmail.svg";
import imessage from "./commaIcons/imessage.svg";
import slack from "./commaIcons/slack.svg";
import { Card, RequestError, RequestNote } from "./RequestCards.tsx";

type CommaDraftItem = Extract<OrchestrationV2TurnItem, { readonly type: "comma_draft" }>;

const SERVICE_ICON: Record<ForkCommaDraftPlatform, ImageLoader> = { imessage, gmail, slack };
const SAVE_AFTER_TYPING_MS = 1500;

function ServiceIcon(props: { readonly platform: ForkCommaDraftPlatform; readonly size: number }) {
  return (
    <Image
      image={SERVICE_ICON[props.platform]}
      resizeMode="contain"
      layout={{ width: props.size, height: props.size }}
    />
  );
}

function failureMessage(failure: unknown): string {
  return typeof failure === "object" &&
    failure !== null &&
    "_tag" in failure &&
    failure._tag === "ForkCommaDraftError" &&
    "message" in failure &&
    typeof failure.message === "string"
    ? failure.message
    : mNow(msg("Could not reach Comma. Try again."));
}

export function CommaDraftCard(props: {
  readonly environmentId: EnvironmentId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
}) {
  const { item } = props.projectedItem;
  if (item.type !== "comma_draft") return null;
  if (
    props.projectedItem.visibility !== "local" ||
    props.projectedItem.sourceThreadId !== item.threadId
  )
    return <RequestNote>{item.recipientName + " · " + item.text}</RequestNote>;
  return <CommaDraft environmentId={props.environmentId} item={item} />;
}

function CommaDraft(props: {
  readonly environmentId: EnvironmentId;
  readonly item: CommaDraftItem;
}) {
  const { item } = props;
  const theme = useTheme();
  const m = useMessages();
  const canAct = useAtomValue(
    serverEnvironment.actOnCommaDraft.permissionAtom(props.environmentId),
  );
  const canReply = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editedInComma, setEditedInComma] = useState(false);
  const [viewing, setViewing] = useState(false);
  // Two taps can land before a re-render; this guard is synchronous.
  const inFlight = useRef(false);

  const run = async (action: ForkCommaDraftAction, clarification?: string) => {
    if (inFlight.current || !canAct) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      if (clarification) {
        const ref = { environmentId: props.environmentId, threadId: item.threadId };
        const isCurrent = () =>
          appAtomRegistry
            .get(environmentThreadDetails.timelineVisibleTurnItemsAtom(ref))
            .some(
              (row) =>
                row.visibility === "local" &&
                row.sourceThreadId === item.threadId &&
                row.item.id === item.id &&
                row.item.type === "comma_draft" &&
                row.item.draftStatus === "open" &&
                row.item.draftId === item.draftId &&
                row.item.draftUpdatedAt === item.draftUpdatedAt,
            );
        if (
          !isCurrent() ||
          !(await sendInboxMessage(ref, forkBotDraftClarificationMessage(item, clarification)))
        ) {
          setError(m(msg("Could not send the answer")));
          return;
        }
        if (!isCurrent()) return;
      }
      const result = await runAtomCommand(
        appAtomRegistry,
        serverEnvironment.actOnCommaDraft,
        {
          environmentId: props.environmentId,
          input: { threadId: item.threadId, turnItemId: item.id, action },
        },
        { reportFailure: false },
      );
      if (result._tag === "Success") {
        refreshInbox(props.environmentId);
        setEditedInComma(result.value.outcome === "changed");
        return;
      }
      if (isAtomCommandInterrupted(result)) return;
      setError(failureMessage(squashAtomCommandFailure(result)));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  if (item.draftStatus !== "open") {
    const sent = item.draftStatus === "sent";
    const label = sent
      ? m(msg`Sent to ${{ name: item.recipientName }}`)
      : item.draftStatus === "superseded"
        ? m(msg`Replaced draft to ${{ name: item.recipientName }}`)
        : m(msg`Discarded draft to ${{ name: item.recipientName }}`);
    return (
      <View layout={{ gap: 8 }}>
        <View
          layout={{
            minHeight: 36,
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingLeft: 4,
            paddingRight: 4,
          }}
        >
          <ServiceIcon platform={item.platform} size={14} />
          <Text fontSize={14} color={theme.muted} numberOfLines={1} layout={{ flex: 1 }}>
            {label}
          </Text>
          <Pressable
            onPress={() => {
              if (sent) setViewing((open) => !open);
              else if (!busy && canAct) void run({ type: "restore" });
            }}
          >
            <Text fontSize={14} color={theme.primary}>
              {sent ? (viewing ? m(msg("Hide")) : m(msg("View"))) : m(msg("Restore"))}
            </Text>
          </Pressable>
        </View>
        {sent && viewing ? (
          <Text fontSize={14} lineHeight={20} color={theme.muted} layout={{ paddingLeft: 26 }}>
            {item.text}
          </Text>
        ) : null}
        <RequestError message={error} />
      </View>
    );
  }

  return (
    <OpenDraft
      // A new draft text from Comma or another device starts the editor over from it.
      key={`${item.draftId}:${item.draftUpdatedAt}`}
      item={item}
      disabled={busy || !canAct}
      error={error}
      editedInComma={editedInComma}
      canReply={canReply}
      onAction={run}
    />
  );
}

function OpenDraft(props: {
  readonly item: CommaDraftItem;
  readonly disabled: boolean;
  readonly error: string | null;
  readonly editedInComma: boolean;
  readonly canReply: boolean;
  readonly onAction: (action: ForkCommaDraftAction, clarification?: string) => Promise<void>;
}) {
  const { item } = props;
  const theme = useTheme();
  const m = useMessages();
  const [text, setText] = useState(item.text);
  const [subject, setSubject] = useState(item.subject ?? "");
  // This renderer has no blur event, so an edit saves to Comma once typing pauses.
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const editable = (edit: { proposedText: string; text: string }) =>
    props.disabled ? edit.text : edit.proposedText;

  const onTextChanged = (next: string) => {
    setText(next);
    if (saveTimer.current !== null) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      saveTimer.current = null;
      if (next !== item.text && next.trim().length > 0) {
        void props.onAction({ type: "save", text: next });
      }
    }, SAVE_AFTER_TYPING_MS);
  };
  const send = () => {
    if (saveTimer.current !== null) clearTimeout(saveTimer.current);
    void props.onAction({
      type: "send",
      text,
      ...(item.subject !== undefined && subject !== item.subject ? { subject } : {}),
    });
  };
  const clarify = async () => {
    if (saveTimer.current !== null) clearTimeout(saveTimer.current);
    const reply = await prompt({
      title: m(msg("Reply to agent")),
      initialValue: "",
      confirmText: m(msg("Reply and discard draft")),
    });
    if (!reply?.trim()) {
      if (text !== item.text) onTextChanged(text);
      return;
    }
    await props.onAction({ type: "discard" }, reply);
  };
  const fieldStyle = {
    background: theme.inputBackground,
    cornerRadius: 16,
    borderColor: theme.inputBorder,
  };

  return (
    <Card>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        <ServiceIcon platform={item.platform} size={28} />
        <View layout={{ flex: 1, gap: 2 }}>
          <Text fontSize={16} fontWeight="bold" color={theme.foreground} numberOfLines={1}>
            {item.recipientName}
          </Text>
          {item.recipientAddress !== "" && item.recipientAddress !== item.recipientName ? (
            <Text fontSize={12} color={theme.muted} numberOfLines={1}>
              {item.recipientAddress}
            </Text>
          ) : null}
        </View>
        <Pressable onPress={() => openUrl(item.url)}>
          <Text fontSize={14} color={theme.primary}>
            {m(msg("Open in Comma"))}
          </Text>
        </Pressable>
      </View>
      {item.subject !== undefined ? (
        <TextInput
          placeholder={m(msg("Subject"))}
          defaultValue={item.subject}
          onTextChanged={(change) => setSubject(change.text)}
          onBeforeTextChange={editable}
          layout={{ height: 48, paddingLeft: 14, paddingRight: 14, borderWidth: 1 }}
          style={fieldStyle}
        />
      ) : null}
      <TextInput
        defaultValue={item.text}
        multiline
        onTextChanged={(change) => onTextChanged(change.text)}
        onBeforeTextChange={editable}
        layout={{ minHeight: 96, padding: 14, borderWidth: 1 }}
        style={fieldStyle}
      />
      {item.attachments.length > 0 ? (
        <RequestNote>{item.attachments.join(", ")}</RequestNote>
      ) : null}
      {props.error !== null ? (
        <RequestError message={props.error} />
      ) : props.editedInComma ? (
        <RequestNote>{m(msg("Edited in Comma"))}</RequestNote>
      ) : null}
      <Button
        label={m(msg("Send"))}
        tone="primary"
        fullWidth
        disabled={props.disabled || text.trim().length === 0}
        onPress={send}
      />
      {props.canReply && (
        <Button
          label={m(msg("Reply to agent"))}
          fullWidth
          disabled={props.disabled}
          onPress={() => void clarify()}
        />
      )}
      <Button
        label={m(msg("Discard"))}
        tone="text"
        disabled={props.disabled}
        onPress={() => {
          if (saveTimer.current !== null) clearTimeout(saveTimer.current);
          void props.onAction({ type: "discard" });
        }}
      />
    </Card>
  );
}
