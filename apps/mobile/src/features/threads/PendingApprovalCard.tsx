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
  isPrimaryApprovalOption,
  PROJECT_APPROVAL_LABEL,
  PUSH_HOOKS_APPROVAL_QUESTION,
  pushHooksApprovalRows,
} from "@t3tools/client-runtime/state/thread-requests";
import { T, useGT, useMessages, plural, part as gtPart } from "gt-react-native";
import { type ComponentRef, useRef, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { cn } from "../../lib/cn";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import type { PendingApproval } from "@t3tools/client-runtime/work-log/thread-feed";
import { useEnvironmentScope } from "../../state/session";

export interface PendingApprovalCardProps {
  readonly environmentId: EnvironmentId;
  readonly canOperateThread: boolean;
  readonly approval: PendingApproval;
  readonly respondingApprovalId: RuntimeRequestId | null;
  readonly onRespond: (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
  ) => Promise<unknown>;
  /**
   * For a card in a height-limited list: the card has a height limit of its own, the request and
   * the warning scroll inside it, and the answers stay below them, with decline and approve side
   * by side and the other answers in a menu.
   */
  readonly pinsAnswers?: boolean;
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
  const warning = options.find((option) => option.warning)?.warning;
  const canRespond = props.approval.responseCapability === "live";
  const disabled =
    !canRespond ||
    props.respondingApprovalId === props.approval.requestId ||
    !props.canOperateThread;
  const shownOptions = options
    .filter((option) => option.scope !== "project" || canRememberApproval)
    .map((option) => ({
      ...option,
      label: option.scope === "project" ? m(PROJECT_APPROVAL_LABEL) : option.label,
    }));
  const respond = (decision: ProviderApprovalDecision) =>
    void props.onRespond(props.approval.requestId, decision);
  const [explanationOpen, setExplanationOpen] = useState(false);
  // T3 Code's own question reads as the app asking: a plain sentence, then what it names.
  const { pushHooks } = props.approval;
  const detail =
    !pushHooks && props.approval.detail ? approvalTextParts(props.approval.detail) : null;
  const request = (
    <>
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
          {props.pinsAnswers && detail.hiddenLength === 0 ? (
            // The card's own scroller shows the whole text; a box inside it would be a second one.
            <ApprovalTextParts parts={detail.parts} />
          ) : (
            <ApprovalTextScroll parts={detail.parts} />
          )}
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
    </>
  );
  const answerButton = (option: ProviderApprovalOption) => (
    <Button
      key={option.decision}
      label={option.label}
      tone={
        option.decision === "accept"
          ? "primary"
          : option.decision === "decline"
            ? "danger"
            : "secondary"
      }
      disabled={disabled}
      onPress={() => respond(option.decision)}
      fullWidth
    />
  );
  const menuOptions = shownOptions.filter((option) => !isPrimaryApprovalOption(option));
  const menuTrigger = (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className={cn(
        "size-[44px] items-center justify-center rounded-full bg-secondary android:size-[48px]",
        disabled && "opacity-50",
      )}
    >
      <SymbolView
        name="ellipsis"
        size={18}
        tintColorClassName="accent-secondary-foreground"
        type="monochrome"
      />
    </View>
  );
  return (
    <View
      className={cn(
        "gap-2.5 rounded-[20px] border border-border bg-card-alt p-4",
        props.pinsAnswers && "max-h-[200px]",
      )}
    >
      {props.pinsAnswers ? (
        <ScrollView
          className="shrink grow-0"
          contentContainerClassName="gap-2.5"
          keyboardShouldPersistTaps="handled"
          nestedScrollEnabled
          alwaysBounceVertical={false}
        >
          {request}
        </ScrollView>
      ) : (
        request
      )}
      {props.pinsAnswers ? (
        <View className="flex-row items-center gap-2">
          {shownOptions.filter(isPrimaryApprovalOption).map((option) => (
            <View key={option.decision} className="min-w-0 flex-1">
              {answerButton(option)}
            </View>
          ))}
          {menuOptions.length === 0 ? null : disabled ? (
            menuTrigger
          ) : (
            <Menu
              accessible
              accessibilityLabel={gt`More approval options`}
              accessibilityRole="button"
              actions={menuOptions.map((option) => ({
                id: option.decision,
                title: option.label,
                // The warning may be scrolled out of view above; the answer it is about repeats it.
                ...(option.warning ? { subtitle: option.warning } : {}),
              }))}
              onPressAction={({ nativeEvent }) => {
                const chosen = menuOptions.find((option) => option.decision === nativeEvent.event);
                if (chosen) respond(chosen.decision);
              }}
            >
              {menuTrigger}
            </Menu>
          )}
        </View>
      ) : (
        <View className="gap-2">{shownOptions.map(answerButton)}</View>
      )}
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
