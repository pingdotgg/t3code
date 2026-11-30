import { useAtomValue } from "@effect/atom-react";
import type {
  KinAskAddressee,
  KinAskButtonView,
  KinAskFilled,
  KinAskInputView,
  KinAskShowView,
} from "@t3tools/client-runtime/kin/kinAskBlocks";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, KinOrgId, KinPersonId, KinWidgetId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { TextInput, View, type KeyboardTypeOptions } from "react-native";

import { ComposerAttachmentStrip } from "../../../components/ComposerAttachmentStrip";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { prepareTurnAttachments } from "../../../lib/attachmentUpload";
import { uploadComposerAttachmentShared } from "../../../state/composer-attachment-uploads";
import { useServerConfigs } from "../../../state/entities";
import { useComposerAttachmentActions } from "../../../state/use-composer-attachment-actions";
import {
  clearComposerDraftContent,
  getComposerDraftSnapshot,
  removeComposerDraftAttachment,
  scheduleUnusedComposerAttachmentCleanup,
  useComposerDraft,
} from "../../../state/use-composer-drafts";
import { ComposerAttachmentButton } from "../../threads/ComposerAttachmentButton";
import { kinAttachmentFailure } from "../state/kinAttachmentFailure";
import { kinClient } from "../state/kinClient";
import { kinDraftKey } from "../state/kinDraftKey";

export const KIN_ASK_PHONE_COPY = {
  forOwners: "For owner or co-owner",
  forPerson: (name: string) => `For ${name}`,
  forYou: "For you",
  sheetTitle: "Asked of you",
  openHint: "Opens it here to answer",
  loadFailed: "Couldn't load this card",
  notYours: "This is no longer waiting on you.",
} as const;

/** "For Rhea Kapoor" or "For owner or co-owner": whom the card asks, at its top. */
export function KinAskFor(props: {
  readonly addressedTo: KinAskAddressee;
  readonly environmentId: EnvironmentId;
  readonly orgId: KinOrgId;
  readonly viewerPersonId: KinPersonId | null;
}) {
  const { addressedTo } = props;
  if (addressedTo.kind === "owner_level")
    return <KinAskForLine text={KIN_ASK_PHONE_COPY.forOwners} />;
  const personId = addressedTo.personIds[0];
  return personId === undefined ? null : <KinAskForPerson {...props} personId={personId} />;
}

function KinAskForPerson(props: {
  readonly personId: KinPersonId;
  readonly environmentId: EnvironmentId;
  readonly orgId: KinOrgId;
  readonly viewerPersonId: KinPersonId | null;
}) {
  const people = useAtomValue(
    kinClient.people({ environmentId: props.environmentId, input: { orgId: props.orgId } }),
  );
  const name = Option.getOrNull(AsyncResult.value(people))?.people.find(
    (person) => person.personId === props.personId,
  )?.displayName;
  const text =
    name !== undefined
      ? KIN_ASK_PHONE_COPY.forPerson(name)
      : props.personId === props.viewerPersonId
        ? KIN_ASK_PHONE_COPY.forYou
        : null;
  return text === null ? null : <KinAskForLine text={text} />;
}

function KinAskForLine(props: { readonly text: string }) {
  return (
    <Text textRole="footnote" className="text-foreground-secondary">
      {props.text}
    </Text>
  );
}

// Blocks carry no ids; what each says is stable for one revision of the card.
const showKey = (block: KinAskShowView) => {
  switch (block.kind) {
    case "text":
    case "fallback":
      return `${block.kind}:${block.text}`;
    case "figure":
      return `figure:${block.name}`;
    case "table":
      return `table:${block.rows.map((row) => row.label).join("|")}`;
    case "file":
      return `file:${block.attachmentId}`;
  }
};

/** What the card shows, in the host's order: words, figures, tables with what changed, files. */
export function KinAskShows(props: { readonly show: ReadonlyArray<KinAskShowView> }) {
  return props.show.map((block) => {
    const key = showKey(block);
    switch (block.kind) {
      case "text":
        return (
          <Text
            key={key}
            textRole="footnote"
            accessibilityRole={block.heading ? "header" : undefined}
            className={
              block.heading ? "pt-1 font-t3-medium text-foreground" : "text-foreground-secondary"
            }
          >
            {block.text}
          </Text>
        );
      case "figure":
        return (
          <KinAskFacts key={key} rows={[{ label: block.label, value: block.value, was: null }]} />
        );
      case "table":
        return <KinAskFacts key={key} rows={block.rows} />;
      case "file":
        return (
          <View
            key={key}
            className="flex-row items-center gap-2 rounded-xl border border-border px-3 py-2"
          >
            <SymbolView
              name="doc"
              size={16}
              tintColorClassName="accent-icon-muted"
              type="monochrome"
            />
            <Text textRole="footnote" numberOfLines={1} className="min-w-0 flex-1 text-foreground">
              {block.name}
            </Text>
          </View>
        );
      case "fallback":
        return (
          <Text key={key} textRole="footnote" className="text-foreground-secondary">
            {block.text}
          </Text>
        );
    }
  });
}

function KinAskFacts(props: {
  readonly rows: ReadonlyArray<{
    readonly label: string;
    readonly value: string;
    readonly was: string | null;
  }>;
}) {
  return (
    <View className="gap-1 rounded-xl border border-border px-3 py-2">
      {props.rows.map((row) => (
        <View
          key={row.label}
          accessible
          accessibilityLabel={
            row.was === null
              ? `${row.label}: ${row.value}`
              : `${row.label}: ${row.value}, was ${row.was}`
          }
          className="flex-row items-baseline gap-3"
        >
          <Text textRole="footnote" className="min-w-0 flex-1 text-foreground-muted">
            {row.label}
          </Text>
          <Text textRole="footnote" className="shrink text-right text-foreground" style={TABULAR}>
            {row.was === null ? null : (
              <Text textRole="footnote" className="text-foreground-muted line-through">
                {row.was}{" "}
              </Text>
            )}
            {row.value}
          </Text>
        </View>
      ))}
    </View>
  );
}

const TABULAR = { fontVariant: ["tabular-nums" as const] };

/** The native keyboard for each value's format; a date is typed as the host suggests it. */
const KEYBOARD: Record<
  Extract<KinAskInputView, { kind: "value" }>["format"],
  { readonly keyboardType: KeyboardTypeOptions; readonly address?: true }
> = {
  text: { keyboardType: "default" },
  amount: { keyboardType: "decimal-pad" },
  number: { keyboardType: "number-pad" },
  date: { keyboardType: "numbers-and-punctuation" },
  email: { keyboardType: "email-address", address: true },
};

/** Where an ask's attach input keeps its file until submit uploads it, like a chat's draft. */
const attachKey = (
  environmentId: EnvironmentId,
  orgId: KinOrgId,
  widgetId: KinWidgetId,
  inputId: string,
) => kinDraftKey(environmentId, orgId, `ask-${widgetId}-${inputId}`);

/** What the card asks for: values with the host's suggestion, words, a file. */
export function KinAskInputs(props: {
  readonly ask: ReadonlyArray<KinAskInputView>;
  readonly filled: KinAskFilled;
  readonly onFill: (id: string, value: string) => void;
  readonly disabled: boolean;
  readonly environmentId: EnvironmentId;
  readonly orgId: KinOrgId;
  readonly widgetId: KinWidgetId;
}) {
  const { filled } = props;
  if (props.ask.length === 0) return null;
  return (
    <View className="gap-2">
      {props.ask.map((input) => {
        if (input.kind === "fallback")
          return (
            <Text
              key={`fallback:${input.text}`}
              textRole="footnote"
              className="text-foreground-muted"
            >
              {input.text}
            </Text>
          );
        if (input.kind === "attach")
          return (
            <KinAskAttach
              key={input.id}
              label={input.label}
              draftKey={attachKey(props.environmentId, props.orgId, props.widgetId, input.id)}
              environmentId={props.environmentId}
              disabled={props.disabled}
            />
          );
        const format = input.kind === "value" ? KEYBOARD[input.format] : null;
        return (
          <View key={input.id} className="gap-1 rounded-xl bg-subtle px-3 py-2">
            <Text textRole="caption" className="text-foreground-muted">
              {input.label}
            </Text>
            <TextInput
              accessibilityLabel={input.label}
              value={filled[input.id] ?? (input.kind === "value" ? (input.suggestion ?? "") : "")}
              editable={!props.disabled}
              multiline={input.kind === "words"}
              textAlignVertical={input.kind === "words" ? "top" : undefined}
              keyboardType={format?.keyboardType ?? "default"}
              autoCapitalize={format?.address === true ? "none" : "sentences"}
              autoCorrect={format === null || format.keyboardType === "default"}
              onChangeText={(value) => props.onFill(input.id, value)}
              className={
                input.kind === "words"
                  ? "min-h-24 font-sans text-base text-foreground"
                  : "min-h-8 font-sans text-base text-foreground"
              }
            />
          </View>
        );
      })}
    </View>
  );
}

/** One file for the card, picked as a chat's files are; submit uploads it and sends its id. */
function KinAskAttach(props: {
  readonly label: string;
  readonly draftKey: string;
  readonly environmentId: EnvironmentId;
  readonly disabled: boolean;
}) {
  const draft = useComposerDraft(props.draftKey);
  const serverConfig = useServerConfigs().get(props.environmentId) ?? null;
  const attach = useComposerAttachmentActions({
    draftKey: props.draftKey,
    serverConfig,
    locked: props.disabled,
    inlineReferences: false,
  });
  return (
    <View className="gap-1 rounded-xl bg-subtle px-3 py-2">
      <Text textRole="caption" className="text-foreground-muted">
        {props.label}
      </Text>
      <View className="flex-row items-center gap-2">
        {serverConfig === null ? null : (
          <ComposerAttachmentButton
            disabled={props.disabled || draft.attachments.length > 0}
            supportsFiles
            onPickMedia={attach.onPickDraftMedia}
            onPickFiles={attach.onPickDraftFiles}
          />
        )}
        <View className="min-w-0 flex-1">
          <ComposerAttachmentStrip
            environmentId={props.environmentId}
            attachments={draft.attachments}
            onRemove={(id) => {
              if (!props.disabled) removeComposerDraftAttachment(props.draftKey, id);
            }}
          />
        </View>
      </View>
    </View>
  );
}

/**
 * Uploads each attach input's picked file and returns their ids by input id; on failure, the
 * words to show. The drafts are cleared only after the host takes the answer (`clearKinAskFiles`).
 */
export async function uploadKinAskFiles(input: {
  readonly ask: ReadonlyArray<KinAskInputView>;
  readonly environmentId: EnvironmentId;
  readonly orgId: KinOrgId;
  readonly widgetId: KinWidgetId;
}): Promise<
  | { readonly ok: true; readonly filled: KinAskFilled }
  | { readonly ok: false; readonly text: string }
> {
  const filled: Record<string, string> = {};
  for (const one of input.ask) {
    if (one.kind !== "attach") continue;
    const key = attachKey(input.environmentId, input.orgId, input.widgetId, one.id);
    const attachments = getComposerDraftSnapshot(key).attachments.slice(0, 1);
    if (attachments.length === 0) continue;
    const prepared = await settlePromise(() =>
      Effect.runPromise(
        prepareTurnAttachments({
          environmentId: input.environmentId,
          attachments,
          supportsImageUploads: true,
          uploadAttachment: (attachment) =>
            uploadComposerAttachmentShared(input.environmentId, attachment),
        }),
      ),
    );
    if (AsyncResult.isFailure(prepared))
      return {
        ok: false,
        text: kinAttachmentFailure(
          squashAtomCommandFailure(prepared),
          attachments.map((attachment) => attachment.type),
        ).message,
      };
    const uploaded = prepared.value.status === "ready" ? prepared.value.attachments[0] : undefined;
    if (uploaded === undefined || "dataUrl" in uploaded) continue;
    filled[one.id] = uploaded.id;
  }
  return { ok: true, filled };
}

/** After the host took the answer: the picked files leave their drafts; the host keeps its copies. */
export function clearKinAskFiles(input: {
  readonly ask: ReadonlyArray<KinAskInputView>;
  readonly environmentId: EnvironmentId;
  readonly orgId: KinOrgId;
  readonly widgetId: KinWidgetId;
}) {
  for (const one of input.ask) {
    if (one.kind !== "attach") continue;
    const key = attachKey(input.environmentId, input.orgId, input.widgetId, one.id);
    const { attachments } = getComposerDraftSnapshot(key);
    if (attachments.length === 0) continue;
    clearComposerDraftContent(key, { deferAttachmentCleanup: true });
    scheduleUnusedComposerAttachmentCleanup(
      attachments.map(
        ({ uploadedAttachmentId: _id, uploadEnvironmentId: _environment, ...local }) => local,
      ),
    );
  }
}

/**
 * The card's buttons, stacked full width: the main one first as the primary button, the rest
 * quiet. A button's facts line sits right above it, so the button is the last thing read.
 */
export function KinAskButtons(props: {
  readonly buttons: ReadonlyArray<KinAskButtonView>;
  readonly pending: string | null;
  readonly disabled: boolean;
  readonly onTap: (button: KinAskButtonView) => void;
}) {
  return (
    <View className="gap-2 pt-1">
      {props.buttons.map((button) => (
        <View key={button.id} className="gap-1">
          {button.line === null ? null : (
            <Text
              textRole="footnote"
              className="px-1 text-foreground-muted"
              importantForAccessibility="no"
              accessibilityElementsHidden
            >
              {button.line}
            </Text>
          )}
          <Button
            label={button.label}
            {...(button.line === null ? {} : { accessibilityHint: button.line })}
            tone={button.main ? "primary" : "outline"}
            size="compact"
            fullWidth
            loading={props.pending === button.id}
            disabled={props.disabled || props.pending !== null || !button.mayTap}
            onPress={() => props.onTap(button)}
          />
        </View>
      ))}
    </View>
  );
}
