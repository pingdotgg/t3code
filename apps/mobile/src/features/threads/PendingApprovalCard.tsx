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
import { type ComponentRef, Fragment, useRef, useState } from "react";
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
    <View className="gap-[12px] rounded-[24px] border-continuous bg-grouped-card p-[16px] ios:border-[0.5px] ios:border-foreground/10">
      <View className="flex-row items-center gap-[10px]">
        <View className="size-[32px] items-center justify-center rounded-full bg-foreground/[0.07]">
          <SymbolView name={header.icon} size={17} tintColorClassName="accent-foreground" />
        </View>
        <View className="flex-1">
          <Text accessibilityRole="header" className="font-t3-semibold text-base text-foreground">
            {header.title}
          </Text>
          <Text className="text-xs text-foreground-muted">{header.caption}</Text>
        </View>
      </View>
      {pushHooks ? (
        <View className="gap-2 rounded-[16px] bg-input p-[12px]">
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
          <ApprovalTextScroll parts={detail.parts} command={approval.requestKind === "command"} />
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
        <View
          className={cn(
            "gap-1 rounded-xl px-3 py-2",
            warning ? "bg-warning-foreground/[0.06]" : "bg-foreground/[0.04]",
          )}
        >
          {approval.reason ? (
            <Text className="text-xs leading-normal text-foreground/80">{approval.reason}</Text>
          ) : null}
          {warning ? (
            <Text className="text-xs leading-normal text-warning-foreground">{warning}</Text>
          ) : null}
        </View>
      ) : null}
      {approval.fullAccessOverride ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: explanationOpen }}
          onPress={() => setExplanationOpen((open) => !open)}
        >
          <View className="min-h-[44px] flex-row items-center gap-2">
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
      <View className="gap-1">
        {rows.map((row) => (
          <View key={row[0]!.decision} className="flex-row justify-center gap-[10px]">
            {row.map(({ decision, label, tone }, index) => (
              <Fragment key={decision}>
                {index > 0 && row[0]?.tone === "secondary" && tone === "secondary" ? (
                  <View className="size-[3px] self-center rounded-full bg-dot-separator" />
                ) : null}
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ disabled }}
                  disabled={disabled}
                  onPress={() =>
                    void submitApproval(submitting, approval.requestId, disabled, () =>
                      props.onRespond(approval.requestId, decision),
                    )
                  }
                  className={cn(
                    "min-h-[44px] items-center justify-center rounded-full px-2 py-1.5 active:opacity-70 android:min-h-[48px]",
                    tone === "primary"
                      ? "flex-1 bg-prominent-action"
                      : tone === "danger"
                        ? "flex-1 bg-foreground/[0.08]"
                        : "shrink",
                    disabled && "opacity-50",
                  )}
                >
                  <Text
                    className={cn(
                      "text-center",
                      tone === "primary"
                        ? "font-t3-semibold text-sm text-prominent-action-foreground"
                        : tone === "danger"
                          ? "font-t3-medium text-sm text-foreground"
                          : "font-t3-medium text-xs text-foreground/70",
                    )}
                  >
                    {label}
                  </Text>
                </Pressable>
              </Fragment>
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
  readonly command?: boolean;
  readonly fromEnd?: boolean;
}) {
  const gt = useGT();
  const box = useRef<ComponentRef<typeof ScrollView>>(null);
  return (
    <View className="flex-row items-start overflow-hidden rounded-[16px] bg-input">
      <ScrollView
        ref={box}
        className="max-h-[160px] flex-1"
        contentContainerClassName="flex-row pl-[12px] py-[13px]"
        nestedScrollEnabled
        alwaysBounceVertical={false}
        onContentSizeChange={
          props.fromEnd ? () => box.current?.scrollToEnd({ animated: false }) : undefined
        }
      >
        {props.command ? (
          <Text className="font-mono text-xs leading-[19px] text-foreground-muted">{"$ "}</Text>
        ) : null}
        <ApprovalTextParts parts={props.parts} />
      </ScrollView>
      <CopyTextButton
        accessibilityLabel={props.fromEnd ? gt`Copy ending` : gt`Copy details`}
        text={approvalSectionText(props.parts)}
        tintColorClassName="accent-icon-muted"
        iconSize={16}
        buttonSize={44}
      />
    </View>
  );
}

function ApprovalTextParts(props: { readonly parts: ReadonlyArray<ApprovalTextPart> }) {
  return (
    <Text selectable className="flex-1 font-mono text-xs leading-[19px] text-foreground">
      {props.parts.map((part, index) =>
        part.named ? (
          // Tinted only: a second font inside wrapped lines makes Android lay the text out shorter
          // than it draws, which cuts off its last lines.
          // oxlint-disable-next-line react/no-array-index-key -- parts never reorder and two may read alike
          <Text key={index} className="font-mono text-warning-foreground">
            {part.text}
          </Text>
        ) : (
          part.text
        ),
      )}
    </Text>
  );
}
