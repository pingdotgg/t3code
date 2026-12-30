import {
  MESSAGING_ATTACHMENT_MAX_BYTES,
  completeMention,
  displayName,
  draftMentions,
  mentionQuery,
  newClientOperationId,
  otherPeople,
} from "@t3tools/client-runtime/state/team-relay-messaging";
import { quoteExcerpt } from "@t3tools/client-runtime/state/team-relay-messaging-actions";
import {
  applyMessagingFormat,
  insertMentionTrigger,
  type FormattedDraft,
  type MessagingFormatAction,
  type TextSelection,
} from "@t3tools/client-runtime/state/team-relay-messaging-formatting";
import type {
  TeamRelayAttachment,
  TeamRelayChatMessage,
  TeamRelayChatOverview,
} from "@t3tools/contracts/teamRelayChat";
import { useRoute, type RouteProp } from "@react-navigation/native";
import { getDocumentAsync } from "expo-document-picker";
import { File } from "expo-file-system";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { Pressable, TextInput, View, type TextInputInstance } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { MessagingFormatBar } from "./MessagingFormatBar";

export function MessagingComposer(props: {
  readonly overview: TeamRelayChatOverview;
  readonly draft: string;
  readonly onDraft: (text: string) => void;
  readonly confidential: boolean;
  readonly inThread: boolean;
  readonly directMessage: boolean;
  readonly editing: TeamRelayChatMessage | null;
  readonly replyingTo: TeamRelayChatMessage | null;
  readonly busy: boolean;
  readonly onTyping?: (() => void) | undefined;
  readonly onCancelEdit: () => void;
  readonly onCancelReply: () => void;
  readonly onUpload: (file: {
    readonly name: string;
    readonly mime: string;
    readonly dataBase64: string;
  }) => Promise<TeamRelayAttachment | null>;
  readonly onSend: (send: {
    readonly content: string;
    readonly attachments: ReadonlyArray<TeamRelayAttachment>;
    readonly mentions: ReadonlyArray<string>;
    readonly alsoToChannel: boolean;
    readonly clientOperationId: string;
  }) => Promise<boolean>;
}) {
  const gt = useGT();
  const initialDraft = props.editing?.content ?? props.draft;
  const [draft, changeDraft] = useState(initialDraft);
  const setDraft = (text: string) => {
    changeDraft(text);
    if (!props.editing) props.onDraft(text);
  };
  const selection = useRef<TextSelection>({
    start: initialDraft.length,
    end: initialDraft.length,
  });
  // Set only right after the app moves the cursor. Always controlling it makes typing jump.
  const [forcedSelection, setForcedSelection] = useState<TextSelection | undefined>(undefined);
  const [attachments, setAttachments] = useState<ReadonlyArray<TeamRelayAttachment>>([]);
  const [alsoToChannel, setAlsoToChannel] = useState(false);
  // Kept across a failed send so the retry reuses it and can't post twice.
  const [operationId, setOperationId] = useState(newClientOperationId);
  const route =
    useRoute<
      RouteProp<{ MessagingConversation: { focusComposer?: boolean } }, "MessagingConversation">
    >();
  const inputRef = useRef<TextInputInstance>(null);
  const query = mentionQuery(draft);
  const suggestions =
    query === null || props.confidential
      ? []
      : otherPeople(props.overview)
          .filter((person) => person.displayName.toLowerCase().startsWith(query.toLowerCase()))
          .slice(0, 5);
  const canSend = (draft.trim().length > 0 || attachments.length > 0) && !props.busy;

  const handleChangeText = (next: string) => {
    setDraft(next);
    if (next.trim().length > 0) props.onTyping?.();
  };

  const replaceDraft = (next: FormattedDraft) => {
    setDraft(next.text);
    selection.current = next.selection;
    setForcedSelection(next.selection);
  };

  const applyFormat = (action: MessagingFormatAction) => {
    replaceDraft(applyMessagingFormat(draft, selection.current, action));
    inputRef.current?.focus();
    props.onTyping?.();
  };

  const triggerMention = () => {
    replaceDraft(insertMentionTrigger(draft, selection.current));
    inputRef.current?.focus();
  };

  const attach = async () => {
    const result = await getDocumentAsync({ copyToCacheDirectory: true });
    const asset = result.canceled ? undefined : result.assets[0];
    if (asset === undefined) return;
    if ((asset.size ?? 0) > MESSAGING_ATTACHMENT_MAX_BYTES) {
      Dialog.alert(gt`File too large`, gt`Files up to 10 MB can be sent from a phone.`);
      return;
    }
    const dataBase64 = await new File(asset.uri).base64();
    const uploaded = await props.onUpload({
      name: asset.name,
      mime: asset.mimeType ?? "application/octet-stream",
      dataBase64,
    });
    if (uploaded !== null) setAttachments((current) => [...current, uploaded]);
  };

  const send = async () => {
    const sent = await props.onSend({
      content: draft.trim(),
      attachments,
      mentions: draftMentions(draft, props.overview),
      alsoToChannel,
      clientOperationId: operationId,
    });
    if (!sent) return;
    setDraft("");
    selection.current = { start: 0, end: 0 };
    setForcedSelection(undefined);
    setAttachments([]);
    setOperationId(newClientOperationId());
  };

  return (
    <View className="gap-2 px-4 py-2">
      {props.editing === null ? null : (
        <View className="flex-row items-center justify-between">
          <Text className="text-xs text-foreground-muted">
            {gt`Editing. Others see the new text; your organization keeps the original.`}
          </Text>
          <Button label={gt`Cancel`} tone="text" size="compact" onPress={props.onCancelEdit} />
        </View>
      )}
      {props.replyingTo === null || props.editing !== null ? null : (
        <View className="flex-row items-center justify-between gap-2 rounded-xl border-l-2 border-primary bg-subtle px-3 py-1.5">
          <View className="min-w-0 flex-1">
            <Text numberOfLines={1} className="font-t3-semibold text-xs text-foreground">
              {gt`Replying to ${{ name: displayName(props.replyingTo.author, props.overview.people) }}`}
            </Text>
            <Text numberOfLines={1} className="text-xs text-foreground-muted">
              {quoteExcerpt(props.replyingTo.content)}
            </Text>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Cancel reply`}
            hitSlop={8}
            onPress={props.onCancelReply}
            className="min-h-7 min-w-7 items-center justify-center rounded-full active:bg-background"
          >
            <Text className="text-xs text-foreground-muted">✕</Text>
          </Pressable>
        </View>
      )}
      {suggestions.length === 0 ? null : (
        <View className="flex-row flex-wrap gap-1">
          {suggestions.map((person) => (
            <Pressable
              key={person.pubkey}
              accessibilityRole="button"
              onPress={() => {
                const completed = completeMention(draft, person.displayName);
                replaceDraft({
                  text: completed,
                  selection: { start: completed.length, end: completed.length },
                });
              }}
              className="rounded-full bg-subtle px-3 py-1 active:opacity-70"
            >
              <Text className="text-sm text-foreground">@{person.displayName}</Text>
            </Pressable>
          ))}
        </View>
      )}
      {attachments.length === 0 ? null : (
        <View className="flex-row flex-wrap gap-1">
          {attachments.map((attachment) => (
            <Pressable
              key={attachment.sha256}
              accessibilityRole="button"
              accessibilityLabel={gt`Remove ${{ name: attachment.name }}`}
              onPress={() =>
                setAttachments((current) =>
                  current.filter((entry) => entry.sha256 !== attachment.sha256),
                )
              }
              className="rounded-lg border border-border-subtle px-2 py-1"
            >
              <Text className="text-xs text-foreground">📎 {attachment.name} ✕</Text>
            </Pressable>
          ))}
        </View>
      )}
      {props.inThread && props.editing === null ? (
        <Pressable
          accessibilityRole="checkbox"
          accessibilityState={{ checked: alsoToChannel }}
          onPress={() => setAlsoToChannel((value) => !value)}
          className="flex-row items-center gap-2"
        >
          <Text className="text-sm text-foreground-secondary">
            {alsoToChannel ? "☑" : "☐"}{" "}
            {props.directMessage ? gt`Also send to the conversation` : gt`Also send to the channel`}
          </Text>
        </Pressable>
      ) : null}
      <View className="flex-row items-end gap-2">
        <TextInput
          ref={inputRef}
          autoFocus={route.params.focusComposer === true && props.editing === null}
          accessibilityLabel={gt`Message`}
          className="max-h-32 min-h-10 flex-1 rounded-2xl border border-border-subtle px-3 py-2 text-base text-foreground"
          multiline
          placeholder={props.inThread ? gt`Reply` : gt`Message`}
          value={draft}
          selection={forcedSelection}
          onSelectionChange={(event) => {
            selection.current = event.nativeEvent.selection;
            setForcedSelection(undefined);
          }}
          onChangeText={handleChangeText}
        />
        <Button
          label={props.editing === null ? gt`Send` : gt`Save`}
          size="compact"
          disabled={!canSend}
          loading={props.busy}
          onPress={() => void send()}
        />
      </View>
      <MessagingFormatBar
        canAttach={!props.confidential && props.editing === null}
        canMention={!props.confidential}
        onAttach={() => void attach()}
        onMention={triggerMention}
        onFormat={applyFormat}
      />
    </View>
  );
}
