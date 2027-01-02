import { SecuritySurface, useSecurityColors } from "../../components/ui/SecuritySurface";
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
  /** What to do about an approval nobody can answer any more. */
  readonly staleNote?: string | undefined;
  readonly respondingApprovalId: RuntimeRequestId | null;
  readonly onRespond: (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
  ) => Promise<unknown>;
}

export function PendingApprovalCard(props: PendingApprovalCardProps) {
  const gt = useGT();
  const colors = useSecurityColors();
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
    <SecuritySurface>
      <View className="flex-row items-center gap-[10px]">
        <View
          style={{ backgroundColor: colors.inputBackground }}
          className="size-[32px] items-center justify-center rounded-full"
        >
          <SymbolView name={header.icon} size={17} tintColor={colors.foreground} />
        </View>
        <View className="flex-1">
          <Text
            accessibilityRole="header"
            style={{ color: colors.foreground }}
            className="font-t3-semibold text-base"
          >
            {header.title}
          </Text>
          <Text style={{ color: colors.muted }} className="text-xs">
            {header.caption}
          </Text>
        </View>
      </View>
      {pushHooks ? (
        <View
          style={{ backgroundColor: colors.inputBackground }}
          className="gap-2 rounded-[16px] p-[12px]"
        >
          {pushHooksApprovalRows(pushHooks, m).map((row, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- rows never reorder and two hooks may read alike
            <View key={index} className="gap-0.5">
              <Text style={{ color: colors.muted }} className="font-sans text-xs">
                {row.label}
              </Text>
              <Text
                selectable
                style={{ color: colors.foreground }}
                className="font-sans text-sm leading-normal"
              >
                {row.name ? `${row.name}  ` : null}
                <Text style={{ color: colors.foreground }} className="font-mono text-sm">
                  {row.code}
                </Text>
              </Text>
            </View>
          ))}
        </View>
      ) : detail ? (
        <>
          <ApprovalTextScroll parts={detail.parts} command={approval.requestKind === "command"} />
          {detail.hiddenLength > 0 ? (
            <>
              <Text
                style={{ color: colors.warningForeground }}
                className="font-sans text-xs leading-normal"
              >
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
          className="gap-1 rounded-xl px-3 py-2"
          style={{ backgroundColor: colors.inputBackground }}
        >
          {approval.reason ? (
            <Text style={{ color: colors.foreground }} className="text-xs leading-normal">
              {approval.reason}
            </Text>
          ) : null}
          {warning ? (
            <Text style={{ color: colors.warningForeground }} className="text-xs leading-normal">
              {warning}
            </Text>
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
            <Text style={{ color: colors.muted }} className="flex-1 font-t3-medium text-xs">
              {m(FULL_ACCESS_OVERRIDE_QUESTION)}
            </Text>
            <SymbolView
              name={explanationOpen ? "chevron.up" : "chevron.down"}
              size={14}
              tintColor={colors.secondary}
            />
          </View>
          {explanationOpen ? (
            <Text style={{ color: colors.muted }} className="mt-1 font-sans text-xs leading-normal">
              {fullAccessOverrideExplanation(approval.fullAccessOverride, m)}
            </Text>
          ) : null}
        </Pressable>
      ) : null}
      {!canRespond ? (
        <Text style={{ color: colors.muted }} className="font-sans text-sm leading-5">
          {props.staleNote ??
            gt`The provider process for this request is no longer available. Interrupt or restart the run to continue.`}
        </Text>
      ) : null}
      <View className="gap-1">
        {rows.map((row) => (
          <View key={row[0]!.decision} className="flex-row justify-center gap-[10px]">
            {row.map(({ decision, label, tone }, index) => (
              <Fragment key={decision}>
                {index > 0 && row[0]?.tone === "secondary" && tone === "secondary" ? (
                  <View
                    style={{ backgroundColor: colors.border }}
                    className="size-[3px] self-center rounded-full"
                  />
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
                  style={{
                    backgroundColor:
                      tone === "primary" ? colors.prominentAction : colors.inputBackground,
                  }}
                  className={cn(
                    "min-h-[44px] items-center justify-center rounded-full px-2 py-1.5 active:opacity-70 android:min-h-[48px]",
                    tone === "secondary" ? "shrink" : "flex-1",
                    disabled && "opacity-50",
                  )}
                >
                  <Text
                    style={{
                      color:
                        tone === "primary"
                          ? colors.prominentActionForeground
                          : tone === "danger"
                            ? colors.danger
                            : colors.foreground,
                    }}
                    className={cn(
                      "text-center",
                      tone === "primary"
                        ? "font-t3-semibold text-sm"
                        : tone === "danger"
                          ? "font-t3-medium text-sm"
                          : "font-t3-medium text-xs",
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
        <Text style={{ color: colors.muted }} className="font-sans text-xs">
          <T>This connection cannot respond to approvals.</T>
        </Text>
      ) : null}
    </SecuritySurface>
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
  const colors = useSecurityColors();
  const box = useRef<ComponentRef<typeof ScrollView>>(null);
  return (
    <View
      style={{ backgroundColor: colors.inputBackground }}
      className="flex-row items-start overflow-hidden rounded-[16px]"
    >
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
          <Text style={{ color: colors.muted }} className="font-mono text-xs leading-[19px]">
            {"$ "}
          </Text>
        ) : null}
        <ApprovalTextParts parts={props.parts} />
      </ScrollView>
      <CopyTextButton
        accessibilityLabel={props.fromEnd ? gt`Copy ending` : gt`Copy details`}
        text={approvalSectionText(props.parts)}
        tintColor={colors.muted}
        iconSize={16}
        buttonSize={44}
      />
    </View>
  );
}

function ApprovalTextParts(props: { readonly parts: ReadonlyArray<ApprovalTextPart> }) {
  const colors = useSecurityColors();
  return (
    <Text
      selectable
      style={{ color: colors.foreground }}
      className="flex-1 font-mono text-xs leading-[19px]"
    >
      {props.parts.map((part, index) =>
        part.named ? (
          // Tinted only: a second font inside wrapped lines makes Android lay the text out shorter
          // than it draws, which cuts off its last lines.
          // oxlint-disable-next-line react/no-array-index-key -- parts never reorder and two may read alike
          <Text key={index} style={{ color: colors.warningForeground }} className="font-mono">
            {part.text}
          </Text>
        ) : (
          part.text
        ),
      )}
    </Text>
  );
}
