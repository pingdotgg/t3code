import { useAtomCommand } from "../../state/use-atom-command";
import { useAtomValue } from "@effect/atom-react";
import { formatTimeAgo } from "@t3tools/client-runtime/scheduled-task-pins";
import { memoryStarvationText } from "@t3tools/client-runtime/scheduled-task-run-condition";
import { useNavigation } from "@react-navigation/native";
import {
  detectedManualStepText,
  manualStepClassDetails,
  manualStepClassName,
  manualStepShownText,
  manualStepsFailureMessage,
  manualStepsCoverageText,
  detectedManualStepKey,
  type DetectedManualStepEntry,
  type ManualStepClass,
  type ManualStepsState,
  type MemoryStarvationEntry,
} from "@t3tools/client-runtime/state/manualSteps";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import { signInWalkEntries } from "@t3tools/client-runtime/state/manualStepsSignIn.logic";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ManualStep } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { memo, useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { RowPressable } from "../../components/ui/RowPressable";
import { useNowMinuteMs } from "../../lib/clock";
import { cn } from "../../lib/cn";
import { getFormattingLocale, t } from "../../lib/i18n";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { useThreadShell } from "../../state/entities";
import { useManualStepReview, useManualSteps } from "../../state/manualSteps";
import { openSettings } from "../settings/settings-navigation";
import { useOpenScheduledTasks } from "../layout/workspace/useOpenScheduledTasks";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import {
  THREAD_LIST_V2_ROW_DIVIDERS,
  getThreadListV2RowAppearance,
} from "./thread-list-v2-row-appearance";
import { ThreadListV2Section } from "./thread-list-v2-items";
import { useVisibleSecondClock } from "./use-visible-second-clock";
import { useThreadListRowContentClassName } from "./useThreadListRowDensity";

function UpdatedAgo(props: { readonly at: string }) {
  return formatTimeAgo(props.at, useVisibleSecondClock(true));
}

const ManualStepRow = memo(function ManualStepRow(props: {
  readonly step: ManualStep;
  readonly reviewEnvironmentId: EnvironmentId | null;
  readonly pane: "screen" | "sidebar";
  readonly onSelectThread: (thread: EnvironmentThreadShell) => void;
}) {
  const { step, onSelectThread } = props;
  const rowContentClassName = useThreadListRowContentClassName();
  // Only a chat on a machine this phone is connected to resolves.
  const chatShell = useThreadShell(step.chat ?? null);
  const navigation = useNavigation();
  // Asking here reviews every listed step, so its review is ready when it is opened.
  const review = useManualStepReview(step, props.reviewEnvironmentId).state;
  const agentCanDo = review?.status === "ready" && !review.review.needsPerson;
  const text = manualStepShownText(step, review);
  const theme = useUniwindTheme();
  const sidebarPane = props.pane === "sidebar";
  const appearance = getThreadListV2RowAppearance(theme, sidebarPane, false);
  const money = step.kind === "needs-you";
  const content = (
    <>
      <View className="flex-row items-center gap-1.5">
        <SymbolView
          name={money ? "dollarsign.circle" : "hand.raised"}
          size={14}
          tintColorClassName={
            money ? "accent-warning-foreground" : appearance.mutedIconTintClassName
          }
          type="monochrome"
        />
        <Text
          className={cn("flex-1 text-base font-t3-medium", appearance.foregroundClassName)}
          numberOfLines={1}
        >
          {text.step}
        </Text>
        {agentCanDo ? (
          <SymbolView
            name="bot"
            size={14}
            tintColorClassName={appearance.mutedIconTintClassName}
            type="monochrome"
            accessibilityLabel={t("An agent can do this.")}
          />
        ) : null}
        <Text className={cn("text-xs tabular-nums", appearance.mutedForegroundClassName)}>
          <UpdatedAgo at={step.updatedAt} />
        </Text>
      </View>
      <View className="mt-1 flex-row items-center gap-2">
        {money ? (
          <Text className="text-xs font-t3-medium text-warning-foreground">{t("Money")}</Text>
        ) : null}
        <Text
          className={cn("flex-1 text-xs", appearance.mutedForegroundClassName)}
          numberOfLines={1}
        >
          {text.title}
        </Text>
        {chatShell ? (
          <Pressable
            accessibilityRole="button"
            hitSlop={8}
            onPress={() => onSelectThread(chatShell)}
          >
            <Text className="text-xs font-t3-medium text-primary">{t("Open chat")}</Text>
          </Pressable>
        ) : null}
        <Text
          className={cn("max-w-[40%] shrink-0 text-xs", appearance.mutedForegroundClassName)}
          numberOfLines={1}
        >
          {step.machine}
        </Text>
      </View>
    </>
  );
  return (
    <View style={appearance.swipeContainerStyle}>
      <RowPressable
        accessibilityRole="link"
        accessibilityLabel={[
          money ? t("Money decision") : null,
          agentCanDo ? t("An agent can do this.") : null,
          text.step,
          text.title,
          step.machine,
        ]
          .filter(Boolean)
          .join(", ")}
        accessibilityHint={t("Opens the step and its review.")}
        className={appearance.className}
        interactionClassName={appearance.interactionClassName}
        interactionOpacity={appearance.interactionOpacity}
        accessibilityActions={chatShell ? [{ name: "openChat", label: t("Open chat") }] : undefined}
        onAccessibilityAction={(event) => {
          if (chatShell && event.nativeEvent.actionName === "openChat") onSelectThread(chatShell);
        }}
        onPress={() => navigation.navigate("ManualStep", { threadId: step.threadId })}
        style={appearance.cardStyle}
      >
        {sidebarPane ? (
          content
        ) : (
          <View>
            <View className={rowContentClassName}>{content}</View>
            {THREAD_LIST_V2_ROW_DIVIDERS ? <View className="ml-5 h-px bg-border-subtle" /> : null}
          </View>
        )}
      </RowPressable>
    </View>
  );
});

const formatLoginDate = (iso: string) =>
  new Intl.DateTimeFormat(getFormattingLocale(), { dateStyle: "medium" }).format(new Date(iso));

/** A sign-in this machine's server noticed; it opens the settings page that holds the fix. */
const DetectedStepRow = memo(function DetectedStepRow(props: {
  readonly entry: DetectedManualStepEntry;
  readonly pane: "screen" | "sidebar";
}) {
  const { entry } = props;
  const rowContentClassName = useThreadListRowContentClassName();
  const navigation = useNavigation();
  const theme = useUniwindTheme();
  const sidebarPane = props.pane === "sidebar";
  const appearance = getThreadListV2RowAppearance(theme, sidebarPane, false);
  const text = detectedManualStepText(entry.step, {
    driverLabel: providerClients.get(entry.step.driver)?.label ?? entry.step.driver,
    formatDate: formatLoginDate,
  });
  const lapsed = entry.step.kind === "login-expired";
  const content = (
    <>
      <View className="flex-row items-center gap-1.5">
        <SymbolView
          name={{ ios: "key", android: "lock" }}
          size={14}
          tintColorClassName={lapsed ? "accent-danger-foreground" : "accent-warning-foreground"}
          type="monochrome"
        />
        <Text
          className={cn("flex-1 text-base font-t3-medium", appearance.foregroundClassName)}
          numberOfLines={1}
        >
          {text.step}
        </Text>
        <Text className="text-xs font-t3-medium text-primary">{t("Sign in")}</Text>
      </View>
      <View className="mt-1 flex-row items-center gap-2">
        <Text
          className={cn(
            "flex-1 text-xs",
            lapsed ? "font-t3-medium text-danger-foreground" : appearance.mutedForegroundClassName,
          )}
          numberOfLines={1}
        >
          {text.detail}
        </Text>
        <Text
          className={cn("max-w-[40%] shrink-0 text-xs", appearance.mutedForegroundClassName)}
          numberOfLines={1}
        >
          {entry.step.machine}
        </Text>
      </View>
    </>
  );
  return (
    <View style={appearance.swipeContainerStyle}>
      <RowPressable
        accessibilityRole="button"
        accessibilityLabel={[text.step, text.detail, entry.step.machine].join(", ")}
        accessibilityHint={
          entry.step.kind === "mcp-needs-auth"
            ? t("Opens Capabilities, where the MCP server signs in.")
            : entry.step.kind === "connected-app-cap"
              ? t("Opens Providers, where the account's sign-in can be switched.")
              : t("Opens Providers, where the account signs in.")
        }
        className={appearance.className}
        interactionClassName={appearance.interactionClassName}
        interactionOpacity={appearance.interactionOpacity}
        onPress={() =>
          entry.step.kind === "mcp-needs-auth"
            ? openSettings(navigation, "SettingsCapabilities", {
                environmentId: entry.environmentId,
                instanceId: entry.step.instanceId,
                ...(entry.step.serverName !== undefined ? { server: entry.step.serverName } : {}),
              })
            : entry.step.kind === "connected-app-cap"
              ? openSettings(navigation, "SettingsProviderAccounts", {
                  environmentId: entry.environmentId,
                  instanceId: entry.step.instanceId,
                })
              : openSettings(navigation, "SettingsProviderAccounts")
        }
        style={appearance.cardStyle}
      >
        {sidebarPane ? (
          content
        ) : (
          <View>
            <View className={rowContentClassName}>{content}</View>
            {THREAD_LIST_V2_ROW_DIVIDERS ? <View className="ml-5 h-px bg-border-subtle" /> : null}
          </View>
        )}
      </RowPressable>
    </View>
  );
});

const formatSkipTime = (iso: string) =>
  new Intl.DateTimeFormat(getFormattingLocale(), { dateStyle: "short", timeStyle: "short" }).format(
    new Date(iso),
  );

/** A machine whose memory has refused every scheduled run for an hour; it opens scheduled tasks. */
const MemoryStarvationRow = memo(function MemoryStarvationRow(props: {
  readonly starvation: MemoryStarvationEntry;
  readonly pane: "screen" | "sidebar";
}) {
  const { starvation } = props;
  const rowContentClassName = useThreadListRowContentClassName();
  const openScheduledTasks = useOpenScheduledTasks();
  const theme = useUniwindTheme();
  const sidebarPane = props.pane === "sidebar";
  const appearance = getThreadListV2RowAppearance(theme, sidebarPane, false);
  const title = t("Scheduled runs skipped for memory");
  const detail = memoryStarvationText(starvation, formatSkipTime);
  const content = (
    <>
      <View className="flex-row items-center gap-1.5">
        <SymbolView
          name="memorychip"
          size={14}
          tintColorClassName="accent-warning-foreground"
          type="monochrome"
        />
        <Text
          className={cn("flex-1 text-base font-t3-medium", appearance.foregroundClassName)}
          numberOfLines={1}
        >
          {title}
        </Text>
      </View>
      <View className="mt-1 flex-row items-start gap-2">
        <Text
          className={cn("flex-1 text-xs", appearance.mutedForegroundClassName)}
          numberOfLines={3}
        >
          {detail}
        </Text>
        <Text
          className={cn("max-w-[40%] shrink-0 text-xs", appearance.mutedForegroundClassName)}
          numberOfLines={1}
        >
          {starvation.machine}
        </Text>
      </View>
    </>
  );
  return (
    <View style={appearance.swipeContainerStyle}>
      <RowPressable
        accessibilityRole="button"
        accessibilityLabel={[title, detail, starvation.machine].join(", ")}
        accessibilityHint={t("Opens scheduled tasks.")}
        className={appearance.className}
        interactionClassName={appearance.interactionClassName}
        interactionOpacity={appearance.interactionOpacity}
        onPress={openScheduledTasks}
        style={appearance.cardStyle}
      >
        {sidebarPane ? (
          content
        ) : (
          <View>
            <View className={rowContentClassName}>{content}</View>
            {THREAD_LIST_V2_ROW_DIVIDERS ? <View className="ml-5 h-px bg-border-subtle" /> : null}
          </View>
        )}
      </RowPressable>
    </View>
  );
});

/** A machine with several sign-ins to do gets one place to walk through all of them. */
const SignInAllRow = memo(function SignInAllRow(props: {
  readonly machine: string;
  readonly count: number;
  readonly pane: "screen" | "sidebar";
}) {
  const rowContentClassName = useThreadListRowContentClassName();
  const navigation = useNavigation();
  const theme = useUniwindTheme();
  const sidebarPane = props.pane === "sidebar";
  const appearance = getThreadListV2RowAppearance(theme, sidebarPane, false);
  const label = t("Sign in to all ({count})", { count: props.count });
  const content = (
    <View className="flex-row items-center gap-1.5">
      <SymbolView
        name={{ ios: "key", android: "lock" }}
        size={14}
        tintColorClassName={appearance.mutedIconTintClassName}
        type="monochrome"
      />
      <Text
        className={cn("flex-1 text-base font-t3-medium", appearance.foregroundClassName)}
        numberOfLines={1}
      >
        {label}
      </Text>
      <Text
        className={cn("max-w-[40%] shrink-0 text-xs", appearance.mutedForegroundClassName)}
        numberOfLines={1}
      >
        {props.machine}
      </Text>
    </View>
  );
  return (
    <View style={appearance.swipeContainerStyle}>
      <RowPressable
        accessibilityRole="button"
        accessibilityLabel={[label, props.machine].join(", ")}
        accessibilityHint={t("Walks through every sign-in on this machine, one after another.")}
        className={appearance.className}
        interactionClassName={appearance.interactionClassName}
        interactionOpacity={appearance.interactionOpacity}
        onPress={() => openSettings(navigation, "SettingsSignInAll", { machine: props.machine })}
        style={appearance.cardStyle}
      >
        {sidebarPane ? (
          content
        ) : (
          <View>
            <View className={rowContentClassName}>{content}</View>
            {THREAD_LIST_V2_ROW_DIVIDERS ? <View className="ml-5 h-px bg-border-subtle" /> : null}
          </View>
        )}
      </RowPressable>
    </View>
  );
});

function SameCauseHeading(props: { readonly pane: "screen" | "sidebar" }) {
  const theme = useUniwindTheme();
  const sidebarPane = props.pane === "sidebar";
  const appearance = getThreadListV2RowAppearance(theme, sidebarPane, false);
  return (
    <Text
      accessibilityRole="header"
      className={cn(
        "pb-1 pt-2 text-xs font-t3-medium",
        sidebarPane ? "px-3" : "px-5",
        appearance.mutedForegroundClassName,
      )}
    >
      {t("Same cause")}
    </Text>
  );
}

/** Steps that share a root cause: one row that unfolds into its steps. */
function ManualStepClassRows(props: {
  readonly entry: ManualStepClass;
  readonly reviewEnvironmentId: EnvironmentId | null;
  readonly pane: "screen" | "sidebar";
  readonly onSelectThread: (thread: EnvironmentThreadShell) => void;
}) {
  const { entry } = props;
  const [expanded, setExpanded] = useState(false);
  const rowContentClassName = useThreadListRowContentClassName();
  const theme = useUniwindTheme();
  const sidebarPane = props.pane === "sidebar";
  const appearance = getThreadListV2RowAppearance(theme, sidebarPane, false);
  const money = entry.kind === "needs-you";
  const name = manualStepClassName(entry.classKey);
  const details = manualStepClassDetails(entry);
  const content = (
    <>
      <View className="flex-row items-center gap-1.5">
        <SymbolView
          name={money ? "dollarsign.circle" : "hand.raised"}
          size={14}
          tintColorClassName={
            money ? "accent-warning-foreground" : appearance.mutedIconTintClassName
          }
          type="monochrome"
        />
        <Text
          className={cn("flex-1 text-base font-t3-medium", appearance.foregroundClassName)}
          numberOfLines={1}
        >
          {name}
        </Text>
        <SymbolView
          name={expanded ? "chevron.down" : "chevron.right"}
          size={12}
          tintColorClassName={appearance.mutedIconTintClassName}
          type="monochrome"
        />
      </View>
      <Text className={cn("mt-1 text-xs", appearance.mutedForegroundClassName)} numberOfLines={2}>
        {details.join(" · ")}
      </Text>
    </>
  );
  return (
    <>
      <View style={appearance.swipeContainerStyle}>
        <RowPressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          accessibilityLabel={[name, ...details].join(", ")}
          accessibilityHint={
            expanded ? t("Folds the steps of this cause.") : t("Shows the steps of this cause.")
          }
          className={appearance.className}
          interactionClassName={appearance.interactionClassName}
          interactionOpacity={appearance.interactionOpacity}
          onPress={() => setExpanded((current) => !current)}
          style={appearance.cardStyle}
        >
          {sidebarPane ? (
            content
          ) : (
            <View>
              <View className={rowContentClassName}>{content}</View>
              {THREAD_LIST_V2_ROW_DIVIDERS ? <View className="ml-5 h-px bg-border-subtle" /> : null}
            </View>
          )}
        </RowPressable>
      </View>
      {expanded
        ? entry.steps.map((step) => (
            <ManualStepRow
              key={step.threadId}
              step={step}
              reviewEnvironmentId={props.reviewEnvironmentId}
              pane={props.pane}
              onSelectThread={props.onSelectThread}
            />
          ))
        : null}
    </>
  );
}

function useManualStepsExpanded() {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const loaded = AsyncResult.isSuccess(preferences);
  const expanded = !loaded || preferences.value.threadListManualStepsExpanded !== false;
  const toggle = () => {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => ({
        threadListManualStepsExpanded: current.threadListManualStepsExpanded === false,
      }),
    });
  };
  return { expanded, toggle };
}

function shown(state: ManualStepsState | null): state is ManualStepsState {
  if (state === null) return false;
  if ((state.memoryStarvations?.length ?? 0) > 0) return true;
  return state.view.status === "listed" && state.view.count > 0;
}

/**
 * Above the thread list: the sign-ins each machine notices itself, machines whose memory refuses
 * every scheduled run, then the steps only the user can do from every machine's ThreadPage list. Hidden with nothing to do; it never alerts.
 */
export function ThreadListManualSteps(props: {
  readonly pane: "screen" | "sidebar";
  readonly onSelectThread: (thread: EnvironmentThreadShell) => void;
}) {
  const { state, refresh } = useManualSteps();
  const { expanded, toggle } = useManualStepsExpanded();
  const nowMs = useNowMinuteMs();
  if (!shown(state)) return null;
  const starvations = state.memoryStarvations ?? [];
  const count = (state.view.status === "listed" ? state.view.count : 0) + starvations.length;
  const reviewEnvironmentId =
    state.view.status === "listed" ? state.view.reviewEnvironmentId : null;
  const label = t("Manual steps");
  return (
    <View className={cn(props.pane === "sidebar" && "pb-2")}>
      <ThreadListV2Section
        label={expanded || count === 0 ? label : t("{label} ({count})", { label, count })}
        pane={props.pane}
        disclosure={{
          expanded,
          onToggle: toggle,
          accessibilityLabel: t("Manual steps ({count})", { count }),
          accessibilityHint: expanded
            ? t("Collapses the manual steps.")
            : t("Expands the manual steps."),
        }}
      />
      {expanded && state.view.status === "listed" && state.view.coverage.total > 0 ? (
        <View className={props.pane === "sidebar" ? "px-3 py-2" : "px-5 py-2"}>
          <Text className="text-xs text-muted-foreground">
            {manualStepsCoverageText(state.view.coverage, nowMs)}
          </Text>
          {state.view.readFailures.map(({ environmentId, machine, reason }) => (
            <Pressable
              key={environmentId}
              accessibilityRole="button"
              accessibilityHint={t("Reads ThreadPage again.")}
              className="py-2"
              onPress={refresh}
            >
              <Text className="text-sm text-destructive-foreground">
                {machine} · {manualStepsFailureMessage(reason)}
              </Text>
              <Text className="mt-1 text-sm font-t3-medium text-primary">{t("Retry")}</Text>
            </Pressable>
          ))}
        </View>
      ) : null}
      {expanded
        ? starvations.map((starvation) => (
            <MemoryStarvationRow
              key={`memory-starved:${starvation.environmentId}`}
              starvation={starvation}
              pane={props.pane}
            />
          ))
        : null}
      {expanded && state.view.status === "listed" && state.view.classes.length > 0 ? (
        <SameCauseHeading pane={props.pane} />
      ) : null}
      {expanded && state.view.status === "listed"
        ? state.view.classes.map((entry) => (
            <ManualStepClassRows
              key={`class:${entry.classKey}`}
              entry={entry}
              reviewEnvironmentId={reviewEnvironmentId}
              pane={props.pane}
              onSelectThread={props.onSelectThread}
            />
          ))
        : null}
      {expanded && state.view.status === "listed"
        ? state.view.groups.flatMap((group) => [
            ...(signInWalkEntries(group.detected).length >= 2
              ? [
                  <SignInAllRow
                    key={`sign-in-all:${group.machine}`}
                    machine={group.machine}
                    count={signInWalkEntries(group.detected).length}
                    pane={props.pane}
                  />,
                ]
              : []),
            ...group.detected.map((entry) => (
              <DetectedStepRow key={detectedManualStepKey(entry)} entry={entry} pane={props.pane} />
            )),
            ...group.steps.map((step) => (
              <ManualStepRow
                key={step.threadId}
                step={step}
                reviewEnvironmentId={reviewEnvironmentId}
                pane={props.pane}
                onSelectThread={props.onSelectThread}
              />
            )),
          ])
        : null}
    </View>
  );
}
