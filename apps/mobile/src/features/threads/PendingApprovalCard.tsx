import { Button } from "../../components/ui/Button";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type {
  ProviderApprovalDecision,
  ProviderApprovalOption,
} from "@t3tools/contracts/providerPolicy";
import {
  type ApprovalTextPart,
  approvalTextParts,
  FULL_ACCESS_OVERRIDE_QUESTION,
  fullAccessOverrideExplanation,
  PROJECT_APPROVAL_LABEL,
  PUSH_HOOKS_APPROVAL_QUESTION,
  pushHooksApprovalRows,
} from "@t3tools/client-runtime/state/thread-requests";
import { T, useGT, useMessages, plural, part as gtPart } from "gt-react-native";
import { type ComponentRef, useRef, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import type { PendingApproval } from "@t3tools/client-runtime/work-log/thread-feed";
import { useEnvironmentScope } from "../../state/session";
import { SymbolView } from "../../components/ui/AppSymbol";
import { TextInput } from "react-native";
import { useResolveClassNames } from "uniwind";
import { cn } from "../../lib/cn";
import { CompactDotMatrixWaveform } from "../voice-input/DotMatrixWaveform";
import { useVoiceInputController } from "../voice-input/useVoiceInputController";
import { partitionApprovalOptions, resolveApprovalOptionTone } from "./approvalOptions";

export interface PendingApprovalCardProps {
  readonly environmentId: EnvironmentId;
  readonly canOperateThread: boolean;
  readonly approval: PendingApproval;
  readonly respondingApprovalId: RuntimeRequestId | null;
  readonly voiceOwnerKey?: string;
  readonly onRespond: (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
  ) => Promise<unknown>;
  readonly onDeclineWithFeedback?: (
    requestId: RuntimeRequestId,
    feedback: string,
  ) => Promise<boolean | undefined>;
}

export function PendingApprovalCard(props: PendingApprovalCardProps) {
  const gt = useGT();
  const m = useMessages();
  const canRememberApproval = useEnvironmentScope(props.environmentId, AuthSettingsWriteScope);
  const locale = useFormattingLocale();
  const options: ReadonlyArray<ProviderApprovalOption> = props.approval.options ?? [
    { decision: "accept", label: gt`Allow once` },
    { decision: "acceptForSession", label: gt`Allow session` },
    {
      decision: "decline",
      label: gt({ context: "verb, rejects the approval request" })`Decline`,
    },
  ];
  const visibleOptions = options.filter(
    (option) => option.scope !== "project" || canRememberApproval,
  );
  const { approveOptions, declineOption } = partitionApprovalOptions(visibleOptions);
  const warning = visibleOptions.find((option) => option.warning)?.warning;
  const canRespond = props.approval.responseCapability === "live";
  const disabled = !canRespond || props.respondingApprovalId === props.approval.requestId;
  const [explanationOpen, setExplanationOpen] = useState(false);
  const [redirectText, setRedirectText] = useState("");
  const [submittingRedirect, setSubmittingRedirect] = useState(false);
  const [selection, setSelection] = useState({ start: 0, end: 0 });
  const redirectTextRef = useRef("");

  const placeholderStyle = useResolveClassNames("text-foreground-muted") as { color?: string };

  const voiceInput = useVoiceInputController({
    ownerKey: props.voiceOwnerKey ?? `approval:${props.approval.requestId}`,
    label: props.approval.appName ?? props.approval.requestKind,
    readDraftMessage: () => redirectTextRef.current,
    selection,
    hidden: !canRespond || !props.canOperateThread || declineOption === null,
    onChangeDraftMessage: (next) => {
      redirectTextRef.current = next;
      setRedirectText(next);
    },
    onChangeSelection: setSelection,
  });

  const isVoiceActive =
    voiceInput.state.phase === "recording" ||
    voiceInput.state.phase === "preparing" ||
    voiceInput.state.phase === "transcribing";

  const trimmedRedirect = redirectText.trim();
  const hasRedirect = trimmedRedirect.length > 0;
  const canSteerInline =
    declineOption !== null && props.onDeclineWithFeedback !== undefined && canRespond;
  const actionsDisabled = disabled || !props.canOperateThread || submittingRedirect;

  const handleDeclineOrRedirect = async () => {
    if (actionsDisabled || declineOption === null) return;
    if (hasRedirect && props.onDeclineWithFeedback) {
      setSubmittingRedirect(true);
      const sent = await props
        .onDeclineWithFeedback(props.approval.requestId, trimmedRedirect)
        .finally(() => setSubmittingRedirect(false));
      if (sent !== false) {
        redirectTextRef.current = "";
        setRedirectText("");
      }
      return;
    }
    await props.onRespond(props.approval.requestId, declineOption.decision);
  };

  // Cue's own question reads as the app asking: a plain sentence, then what it names.
  const { pushHooks } = props.approval;
  const detail =
    !pushHooks && props.approval.detail ? approvalTextParts(props.approval.detail) : null;

  return (
    <View className="gap-2.5 rounded-[20px] border border-border bg-card-alt p-4">
      <Text className="font-t3-bold text-2xs tracking-[1.1px] text-foreground-secondary">
        {gt`Approval needed`.toUpperCase()}
      </Text>
      <Text className="font-t3-bold text-lg text-foreground">
        {pushHooks
          ? m(PUSH_HOOKS_APPROVAL_QUESTION)
          : (props.approval.appName ?? props.approval.requestKind)}
      </Text>
      {pushHooks ? (
        <View className="gap-1.5">
          {pushHooksApprovalRows(pushHooks, m).map((row, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- rows never reorder and two hooks may read alike
            <View key={index} className="gap-0.5">
              <Text className="font-sans text-xs text-foreground-muted">{row.label}</Text>
              <Text selectable className="font-sans text-sm leading-normal text-foreground">
                {row.name ? `${row.name}  ` : null}
                <Text className="font-mono text-sm text-foreground">{row.code}</Text>
              </Text>
            </View>
          ))}
        </View>
      ) : detail ? (
        <>
          <ApprovalTextScroll parts={detail.parts} />
          {detail.hiddenLength > 0 ? (
            <>
              <Text className="font-sans text-xs leading-normal text-warning-foreground">
                {gt`${plural(
                  { count: detail.hiddenLength },
                  {
                    one: gtPart`… ${{ hidden: detail.hiddenLength.toLocaleString(locale) }} character in the middle is not shown.`,
                    other: gtPart`… ${{ hidden: detail.hiddenLength.toLocaleString(locale) }} characters in the middle are not shown.`,
                  },
                )} The text ends with:`}
              </Text>
              <ApprovalTextScroll parts={detail.tail} fromEnd />
            </>
          ) : null}
        </>
      ) : null}
      {props.approval.reason ? (
        <Text className="font-sans text-xs leading-normal text-warning-foreground">
          {props.approval.reason}
        </Text>
      ) : null}
      {props.approval.fullAccessOverride ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: explanationOpen }}
          onPress={() => setExplanationOpen((open) => !open)}
        >
          <Text className="font-t3-bold text-xs text-foreground-secondary underline">
            {m(FULL_ACCESS_OVERRIDE_QUESTION)}
          </Text>
          {explanationOpen ? (
            <Text className="mt-1 font-sans text-xs leading-normal text-foreground-muted">
              {fullAccessOverrideExplanation(props.approval.fullAccessOverride, m)}
            </Text>
          ) : null}
        </Pressable>
      ) : null}
      {!canRespond ? (
        <Text className="font-sans text-sm leading-5 text-foreground-muted">
          <T>
            The provider process for this request is no longer available. Interrupt or restart the
            run to continue.
          </T>
        </Text>
      ) : null}
      {warning ? (
        <Text className="font-sans text-xs leading-normal text-warning-foreground">{warning}</Text>
      ) : null}
      {approveOptions.length > 0 ? (
        <View className={cn(approveOptions.length === 2 ? "flex-row gap-2" : "gap-2")}>
          {approveOptions.map((option) => {
            const tone = resolveApprovalOptionTone(option, approveOptions.length);
            return (
              <View
                key={option.decision}
                className={cn(
                  approveOptions.length === 2 ? "min-w-0 flex-1" : undefined,
                  tone === "secondary"
                    ? "overflow-hidden rounded-full border border-border"
                    : undefined,
                )}
              >
                <Button
                  label={option.scope === "project" ? m(PROJECT_APPROVAL_LABEL) : option.label}
                  tone={tone}
                  disabled={actionsDisabled}
                  onPress={() => void props.onRespond(props.approval.requestId, option.decision)}
                  fullWidth
                />
              </View>
            );
          })}
        </View>
      ) : null}
      {canSteerInline && declineOption !== null ? (
        <View className="flex-row items-center gap-1.5 rounded-2xl border border-border bg-card py-1.5 pl-3 pr-1.5">
          {isVoiceActive ? (
            <View className="min-w-0 flex-1 flex-row items-center gap-2 py-1">
              <CompactDotMatrixWaveform audioLevels={voiceInput.audioLevels} />
              <Text className="font-sans text-xs text-foreground-muted" numberOfLines={1}>
                {voiceInput.state.phase === "transcribing" ? gt`Transcribing…` : gt`Listening…`}
              </Text>
            </View>
          ) : (
            <TextInput
              accessibilityLabel={gt`Tell it what to do instead`}
              className="min-h-[34px] min-w-0 flex-1 py-1 font-sans text-sm text-foreground"
              editable={!actionsDisabled}
              onChangeText={(next) => {
                redirectTextRef.current = next;
                setRedirectText(next);
              }}
              onSelectionChange={(event) => setSelection(event.nativeEvent.selection)}
              onSubmitEditing={() => {
                if (hasRedirect) void handleDeclineOrRedirect();
              }}
              placeholder={gt`Tell it what to do instead`}
              placeholderTextColor={placeholderStyle.color}
              returnKeyType="send"
              value={redirectText}
            />
          )}
          {voiceInput.isAvailable && props.canOperateThread ? (
            <Pressable
              accessibilityLabel={
                isVoiceActive ? gt`Finish dictation` : gt`Dictate alternative instruction`
              }
              accessibilityRole="button"
              className={cn(
                "size-9 items-center justify-center rounded-full active:opacity-70",
                isVoiceActive ? "bg-primary" : "bg-transparent",
              )}
              disabled={actionsDisabled}
              onPress={() => {
                if (isVoiceActive) {
                  voiceInput.stop();
                } else {
                  voiceInput.start();
                }
              }}
            >
              <SymbolView
                name={isVoiceActive ? "checkmark" : "mic"}
                size={17}
                tintColorClassName={
                  isVoiceActive ? "accent-primary-foreground" : "accent-icon-muted"
                }
                type="monochrome"
              />
            </Pressable>
          ) : null}
          <Pressable
            accessibilityLabel={hasRedirect ? gt`Decline and redirect` : declineOption.label}
            accessibilityRole="button"
            accessibilityState={{ disabled: actionsDisabled, busy: submittingRedirect }}
            className={cn(
              "min-h-[36px] items-center justify-center rounded-xl px-3.5 active:opacity-75",
              actionsDisabled ? "bg-subtle-strong" : hasRedirect ? "bg-primary" : "bg-subtle",
            )}
            disabled={actionsDisabled}
            onPress={() => void handleDeclineOrRedirect()}
          >
            <Text
              className={cn(
                "font-t3-medium text-xs",
                actionsDisabled
                  ? "text-foreground-muted"
                  : hasRedirect
                    ? "text-primary-foreground"
                    : "text-danger-foreground",
              )}
            >
              {hasRedirect ? gt`Send` : declineOption.label}
            </Text>
          </Pressable>
        </View>
      ) : declineOption !== null ? (
        <Button
          label={declineOption.label}
          tone="danger"
          disabled={actionsDisabled}
          onPress={() => void props.onRespond(props.approval.requestId, declineOption.decision)}
          fullWidth
        />
      ) : null}
      {!props.canOperateThread ? (
        <Text className="font-sans text-xs text-foreground-muted">
          <T>This connection cannot respond to approvals.</T>
        </Text>
      ) : null}
    </View>
  );
}

/**
 * Approval text in a height-capped box that scrolls on its own, so long prompts never push
 * the approval buttons off-screen. When `fromEnd` is set, the box opens on its last line.
 */
function ApprovalTextScroll(props: {
  readonly parts: ReadonlyArray<ApprovalTextPart>;
  readonly fromEnd?: boolean;
}) {
  const box = useRef<ComponentRef<typeof ScrollView>>(null);
  return (
    <ScrollView
      ref={box}
      className="max-h-40 grow-0"
      nestedScrollEnabled
      alwaysBounceVertical={false}
      onContentSizeChange={
        props.fromEnd ? () => box.current?.scrollToEnd({ animated: false }) : undefined
      }
    >
      <ApprovalTextParts parts={props.parts} />
    </ScrollView>
  );
}

function ApprovalTextParts(props: { readonly parts: ReadonlyArray<ApprovalTextPart> }) {
  return (
    <Text className="font-sans text-sm leading-normal text-foreground-secondary">
      {props.parts.map((part, index) =>
        part.named ? (
          // Tinted only: a second font inside wrapped lines makes Android lay the text out shorter
          // than it draws, which cuts off its last lines.
          // oxlint-disable-next-line react/no-array-index-key -- parts never reorder and two may read alike
          <Text key={index} className="text-warning-foreground">
            {part.text}
          </Text>
        ) : (
          part.text
        ),
      )}
    </Text>
  );
}
