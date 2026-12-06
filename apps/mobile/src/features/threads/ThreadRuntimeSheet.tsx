import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type { EnvironmentId, RuntimeMode, ThreadId } from "@t3tools/contracts";
import * as Haptics from "expo-haptics";
import { useGT, useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { FitSheet } from "../../components/ui/FitSheet";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { cn } from "../../lib/cn";
import { buildModelOptions, serverConfigForCwd } from "../../lib/modelOptions";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { activeComposerDraftKey, useQueuedRunEdit } from "../../state/queued-run-edit";
import { useEnvironmentQuery } from "../../state/query";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import {
  updateComposerDraftSettings,
  useComposerDraftSettings,
} from "../../state/use-composer-drafts";
import { useSelectedThreadWorktree } from "../../state/use-selected-thread-worktree";
import { useThreadSelection } from "../../state/use-thread-selection";
import { useNewTaskFlow } from "./new-task-flow-provider";
import {
  compatibleRuntimeModeForChoices,
  runtimeModeChoicesForSupportedModes,
  withManagedRuntimeModeLimits,
  withProviderRuntimeModeLimits,
  type RuntimeModeChoice,
} from "./thread-settings-options";

type ExistingThreadRuntimeRouteParams = {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly draftKey?: string;
};

const RUNTIME_MODE_ICON: Record<RuntimeMode, AppSymbolName> = {
  "approval-required": { ios: "lock.shield", android: "lock" },
  "auto-accept-edits": "pencil",
  auto: "bolt.circle",
  "full-access": "exclamationmark.triangle",
};

export function RuntimeModeSelector(props: {
  readonly choices: ReadonlyArray<RuntimeModeChoice>;
  readonly selectedMode: RuntimeMode;
  readonly onSelect: (mode: RuntimeMode) => void;
}) {
  const gt = useGT();
  const m = useMessages();

  return (
    <View accessibilityRole="radiogroup" className="gap-2.5">
      {props.choices.map((choice) => {
        const selected = choice.mode === props.selectedMode;
        const disabled = choice.disabledReason !== undefined;
        const isFullAccess = choice.mode === "full-access";
        const isRecommended = choice.mode === "auto" && !disabled;
        const description = choice.disabledReason ?? m(choice.description);

        return (
          <Pressable
            key={choice.mode}
            accessibilityRole="radio"
            accessibilityLabel={m(choice.label)}
            accessibilityHint={description}
            accessibilityState={{ checked: selected, disabled }}
            disabled={disabled}
            onPress={() => {
              void Haptics.selectionAsync();
              props.onSelect(choice.mode);
            }}
            className={cn(
              "flex-row items-start gap-3.5 rounded-2xl border px-4 py-3.5",
              selected
                ? isFullAccess
                  ? "border-warning-border bg-warning"
                  : "border-focus bg-card"
                : "border-border-subtle bg-grouped-card",
              disabled ? "opacity-55" : "active:opacity-80",
            )}
          >
            <View
              className={cn(
                "mt-0.5 size-9 shrink-0 items-center justify-center rounded-xl",
                selected
                  ? isFullAccess
                    ? "bg-adaptive-amber-500-a25-400-a25"
                    : "bg-update"
                  : isFullAccess && !disabled
                    ? "bg-warning"
                    : "border border-border-subtle bg-card",
              )}
            >
              <SymbolView
                name={RUNTIME_MODE_ICON[choice.mode]}
                size={17}
                tintColorClassName={
                  disabled
                    ? "accent-icon-muted"
                    : isFullAccess
                      ? "accent-warning-foreground"
                      : selected
                        ? "accent-update-foreground"
                        : "accent-icon"
                }
                type="monochrome"
              />
            </View>

            <View className="min-w-0 flex-1 gap-1">
              <View className="flex-row flex-wrap items-center gap-2">
                <Text
                  className={cn(
                    "text-[15px] font-t3-medium",
                    disabled
                      ? "text-foreground-muted"
                      : selected && isFullAccess
                        ? "text-warning-foreground"
                        : "text-foreground",
                  )}
                >
                  {m(choice.label)}
                </Text>
                {isRecommended ? (
                  <View className="rounded-full bg-update px-2 py-0.5">
                    <Text className="text-[11px] font-t3-medium text-update-foreground">
                      {gt`Recommended`}
                    </Text>
                  </View>
                ) : null}
              </View>
              <Text
                className={cn(
                  "text-xs leading-[17px]",
                  disabled
                    ? "text-foreground-muted"
                    : selected && isFullAccess
                      ? "text-warning-foreground"
                      : "text-foreground-secondary",
                )}
              >
                {description}
              </Text>
            </View>

            <View className="mt-1.5 size-6 shrink-0 items-center justify-center">
              {selected ? (
                <SymbolView
                  name="checkmark.circle.fill"
                  size={20}
                  tintColorClassName={isFullAccess ? "accent-warning-foreground" : "accent-primary"}
                  type="monochrome"
                />
              ) : (
                <View className="size-[18px] rounded-full border-[1.5px] border-border" />
              )}
            </View>
          </Pressable>
        );
      })}
    </View>
  );
}

function ThreadRuntimeSheetShell(props: {
  readonly choices: ReadonlyArray<RuntimeModeChoice>;
  readonly selectedMode: RuntimeMode;
  readonly onSelect: (mode: RuntimeMode) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const title = gt({ context: "agent permission mode setting" })`Runtime`;

  return (
    <FitSheet
      header={<SheetHeader title={title} onClose={props.onClose} />}
      contentContainerClassName="gap-3 px-4 pt-2"
      showsVerticalScrollIndicator={false}
    >
      <Text className="px-1 text-xs leading-[17px] text-foreground-muted">
        {gt`Choose how much autonomy the agent has for file edits and terminal commands in this thread.`}
      </Text>
      <RuntimeModeSelector
        choices={props.choices}
        selectedMode={props.selectedMode}
        onSelect={(mode) => {
          props.onSelect(mode);
          props.onClose();
        }}
      />
    </FitSheet>
  );
}

export function ExistingThreadRuntimeRouteScreen({
  route,
}: StaticScreenProps<ExistingThreadRuntimeRouteParams>) {
  const navigation = useNavigation();
  const messages = useMessages();
  const { selectedThread, selectedEnvironmentRuntime } = useThreadSelection();
  const { selectedThreadCwd } = useSelectedThreadWorktree();
  const threadKey = scopedThreadKey(route.params.environmentId, route.params.threadId);
  const queuedRunEdit = useQueuedRunEdit(threadKey);
  const draftKey = activeComposerDraftKey(
    threadKey,
    route.params.draftKey ?? threadKey,
    queuedRunEdit,
  );
  const draftSettings = useComposerDraftSettings(draftKey);
  const threadDraftSettings = useComposerDraftSettings(threadKey);
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);

  const serverConfig = serverConfigForCwd(
    selectedEnvironmentRuntime?.serverConfig ?? null,
    selectedThreadCwd,
  );
  const modelSelection = draftSettings.modelSelection ?? selectedThread?.modelSelection ?? null;
  const currentModelOption =
    selectedThread && modelSelection
      ? (buildModelOptions(serverConfig, modelSelection, undefined, selectedThread.projectId).find(
          (option) =>
            option.selection.instanceId === modelSelection.instanceId &&
            option.selection.model === modelSelection.model,
        ) ?? null)
      : null;

  const runtimeModeLimits = useEnvironmentQuery(
    selectedThread && selectedThreadCwd && modelSelection
      ? serverEnvironment.providerRuntimeModeLimits({
          environmentId: selectedThread.environmentId,
          input: { instanceId: modelSelection.instanceId, cwd: selectedThreadCwd },
        })
      : null,
  ).data?.limits;

  if (!selectedThread) {
    return <View className="flex-1 bg-sheet" />;
  }

  const config = serverConfigs.get(selectedThread.environmentId) ?? serverConfig;
  const choices = withProviderRuntimeModeLimits(
    withManagedRuntimeModeLimits(
      runtimeModeChoicesForSupportedModes(currentModelOption?.supportedRuntimeModes),
      [config?.managedPolicy],
      messages,
    ),
    runtimeModeLimits,
    messages,
  );
  const runtimeMode = compatibleRuntimeModeForChoices(
    threadDraftSettings.runtimeMode ?? selectedThread.runtimeMode,
    choices,
  );

  return (
    <ThreadRuntimeSheetShell
      choices={choices}
      selectedMode={runtimeMode}
      onSelect={(nextMode) => updateComposerDraftSettings(threadKey, { runtimeMode: nextMode })}
      onClose={() => navigation.goBack()}
    />
  );
}

export function NewTaskRuntimeRouteScreen() {
  const navigation = useNavigation();
  const messages = useMessages();
  const flow = useNewTaskFlow();
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  const config = flow.selectedEnvironmentId
    ? (serverConfigs.get(flow.selectedEnvironmentId) ?? null)
    : null;

  const runtimeModeLimits = useEnvironmentQuery(
    flow.selectedEnvironmentId && flow.workspaceCwd && flow.selectedModel
      ? serverEnvironment.providerRuntimeModeLimits({
          environmentId: flow.selectedEnvironmentId,
          input: { instanceId: flow.selectedModel.instanceId, cwd: flow.workspaceCwd },
        })
      : null,
  ).data?.limits;

  const choices = withProviderRuntimeModeLimits(
    withManagedRuntimeModeLimits(
      runtimeModeChoicesForSupportedModes(flow.selectedModelOption?.supportedRuntimeModes),
      [config?.managedPolicy],
      messages,
    ),
    runtimeModeLimits,
    messages,
  );

  const runtimeMode = compatibleRuntimeModeForChoices(flow.runtimeMode, choices);

  return (
    <ThreadRuntimeSheetShell
      choices={choices}
      selectedMode={runtimeMode}
      onSelect={flow.setRuntimeMode}
      onClose={() => navigation.goBack()}
    />
  );
}
