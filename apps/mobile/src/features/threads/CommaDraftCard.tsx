// fork: comma-drafts. A draft the agent placed in Comma, edited and sent from the thread.
import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  ForkCommaDraftAction,
  ForkCommaDraftPlatform,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { T, msg, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Atom } from "effect/reactivity";
import { AuthOrchestrationOperateScope, type ThreadId } from "@t3tools/contracts";
import { forkBotDraftClarificationMessage } from "@t3tools/client-runtime/state/fork-bots";
import * as Dialog from "../../components/ui/Dialog";
import { refreshForkWaiting, useForkReply } from "../../state/fork-inbox";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironmentScope } from "../../state/session";
import { Linking, Pressable, View } from "react-native";
import Svg, { Path } from "react-native-svg";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

type CommaDraftItem = Extract<OrchestrationV2TurnItem, { readonly type: "comma_draft" }>;

export function CommaServiceIcon(props: {
  readonly platform: ForkCommaDraftPlatform;
  readonly size: number;
}) {
  switch (props.platform) {
    case "imessage":
      return (
        <Svg width={props.size} height={props.size} viewBox="0 0 24 24">
          <Path
            fill="#34C759"
            d="M5.285 0A5.273 5.273 0 0 0 0 5.285v13.43A5.273 5.273 0 0 0 5.285 24h13.43A5.273 5.273 0 0 0 24 18.715V5.285A5.273 5.273 0 0 0 18.715 0ZM12 4.154a8.809 7.337 0 0 1 8.809 7.338A8.809 7.337 0 0 1 12 18.828a8.809 7.337 0 0 1-2.492-.303A8.656 7.337 0 0 1 5.93 19.93a9.929 7.337 0 0 0 1.54-2.155 8.809 7.337 0 0 1-4.279-6.283A8.809 7.337 0 0 1 12 4.154"
          />
        </Svg>
      );
    case "gmail":
      return (
        <Svg width={props.size} height={props.size} viewBox="52 42 88 66">
          <Path fill="#4285F4" d="M58 108h14V74L52 59v43c0 3.32 2.69 6 6 6" />
          <Path fill="#34A853" d="M120 108h14c3.32 0 6-2.69 6-6V59l-20 15" />
          <Path fill="#FBBC04" d="M120 48v26l20-15v-8c0-7.42-8.47-11.65-14.4-7.2" />
          <Path fill="#EA4335" d="M72 74V48l24 18 24-18v26L96 92" />
          <Path fill="#C5221F" d="M52 51v8l20 15V48l-5.6-4.2c-5.94-4.45-14.4-.22-14.4 7.2" />
        </Svg>
      );
    case "slack":
      return (
        <Svg width={props.size} height={props.size} viewBox="0 0 122.8 122.8">
          <Path
            fill="#E01E5A"
            d="M25.8 77.6c0 7.1-5.8 12.9-12.9 12.9S0 84.7 0 77.6s5.8-12.9 12.9-12.9h12.9v12.9zm6.5 0c0-7.1 5.8-12.9 12.9-12.9s12.9 5.8 12.9 12.9v32.3c0 7.1-5.8 12.9-12.9 12.9s-12.9-5.8-12.9-12.9V77.6z"
          />
          <Path
            fill="#36C5F0"
            d="M45.2 25.8c-7.1 0-12.9-5.8-12.9-12.9S38.1 0 45.2 0s12.9 5.8 12.9 12.9v12.9H45.2zm0 6.5c7.1 0 12.9 5.8 12.9 12.9s-5.8 12.9-12.9 12.9H12.9C5.8 58.1 0 52.3 0 45.2s5.8-12.9 12.9-12.9h32.3z"
          />
          <Path
            fill="#2EB67D"
            d="M97 45.2c0-7.1 5.8-12.9 12.9-12.9s12.9 5.8 12.9 12.9-5.8 12.9-12.9 12.9H97V45.2zm-6.5 0c0 7.1-5.8 12.9-12.9 12.9s-12.9-5.8-12.9-12.9V12.9C64.7 5.8 70.5 0 77.6 0s12.9 5.8 12.9 12.9v32.3z"
          />
          <Path
            fill="#ECB22E"
            d="M77.6 97c7.1 0 12.9 5.8 12.9 12.9s-5.8 12.9-12.9 12.9-12.9-5.8-12.9-12.9V97h12.9zm0-6.5c-7.1 0-12.9-5.8-12.9-12.9s5.8-12.9 12.9-12.9h32.3c7.1 0 12.9 5.8 12.9 12.9s-5.8 12.9-12.9 12.9H77.6z"
          />
        </Svg>
      );
  }
}

function failureMessage(failure: unknown): string | null {
  return typeof failure === "object" &&
    failure !== null &&
    "_tag" in failure &&
    failure._tag === "ForkCommaDraftError" &&
    "message" in failure &&
    typeof failure.message === "string"
    ? failure.message
    : null;
}

const draftBusy = Atom.family((_key: string) => Atom.make(false));

export function CommaDraftCard(props: {
  readonly threadId: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
}) {
  const { item } = props.projectedItem;
  if (item.type !== "comma_draft") return null;
  const local =
    props.projectedItem.visibility === "local" &&
    props.projectedItem.sourceThreadId === props.threadId &&
    item.threadId === props.threadId;
  return <CommaDraft environmentId={props.environmentId} item={item} local={local} />;
}

function CommaDraft(props: {
  readonly local: boolean;
  readonly environmentId: EnvironmentId;
  readonly item: CommaDraftItem;
}) {
  const { item } = props;
  const m = useMessages();
  const act = useAtomCommand(serverEnvironment.actOnCommaDraft, {
    label: "act on comma draft",
    reportFailure: false,
  });
  const permitted = useAtomValue(
    serverEnvironment.actOnCommaDraft.permissionAtom(props.environmentId),
  );
  const canAct = permitted && props.local;
  const canReply = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const reply = useForkReply(props.environmentId, item.threadId);
  const busyAtom = draftBusy(JSON.stringify([props.environmentId, item.threadId, item.id]));
  const busy = useAtomValue(busyAtom);
  const [error, setError] = useState<string | null>(null);
  const [editedInComma, setEditedInComma] = useState(false);
  const [viewing, setViewing] = useState(false);
  // Both surfaces can be mounted at once, so share the guard before dispatch.
  const run = async (action: ForkCommaDraftAction, clarification?: string) => {
    if (!canAct || appAtomRegistry.get(busyAtom)) return;
    appAtomRegistry.set(busyAtom, true);
    setError(null);
    if (clarification !== undefined) {
      const sent =
        canReply &&
        clarification.trim().length > 0 &&
        (await reply(forkBotDraftClarificationMessage(item, clarification)));
      if (!sent) {
        appAtomRegistry.set(busyAtom, false);
        return;
      }
    }
    const result = await act({
      environmentId: props.environmentId,
      input: { threadId: item.threadId, turnItemId: item.id, action },
    }).finally(() => {
      appAtomRegistry.set(busyAtom, false);
    });
    if (result._tag === "Success") {
      refreshForkWaiting(props.environmentId);
      setEditedInComma(result.value.outcome === "changed");
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    setError(
      failureMessage(squashAtomCommandFailure(result)) ??
        m(msg("Could not reach Comma. Try again.")),
    );
  };

  if (item.draftStatus !== "open") {
    const sent = item.draftStatus === "sent";
    const label = sent
      ? m(msg`Sent to ${{ name: item.recipientName }}`)
      : item.draftStatus === "superseded"
        ? m(msg`Replaced draft to ${{ name: item.recipientName }}`)
        : m(msg`Discarded draft to ${{ name: item.recipientName }}`);
    return (
      <View className="mb-3 gap-2 px-1">
        <View className="min-h-9 flex-row items-center gap-2">
          <CommaServiceIcon platform={item.platform} size={14} />
          <Text className="flex-1 font-sans text-sm text-foreground-muted" numberOfLines={1}>
            {label}
          </Text>
          {sent ? (
            <Pressable accessibilityRole="button" onPress={() => setViewing((open) => !open)}>
              <Text className="font-sans text-sm text-primary-text">
                {viewing ? <T>Hide</T> : <T>View</T>}
              </Text>
            </Pressable>
          ) : (
            <Pressable
              accessibilityRole="button"
              disabled={busy || !canAct}
              onPress={() => void run({ type: "restore" })}
            >
              <Text className="font-sans text-sm text-primary-text">
                <T>Restore</T>
              </Text>
            </Pressable>
          )}
        </View>
        {sent && viewing ? (
          <Text selectable className="pl-6 font-sans text-sm text-foreground-muted">
            {item.text}
          </Text>
        ) : null}
        {error !== null ? (
          <Text accessibilityRole="alert" className="font-sans text-sm text-danger-foreground">
            {error}
          </Text>
        ) : null}
      </View>
    );
  }

  return (
    <OpenDraft
      // A new draft text from Comma or another device starts the editor over from it.
      key={`${item.draftId}:${item.draftUpdatedAt}`}
      item={item}
      busy={busy}
      canAct={canAct}
      error={error}
      editedInComma={editedInComma}
      onAction={run}
      onClarify={canReply && canAct ? (value) => void run({ type: "discard" }, value) : undefined}
    />
  );
}

function OpenDraft(props: {
  readonly item: CommaDraftItem;
  readonly busy: boolean;
  readonly canAct: boolean;
  readonly error: string | null;
  readonly editedInComma: boolean;
  readonly onAction: (action: ForkCommaDraftAction) => Promise<void>;
  readonly onClarify: ((value: string) => void) | undefined;
}) {
  const { item } = props;
  const m = useMessages();
  const gt = useGT();
  const [text, setText] = useState(item.text);
  const [subject, setSubject] = useState(item.subject ?? "");
  const disabled = props.busy || !props.canAct;

  return (
    <View className="mb-3 gap-3 rounded-[20px] border border-border bg-card-alt p-4">
      <View className="flex-row items-center gap-3">
        <CommaServiceIcon platform={item.platform} size={28} />
        <View className="flex-1">
          <Text className="font-t3-bold text-base text-foreground" numberOfLines={1}>
            {item.recipientName}
          </Text>
          {item.recipientAddress !== "" && item.recipientAddress !== item.recipientName ? (
            <Text className="font-sans text-xs text-foreground-muted" numberOfLines={1}>
              {item.recipientAddress}
            </Text>
          ) : null}
        </View>
        <Pressable accessibilityRole="link" onPress={() => void Linking.openURL(item.url)}>
          <Text className="font-sans text-sm text-primary-text">
            <T>Open in Comma</T>
          </Text>
        </Pressable>
      </View>
      {item.subject !== undefined ? (
        <TextInput
          accessibilityLabel={gt`Subject`}
          value={subject}
          onChangeText={setSubject}
          editable={!disabled}
        />
      ) : null}
      <TextInput
        accessibilityLabel={m(msg`Message to ${{ name: item.recipientName }}`)}
        value={text}
        onChangeText={setText}
        editable={!disabled}
        multiline
        className="min-h-24"
        onBlur={() => {
          if (text !== item.text && text.trim().length > 0) {
            void props.onAction({ type: "save", text });
          }
        }}
      />
      {item.attachments.length > 0 ? (
        <Text className="font-sans text-xs text-foreground-muted">
          {item.attachments.join(", ")}
        </Text>
      ) : null}
      {props.error !== null ? (
        <Text accessibilityRole="alert" className="font-sans text-sm text-danger-foreground">
          {props.error}
        </Text>
      ) : props.editedInComma ? (
        <Text className="font-sans text-xs text-foreground-muted">
          <T>Edited in Comma</T>
        </Text>
      ) : null}
      <Button
        label={gt`Send`}
        tone="primary"
        fullWidth
        disabled={disabled || text.trim().length === 0}
        onPress={() =>
          void props.onAction({
            type: "send",
            text,
            ...(item.subject !== undefined && subject !== item.subject ? { subject } : {}),
          })
        }
      />
      {props.onClarify && (
        <Button
          label={gt`Reply to agent`}
          disabled={disabled}
          fullWidth
          onPress={() =>
            Dialog.prompt({
              title: gt`Reply to agent`,
              message: item.recipientName || item.recipientAddress,
              initialValue: "",
              confirmText: gt`Reply and discard draft`,
              onConfirm: (value) => props.onClarify?.(value),
            })
          }
        />
      )}
      <Button
        label={gt`Discard`}
        tone="text"
        disabled={disabled}
        onPress={() => void props.onAction({ type: "discard" })}
      />
    </View>
  );
}
