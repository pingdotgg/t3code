import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import {
  type ApprovalTextPart,
  approvalTextParts,
  FULL_ACCESS_OVERRIDE_QUESTION,
  fullAccessOverrideExplanation,
  pushHooksApprovalRows,
} from "@t3tools/client-runtime/state/thread-requests";
import type { PendingApproval } from "@t3tools/client-runtime/work-log/thread-feed";
import { T, useGT, useMessages, plural, part as gtPart } from "gt-react-native";
import { type ComponentRef, useRef, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import {
  approvalActions,
  approvalHeader,
  approvalSectionText,
  submitApproval,
} from "../../../../mobile-nitro/src/features/thread/approvalCard";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { cn } from "../../lib/cn";
import { useEnvironmentScope } from "../../state/session";
import { CopyTextButton } from "./CopyTextButton";

export interface PendingApprovalCardProps {
  readonly environmentId: EnvironmentId;
  readonly canOperateThread: boolean;
  readonly approval: PendingApproval;
  readonly respondingApprovalId: RuntimeRequestId | null;
  readonly onRespond: (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
  ) => Promise<unknown>;
}

export function PendingApprovalCard(props: PendingApprovalCardProps) {
  const gt = useGT();
  const m = useMessages();
  const canRememberApproval = useEnvironmentScope(props.environmentId, AuthSettingsWriteScope);
  const locale = useFormattingLocale();
  const { approval } = props;
  const header = approvalHeader(approval, m);
  const { rows, warning, canRespond, disabled } = approvalActions(
    approval,
    {
      canOperate: props.canOperateThread,
      canRememberApproval,
      responding: props.respondingApprovalId === approval.requestId,
    },
    m,
  );
  const submitting = useRef<RuntimeRequestId | null>(null);
  const [explanationOpen, setExplanationOpen] = useState(false);
  const { pushHooks } = approval;
  const detail = !pushHooks && approval.detail ? approvalTextParts(approval.detail) : null;
  return (
    <View className="gap-[10px] rounded-2xl border border-border bg-card-alt p-[12px]">
      <View className="flex-row items-center gap-2">
        <View className="size-[28px] items-center justify-center rounded-lg bg-foreground/[0.07]">
          <SymbolView name={header.icon} size={16} tintColorClassName="accent-foreground" />
        </View>
        <Text accessibilityRole="header" className="flex-1 font-t3-bold text-base text-foreground">
          {header.title}
        </Text>
        <View className="rounded-full bg-foreground/[0.07] px-2 py-1">
          <Text className="font-t3-medium text-3xs text-foreground-secondary">{gt`Approval`}</Text>
        </View>
      </View>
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
      {approval.reason || warning ? (
        <View className="gap-1 rounded-lg border border-warning-border bg-warning px-3 py-2">
          {approval.reason ? (
            <Text className="text-xs leading-normal text-warning-foreground">
              {approval.reason}
            </Text>
          ) : null}
          {warning ? (
            <Text className="text-xs leading-normal text-warning-foreground">{warning}</Text>
          ) : null}
        </View>
      ) : null}
      {approval.fullAccessOverride ? (
        <Pressable
          accessibilityRole="button"
          hitSlop={6}
          accessibilityState={{ expanded: explanationOpen }}
          onPress={() => setExplanationOpen((open) => !open)}
        >
          <View className="min-h-[32px] flex-row items-center gap-2">
            <Text className="flex-1 font-t3-medium text-xs text-foreground-secondary">
              {m(FULL_ACCESS_OVERRIDE_QUESTION)}
            </Text>
            <SymbolView
              name={explanationOpen ? "chevron.up" : "chevron.down"}
              size={14}
              tintColorClassName="accent-foreground-secondary"
            />
          </View>
          {explanationOpen ? (
            <Text className="mt-1 font-sans text-xs leading-normal text-foreground-muted">
              {fullAccessOverrideExplanation(approval.fullAccessOverride, m)}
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
      <View className="gap-[8px]">
        {rows.map((row) => (
          <View key={row[0]!.decision} className="flex-row gap-[8px]">
            {row.map(({ decision, label, tone }) => (
              <Pressable
                key={decision}
                accessibilityRole="button"
                accessibilityState={{ disabled }}
                disabled={disabled}
                onPress={() =>
                  void submitApproval(submitting, approval.requestId, disabled, () =>
                    props.onRespond(approval.requestId, decision),
                  )
                }
                className={cn(
                  "min-h-[44px] flex-1 items-center justify-center rounded-xl border px-2 py-1.5 active:opacity-70",
                  tone === "primary"
                    ? "border-transparent bg-primary"
                    : tone === "danger"
                      ? "border-danger-border bg-danger"
                      : "border-foreground/15",
                  disabled && "opacity-50",
                )}
              >
                <Text
                  className={cn(
                    "text-center font-t3-medium text-sm",
                    tone === "primary"
                      ? "text-primary-foreground"
                      : tone === "danger"
                        ? "text-danger-foreground"
                        : "text-foreground",
                  )}
                >
                  {label}
                </Text>
              </Pressable>
            ))}
          </View>
        ))}
      </View>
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
  const gt = useGT();
  const box = useRef<ComponentRef<typeof ScrollView>>(null);
  return (
    <View className="flex-row items-start overflow-hidden rounded-xl border border-foreground/15 bg-[#0d1016]">
      <ScrollView
        ref={box}
        className="max-h-[160px] flex-1"
        contentContainerClassName="pl-[12px] py-[11px]"
        nestedScrollEnabled
        alwaysBounceVertical={false}
        onContentSizeChange={
          props.fromEnd ? () => box.current?.scrollToEnd({ animated: false }) : undefined
        }
      >
        <ApprovalTextParts parts={props.parts} />
      </ScrollView>
      <CopyTextButton
        accessibilityLabel={props.fromEnd ? gt`Copy ending` : gt`Copy details`}
        text={approvalSectionText(props.parts)}
        tintColor="#cbd5e1"
        copiedTintColor="#86efac"
        iconSize={16}
        buttonSize={40}
      />
    </View>
  );
}

function ApprovalTextParts(props: { readonly parts: ReadonlyArray<ApprovalTextPart> }) {
  return (
    <Text selectable className="font-mono text-xs leading-[19px] text-[#f1f5f9]">
      {props.parts.map((part, index) =>
        part.named ? (
          // Tinted only: a second font inside wrapped lines makes Android lay the text out shorter
          // than it draws, which cuts off its last lines.
          // oxlint-disable-next-line react/no-array-index-key -- parts never reorder and two may read alike
          <Text key={index} className="font-mono text-[#ffbd74]">
            {part.text}
          </Text>
        ) : (
          part.text
        ),
      )}
    </Text>
  );
}
