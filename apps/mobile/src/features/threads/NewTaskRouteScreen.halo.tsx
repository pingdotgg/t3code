// Halo's project picker: environment chips, recency-ordered projects with a checkmark on the
// current choice, and a Done button. NewTaskRouteScreen.tsx keeps only thin hook-ups so the daily
// upstream sync merges cleanly.
import { useNavigation } from "@react-navigation/native";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { resolveEnvironmentMachineKind, type EnvironmentId } from "@t3tools/contracts";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { Platform, Pressable, View } from "react-native";

import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import type { ConnectedEnvironmentSummary } from "../../state/remote-runtime-types";
import type { useServerConfigs } from "../../state/entities";
import type { HomeProjectScope } from "../home/homeThreadList";
import { useNewTaskFlow } from "./new-task-flow-provider";
import {
  orderNewTaskProjectsByRecency,
  type OrderedNewTaskProjectItem,
} from "./newTaskProjectOrder";

export function NewTaskHeader(props: {
  readonly title: string;
  readonly subtitle: string | null;
  readonly onClose: () => void;
  readonly onConfirm: () => void;
}) {
  const gt = useGT();
  return (
    <AppBar
      title={props.title}
      subtitle={props.subtitle ?? undefined}
      hideBottomBorder
      onClose={props.onClose}
      confirm={{
        label: gt`Done`,
        onPress: props.onConfirm,
      }}
    />
  );
}

/** Scopes the picker to one connected environment and orders its projects by recent work. */
export function useNewTaskEnvironmentPicker(input: {
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly listScopes: ReadonlyArray<HomeProjectScope>;
  readonly connectedEnvironments: ReadonlyArray<ConnectedEnvironmentSummary>;
  readonly connectedEnvironmentIds: ReadonlySet<EnvironmentId>;
}) {
  const navigation = useNavigation();
  const { selectedProject, isScratchDraft, threads: threadShells } = useNewTaskFlow();
  const [chosenEnvironmentId, setChosenEnvironmentId] = useState<EnvironmentId | null>(null);
  const activeEnvironmentId =
    chosenEnvironmentId &&
    input.connectedEnvironments.some(
      (environment) => environment.environmentId === chosenEnvironmentId,
    )
      ? chosenEnvironmentId
      : (input.selectedEnvironmentId ?? input.connectedEnvironments[0]?.environmentId ?? null);
  const visibleProjects = orderNewTaskProjectsByRecency({
    scopes: input.listScopes,
    threads: threadShells ?? [],
    activeEnvironmentId,
    connectedEnvironmentIds: input.connectedEnvironmentIds,
  });
  const goBack = () => {
    if (navigation.canGoBack()) navigation.goBack();
    else navigation.getParent()?.goBack();
  };
  return {
    activeEnvironmentId,
    chooseEnvironment: setChosenEnvironmentId,
    visibleProjects,
    selectedProject,
    isScratchSelected:
      isScratchDraft === true &&
      (activeEnvironmentId === null || selectedProject?.environmentId === activeEnvironmentId),
    goBack,
    /** Done keeps the current choice, or switches to the chosen environment's first project. */
    confirm: (choice: {
      readonly hasReservedDestination: boolean;
      readonly canStartScratch: boolean;
      readonly chooseProject: (project: EnvironmentProject) => void;
      readonly startScratch: () => Promise<void>;
    }) => {
      if (choice.hasReservedDestination) {
        goBack();
        return;
      }
      if (activeEnvironmentId !== null && selectedProject?.environmentId !== activeEnvironmentId) {
        const firstProject = visibleProjects[0]?.target;
        if (firstProject) {
          choice.chooseProject(firstProject);
          return;
        }
        if (choice.canStartScratch) {
          void choice.startScratch();
          return;
        }
      }
      goBack();
    },
  };
}

/** Halo's list spacing: one gap on both platforms and a tighter iOS bottom inset. */
export function withNewTaskListInsets<Style extends object>(bottomInset: number, style: Style) {
  return {
    ...style,
    gap: 12,
    paddingBottom:
      Platform.OS === "ios" ? (bottomInset > 0 ? 12 : 16) : Math.max(bottomInset, 18) + 18,
    paddingTop: Platform.OS === "android" ? 12 : 8,
  };
}

export function NewTaskEnvironmentChips(props: {
  readonly connectedEnvironments: ReadonlyArray<ConnectedEnvironmentSummary>;
  readonly serverConfigs: ReturnType<typeof useServerConfigs>;
  readonly activeEnvironmentId: EnvironmentId | null;
  readonly onChooseEnvironment: (environmentId: EnvironmentId) => void;
}) {
  const gt = useGT();
  if (props.connectedEnvironments.length === 0) return null;
  return (
    <View className="flex-row flex-wrap items-center gap-2 pb-1">
      {props.connectedEnvironments.map((environment) => {
        const isSelectedEnv = props.activeEnvironmentId === environment.environmentId;
        const isConnectedEnv = environment.connectionState === "connected";
        const envLabel = environment.environmentLabel ?? gt`Environment`;
        const envServerConfig = props.serverConfigs.get(environment.environmentId);
        return (
          <Pressable
            key={String(environment.environmentId)}
            accessibilityRole="button"
            accessibilityLabel={envLabel}
            accessibilityState={{ selected: isSelectedEnv }}
            onPress={() => props.onChooseEnvironment(environment.environmentId)}
            className={cn(
              "flex-row items-center gap-2 rounded-full px-3.5 py-2 active:opacity-70",
              isSelectedEnv && "bg-grouped-card",
            )}
          >
            {isSelectedEnv ? (
              <View
                className={cn(
                  "size-1.5 rounded-full",
                  isConnectedEnv ? "bg-adaptive-emerald-600-400" : "bg-danger-foreground",
                )}
              />
            ) : null}
            <EnvironmentMachineSymbol
              kind={resolveEnvironmentMachineKind(
                envServerConfig?.environment ? envServerConfig : null,
              )}
              size={14}
              tintColorClassName={isSelectedEnv ? "accent-icon" : "accent-icon-muted"}
            />
            <Text
              className={cn(
                "text-sm",
                isSelectedEnv ? "font-t3-medium text-foreground" : "text-foreground-muted",
              )}
              numberOfLines={1}
            >
              {envLabel}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export function NewTaskProjectList(props: {
  readonly visibleProjects: ReadonlyArray<OrderedNewTaskProjectItem>;
  readonly selectedProject: EnvironmentProject | null | undefined;
  readonly offersScratch: boolean;
  readonly canStartScratch: boolean;
  readonly isScratchSelected: boolean;
  readonly canAddProject: boolean;
  readonly disabled: boolean;
  readonly onAddProject: () => void;
  readonly onStartScratch: () => void;
  readonly onChooseProject: (project: EnvironmentProject) => void;
}) {
  const gt = useGT();
  const { selectedProject, isScratchSelected } = props;
  const showScratchRow = props.offersScratch && props.visibleProjects.length > 0;
  const cardRadiusClass = Platform.OS === "android" ? "rounded-[28px]" : "rounded-[24px]";
  return (
    <View className="gap-2">
      <View className="flex-row items-center justify-between px-1">
        <Text className="text-[13px] font-t3-medium text-foreground-muted">
          <T>Projects</T>
        </Text>
        {props.canAddProject ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Add project`}
            hitSlop={8}
            onPress={props.onAddProject}
            className="items-center justify-center active:opacity-60"
          >
            <SymbolView
              name="plus"
              size={14}
              tintColorClassName="accent-icon-muted"
              type="monochrome"
            />
          </Pressable>
        ) : null}
      </View>
      <View
        collapsable={false}
        className={cn(
          "overflow-hidden border border-border-subtle bg-grouped-card",
          cardRadiusClass,
        )}
      >
        {showScratchRow ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`No project`}
            accessibilityState={{ selected: isScratchSelected }}
            disabled={!props.canStartScratch}
            onPress={props.onStartScratch}
            className={cn(
              "min-h-[52px] flex-row items-center gap-3.5 px-4 py-3.5 active:bg-subtle",
              !props.canStartScratch && "opacity-45",
            )}
          >
            <SymbolView name="doc" size={18} tintColorClassName="accent-icon" type="monochrome" />
            <Text className="min-w-0 flex-1 text-[15px] text-foreground" numberOfLines={1}>
              <T>No project</T>
            </Text>
            {isScratchSelected ? (
              <SymbolView
                name="checkmark"
                size={15}
                tintColorClassName="accent-icon"
                type="monochrome"
              />
            ) : null}
          </Pressable>
        ) : null}
        {props.visibleProjects.map((item, index) => {
          const isSelected =
            !isScratchSelected &&
            selectedProject?.environmentId === item.target.environmentId &&
            selectedProject?.id === item.target.id;
          return (
            <View
              key={item.key}
              className={cn((showScratchRow || index > 0) && "border-t border-border-subtle")}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={item.title}
                accessibilityState={{ selected: isSelected }}
                disabled={props.disabled}
                onPress={() => props.onChooseProject(item.target)}
                className="min-h-[52px] flex-row items-center gap-3.5 px-4 py-3.5 active:bg-subtle"
              >
                <SymbolView
                  name="folder"
                  size={18}
                  tintColorClassName="accent-icon"
                  type="monochrome"
                />
                <Text className="min-w-0 flex-1 text-[15px] text-foreground" numberOfLines={1}>
                  {item.title}
                </Text>
                {isSelected ? (
                  <SymbolView
                    name="checkmark"
                    size={15}
                    tintColorClassName="accent-icon"
                    type="monochrome"
                  />
                ) : null}
              </Pressable>
            </View>
          );
        })}
      </View>
    </View>
  );
}
