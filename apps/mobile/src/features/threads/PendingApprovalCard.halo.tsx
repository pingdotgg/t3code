import type {
  ProviderApprovalDecision,
  ProviderApprovalOption,
  ProviderRequestKind,
  RuntimeRequestId,
} from "@t3tools/contracts";
import {
  type ApprovalTextPart,
  approvalTextParts,
  FULL_ACCESS_OVERRIDE_QUESTION,
  fullAccessOverrideExplanation,
  PUSH_HOOKS_APPROVAL_QUESTION,
  pushHooksApprovalRows,
} from "@t3tools/client-runtime/state/thread-requests";
import * as Haptics from "expo-haptics";
import { msg, T, useGT, useMessages, plural, part as gtPart, type Msg } from "gt-react-native";
import { type ComponentRef, useRef, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import type { PendingApproval } from "../../lib/threadActivity";
import { CopyTextButton } from "./CopyTextButton";
import {
  approvalKindSymbol,
  approvalOptionPresentation,
  isCommandCodeDetail,
  type ApprovalActionVariant,
} from "./pendingApprovalPresentation.halo";

const APPROVAL_KIND_LABELS: Record<ProviderRequestKind, string | Msg> = {
  command: msg("Command approval"),
  "file-read": msg("File read approval"),
  "file-change": msg("File change approval"),
  "mcp-elicitation": msg("Server request"),
  permission: msg("Permission request"),
};

const ACTION_VARIANT_CLASSES: Record<
  ApprovalActionVariant,
  {
    readonly container: string;
    readonly label: string;
    readonly iconTint: string;
  }
> = {
  primary: {
    container: "border-primary/50 bg-primary",
    label: "font-t3-semibold text-primary-foreground",
    iconTint: "accent-primary-foreground",
  },
  session: {
    container: "border-border bg-subtle",
    label: "font-t3-medium text-foreground",
    iconTint: "accent-foreground",
  },
  danger: {
    container: "border-danger-border bg-danger",
    label: "font-t3-medium text-danger-foreground",
    iconTint: "accent-danger-foreground",
  },
  neutral: {
    container: "border-border bg-subtle",
    label: "font-t3-medium text-foreground-secondary",
    iconTint: "accent-foreground-secondary",
  },
};

export interface PendingApprovalCardProps {
  readonly canOperateThread: boolean;
  readonly approval: PendingApproval;
  readonly respondingApprovalId: RuntimeRequestId | null;
  readonly onRespond: (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
  ) => Promise<unknown>;
}

export function HaloPendingApprovalCard(props: PendingApprovalCardProps) {
  const gt = useGT();
  const m = useMessages();
  const options: ReadonlyArray<ProviderApprovalOption> = props.approval.options ?? [
    { decision: "accept", label: gt`Allow once` },
    { decision: "acceptForSession", label: gt`Allow session` },
    {
      decision: "decline",
      label: gt({ context: "verb, rejects the approval request" })`Decline`,
    },
  ];
  const warning = options.find((option) => option.warning)?.warning;
  const canRespond = props.approval.responseCapability === "live";
  const isResponding = props.respondingApprovalId === props.approval.requestId;
  const disabled = !canRespond || isResponding;
  const [explanationOpen, setExplanationOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [selectedDecision, setSelectedDecision] = useState<ProviderApprovalDecision | null>(null);
  // T3 Code's own question reads as the app asking: a plain sentence, then what it names.
  const { pushHooks } = props.approval;
  const rawDetail = !pushHooks ? props.approval.detail : undefined;
  const detail = rawDetail ? approvalTextParts(rawDetail) : null;
  const showCommandBox = isCommandCodeDetail(props.approval.requestKind, rawDetail);
  const title = pushHooks
    ? m(PUSH_HOOKS_APPROVAL_QUESTION)
    : (props.approval.appName ?? m(APPROVAL_KIND_LABELS[props.approval.requestKind]));
  const kindIcon = approvalKindSymbol(props.approval.requestKind);

  if (collapsed) {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: false }}
        accessibilityLabel={gt`Expand approval request: ${{ title }}`}
        onPress={() => {
          void Haptics.selectionAsync();
          setCollapsed(false);
        }}
        className="min-h-[44px] flex-row items-center justify-between gap-2.5 rounded-[20px] border-continuous border border-border bg-grouped-card px-3.5 py-2.5 active:opacity-80"
      >
        <View className="min-w-0 flex-1 flex-row items-center gap-2.5">
          <View className="size-7 shrink-0 items-center justify-center rounded-lg border border-border-subtle bg-subtle">
            <SymbolView
              name={kindIcon}
              size={14}
              tintColorClassName={
                props.approval.requestKind === "permission"
                  ? "accent-warning-foreground"
                  : "accent-foreground-secondary"
              }
              type="monochrome"
            />
          </View>
          <View className="min-w-0 flex-1">
            <Text className="font-t3-semibold text-sm text-foreground" numberOfLines={1}>
              {title}
            </Text>
            {showCommandBox && detail ? (
              <ApprovalTextParts
                parts={detail.parts}
                mono
                muted
                numberOfLines={1}
                selectable={false}
              />
            ) : null}
          </View>
        </View>
        <SymbolView
          name="chevron.up"
          size={13}
          tintColorClassName="accent-foreground-muted"
          type="monochrome"
        />
      </Pressable>
    );
  }

  return (
    <View className="gap-3 rounded-[24px] border-continuous border border-border bg-grouped-card p-4">
      <View className="flex-row items-start justify-between gap-3">
        <View className="min-w-0 flex-1 flex-row items-center gap-3">
          <View className="size-10 shrink-0 items-center justify-center rounded-xl border border-border bg-subtle">
            <SymbolView
              name={kindIcon}
              size={18}
              tintColorClassName={
                props.approval.requestKind === "permission"
                  ? "accent-warning-foreground"
                  : "accent-foreground"
              }
              type="monochrome"
            />
          </View>
          <View className="min-w-0 flex-1 gap-0.5">
            <Text className="font-t3-semibold text-[11px] uppercase tracking-[1.1px] text-foreground-muted">
              <T>Approval needed</T>
            </Text>
            <Text className="font-t3-bold text-[17px] leading-tight text-foreground">{title}</Text>
          </View>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: true }}
          accessibilityLabel={gt`Collapse approval request`}
          hitSlop={10}
          onPress={() => {
            void Haptics.selectionAsync();
            setCollapsed(true);
          }}
          className="-mr-1 -mt-1 size-8 items-center justify-center rounded-full active:bg-subtle"
        >
          <SymbolView
            name="chevron.down"
            size={13}
            tintColorClassName="accent-foreground-muted"
            type="monochrome"
          />
        </Pressable>
      </View>

      {pushHooks ? (
        <View className="gap-2 rounded-2xl border border-border-subtle bg-input px-3.5 py-2.5">
          {pushHooksApprovalRows(pushHooks, m).map((row, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- rows never reorder and two hooks may read alike
            <View key={index} className="gap-0.5">
              <Text className="font-sans text-xs text-foreground-muted">{row.label}</Text>
              <Text selectable className="font-sans text-sm leading-normal text-foreground">
                {row.name ? `${row.name}  ` : null}
                <Text className="font-mono text-[13px] text-foreground">{row.code}</Text>
              </Text>
            </View>
          ))}
        </View>
      ) : detail ? (
        showCommandBox ? (
          <View className="flex-row items-start gap-2 rounded-2xl border border-border-subtle bg-input py-2.5 pl-3.5 pr-2">
            <Text
              aria-hidden
              importantForAccessibility="no"
              className="font-mono text-[13px] leading-5 text-foreground-muted"
            >
              $
            </Text>
            <View className="min-w-0 flex-1 gap-1.5">
              <ApprovalDetailBody detail={detail} mono />
            </View>
            {rawDetail ? (
              <CopyTextButton
                accessibilityLabel={gt`Copy command`}
                text={rawDetail}
                buttonSize={28}
                iconSize={13}
              />
            ) : null}
          </View>
        ) : props.approval.requestKind === "command" ? (
          <Text className="font-sans text-sm leading-normal text-foreground-muted">
            {rawDetail}
          </Text>
        ) : (
          <View className="flex-row items-start gap-2 rounded-2xl border border-border-subtle bg-input py-2.5 pl-3.5 pr-2">
            <View className="min-w-0 flex-1 gap-1.5">
              <ApprovalDetailBody detail={detail} />
            </View>
            {rawDetail ? (
              <CopyTextButton
                accessibilityLabel={gt`Copy`}
                text={rawDetail}
                buttonSize={28}
                iconSize={13}
              />
            ) : null}
          </View>
        )
      ) : null}

      {props.approval.reason ? (
        <Text className="font-sans text-xs leading-normal text-foreground-secondary">
          {props.approval.reason}
        </Text>
      ) : null}

      {props.approval.fullAccessOverride ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: explanationOpen }}
          hitSlop={12}
          className="py-1"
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
        <View className="flex-row items-start gap-2 rounded-xl border border-warning-border bg-warning px-3 py-2">
          <SymbolView
            name="exclamationmark.triangle"
            size={14}
            tintColorClassName="accent-warning-foreground"
            type="monochrome"
          />
          <Text className="min-w-0 flex-1 font-sans text-xs leading-normal text-warning-foreground">
            {warning}
          </Text>
        </View>
      ) : null}

      <View className="gap-2 pt-0.5">
        {options.map((option) => {
          const presentation = approvalOptionPresentation(option.decision);
          const styles = ACTION_VARIANT_CLASSES[presentation.variant];
          const optionDisabled = disabled || !props.canOperateThread;
          const optionLoading = isResponding && selectedDecision === option.decision;
          return (
            <Pressable
              key={option.decision}
              accessibilityRole="button"
              accessibilityLabel={option.label}
              accessibilityState={{ disabled: optionDisabled, busy: optionLoading }}
              disabled={optionDisabled}
              onPress={() => {
                if (option.decision === "accept") {
                  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                } else {
                  void Haptics.selectionAsync();
                }
                setSelectedDecision(option.decision);
                void props.onRespond(props.approval.requestId, option.decision);
              }}
              className={cn(
                "min-h-[44px] w-full flex-row items-center justify-center gap-2 rounded-2xl border-continuous border px-4 active:opacity-75 android:min-h-[48px]",
                optionDisabled
                  ? "border-border-subtle bg-subtle-strong opacity-50"
                  : styles.container,
              )}
            >
              {optionLoading ? (
                <AppActivityIndicator
                  colorClassName={
                    presentation.variant === "primary"
                      ? "accent-primary-foreground"
                      : "accent-foreground-muted"
                  }
                />
              ) : presentation.icon ? (
                <SymbolView
                  name={presentation.icon}
                  size={16}
                  tintColorClassName={optionDisabled ? "accent-foreground-muted" : styles.iconTint}
                  type="monochrome"
                />
              ) : null}
              <Text
                className={cn(
                  "min-w-0 shrink text-center text-[15px]",
                  optionDisabled ? "font-t3-medium text-foreground-muted" : styles.label,
                )}
              >
                {option.label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {!props.canOperateThread ? (
        <Text className="font-sans text-xs text-foreground-muted">
          <T>This connection cannot respond to approvals.</T>
        </Text>
      ) : null}
    </View>
  );
}

function ApprovalDetailBody(props: {
  readonly detail: ReturnType<typeof approvalTextParts>;
  readonly mono?: boolean;
}) {
  const gt = useGT();
  const { detail, mono } = props;
  if (detail.hiddenLength > 0) {
    return (
      <>
        <ApprovalTextScroll parts={detail.parts} mono={mono} />
        <Text className="font-sans text-xs leading-normal text-warning-foreground">
          {gt`${plural(
            { count: detail.hiddenLength },
            {
              one: gtPart`… ${{ hidden: detail.hiddenLength.toLocaleString() }} character in the middle is not shown.`,
              other: gtPart`… ${{ hidden: detail.hiddenLength.toLocaleString() }} characters in the middle are not shown.`,
            },
          )} The text ends with:`}
        </Text>
        <ApprovalTextScroll parts={detail.tail} fromEnd mono={mono} />
      </>
    );
  }
  return <ApprovalTextScroll parts={detail.parts} mono={mono} />;
}

/**
 * Keeps long commands/text scrollable inside the card so the action buttons stay reachable.
 * When `fromEnd` is set, opens on its last line.
 */
function ApprovalTextScroll(props: {
  readonly parts: ReadonlyArray<ApprovalTextPart>;
  readonly fromEnd?: boolean;
  readonly mono?: boolean;
}) {
  const box = useRef<ComponentRef<typeof ScrollView>>(null);
  return (
    <ScrollView
      ref={box}
      className="max-h-36"
      nestedScrollEnabled
      showsVerticalScrollIndicator={false}
      onContentSizeChange={
        props.fromEnd ? () => box.current?.scrollToEnd({ animated: false }) : undefined
      }
    >
      <ApprovalTextParts parts={props.parts} mono={props.mono} />
    </ScrollView>
  );
}

function ApprovalTextParts(props: {
  readonly parts: ReadonlyArray<ApprovalTextPart>;
  readonly mono?: boolean;
  readonly muted?: boolean;
  readonly numberOfLines?: number;
  readonly selectable?: boolean;
}) {
  return (
    <Text
      selectable={props.selectable ?? true}
      numberOfLines={props.numberOfLines}
      className={
        props.mono
          ? props.muted
            ? "font-mono text-xs text-foreground-muted"
            : "font-mono text-[13px] leading-5 text-foreground"
          : "font-sans text-sm leading-normal text-foreground-secondary"
      }
    >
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
