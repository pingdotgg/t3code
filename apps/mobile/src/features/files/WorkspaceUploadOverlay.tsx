import {
  formatWorkspaceUploadBytes,
  type WorkspaceUploadBatchSnapshot,
  type WorkspaceUploadConflictPrompt,
  type WorkspaceUploadConflictResolution,
} from "@t3tools/client-runtime/state/workspace-uploads";
import { T, useGT, useMessages, Var } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppBar, type AppBarMenu } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { IconButton } from "../../components/ui/IconButton";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListSection } from "../../components/ui/ListSection";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { Progress } from "../../components/ui/Progress";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import {
  useAdaptiveWorkspaceLayout,
  useWorkspacePaneState,
} from "../layout/AdaptiveWorkspaceLayout";
import type { MobileWorkspaceUploadSource } from "./useMobileWorkspaceUpload";

export function FileHeader(props: {
  readonly title: string;
  readonly subtitle: string;
  readonly activeMode: string;
  readonly fileInspectorSupported: boolean;
  readonly onBack: () => void;
  readonly onReturnToThread: () => void;
  readonly actions: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly icon: string;
    readonly inline: boolean;
    readonly onPress: () => unknown;
  }>;
}) {
  const { toggleAuxiliaryPane } = useAdaptiveWorkspaceLayout();
  const gt = useGT();
  const { panes } = useWorkspacePaneState();
  const modes = props.actions.filter(({ inline }) => inline);
  return (
    <AppBar
      title={props.title}
      subtitle={props.subtitle}
      onBack={props.onBack}
      hideBottomBorder
      backInSplitView={
        props.fileInspectorSupported
          ? {
              accessibilityLabel: gt("Return to chat"),
              icon: "chevron.left",
              onPress: props.onReturnToThread,
            }
          : undefined
      }
      actions={
        props.fileInspectorSupported
          ? [
              {
                accessibilityLabel: panes.auxiliaryPaneVisible
                  ? gt("Hide file navigator")
                  : gt("Show file navigator"),
                icon: "sidebar.right",
                selected: panes.auxiliaryPaneVisible,
                onPress: toggleAuxiliaryPane,
              },
            ]
          : undefined
      }
      menus={[
        {
          title: gt("File actions"),
          icon: "ellipsis",
          separateBackground: false,
          items: [
            ...(modes.length > 0
              ? [
                  {
                    id: "modes",
                    inline: true,
                    items: modes.map((action) => ({
                      ...action,
                      selected: action.id === props.activeMode,
                    })),
                  },
                ]
              : []),
            ...props.actions.filter(({ inline }) => !inline),
          ],
        },
      ]}
    />
  );
}

export function FilesUnavailable(props: {
  readonly title?: string;
  readonly detail?: string;
  readonly onBack: () => void;
}) {
  const gt = useGT();
  return (
    <View className="flex-1 bg-sheet">
      <AppBar
        title={gt("Files", { $context: "screen title, workspace files" })}
        onBack={props.onBack}
        onBackToList={props.onBack}
        hideBottomBorder
      />
      <ScreenContent>
        <View className="flex-1 items-center justify-center px-6">
          <EmptyState
            title={props.title ?? gt("Files unavailable")}
            detail={props.detail ?? gt("This thread does not have an active workspace path.")}
          />
        </View>
      </ScreenContent>
    </View>
  );
}

export interface DirectoryUploadActions {
  readonly chooseFiles: (targetDirectory: string) => void;
  readonly choosePhotos: (targetDirectory: string) => void;
}

export function buildWorkspaceUploadMenu(
  gt: ReturnType<typeof useGT>,
  actions: DirectoryUploadActions,
): AppBarMenu {
  return {
    title: gt("Upload", { $context: "verb, uploads files to the workspace" }),
    icon: "tray.and.arrow.up",
    items: [
      {
        id: "choose-files",
        title: gt("Choose files"),
        icon: "doc",
        onPress: () => actions.chooseFiles(""),
      },
      {
        id: "choose-photos",
        title: gt("Choose from Photos"),
        icon: "photo",
        onPress: () => actions.choosePhotos(""),
      },
    ],
  };
}

export function FilesBrowserHeader(props: {
  readonly projectName: string;
  readonly searchQuery: string;
  readonly onSearchQueryChange: (query: string) => void;
  readonly onRefresh: () => void;
  readonly onBack?: () => void;
  readonly uploadActions?: DirectoryUploadActions;
}) {
  const gt = useGT();
  return (
    <AppBar
      title={gt("Files", { $context: "screen title, workspace files" })}
      subtitle={props.projectName}
      onBack={props.onBack}
      hideBottomBorder={props.onBack !== undefined}
      matchSearchSurface={props.onBack !== undefined}
      search={{
        value: props.searchQuery,
        onChangeText: props.onSearchQueryChange,
        placeholder: gt("Search files"),
        closeAccessibilityLabel: gt("Close file search"),
        clearAccessibilityLabel: gt("Clear file search"),
      }}
      refresh={{ accessibilityLabel: gt("Refresh files"), onPress: props.onRefresh }}
      menus={props.uploadActions ? [buildWorkspaceUploadMenu(gt, props.uploadActions)] : undefined}
    />
  );
}

export function MobileUploadProgressBanner(props: {
  readonly batch: WorkspaceUploadBatchSnapshot<MobileWorkspaceUploadSource>;
  readonly onCancel: () => void;
  readonly onRetry: () => void;
  readonly onDismiss: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { batch } = props;
  if (batch.status === "completed" && batch.failedFiles === 0) {
    return null;
  }
  const isActive = batch.status === "uploading" || batch.status === "conflict";
  const uploadedLabel = formatWorkspaceUploadBytes(batch.uploadedBytes, messages);
  const totalLabel = formatWorkspaceUploadBytes(batch.totalBytes, messages);

  return (
    <View className="mx-3 mb-2 gap-2 rounded-2xl bg-subtle px-3.5 py-3">
      <View className="flex-row items-center justify-between gap-2">
        <Text className="min-w-0 flex-1 text-xs font-t3-semibold text-foreground" numberOfLines={1}>
          {isActive
            ? gt("Uploading {completed}/{total} files ({uploaded} / {totalSize})", {
                completed: batch.completedFiles,
                total: batch.totalFiles,
                uploaded: uploadedLabel,
                totalSize: totalLabel,
              })
            : batch.status === "cancelled"
              ? gt("Upload cancelled ({completed}/{total} completed)", {
                  completed: batch.completedFiles,
                  total: batch.totalFiles,
                })
              : gt("{failed} of {total} uploads failed", {
                  failed: batch.failedFiles,
                  total: batch.totalFiles,
                })}
        </Text>
        <View className="flex-row items-center gap-1.5">
          {isActive ? (
            <Button label={gt("Cancel")} tone="secondary" size="compact" onPress={props.onCancel} />
          ) : (
            <>
              {batch.failedFiles > 0 ? (
                <Button
                  label={gt("Retry")}
                  tone="secondary"
                  size="compact"
                  onPress={props.onRetry}
                />
              ) : null}
              <IconButton
                accessibilityLabel={gt("Dismiss upload status")}
                icon="xmark"
                onPress={props.onDismiss}
              />
            </>
          )}
        </View>
      </View>
      {isActive ? (
        <Progress value={batch.progressFraction} label={gt("Upload progress")} />
      ) : batch.firstError ? (
        <Text className="text-xs text-danger-foreground" numberOfLines={2}>
          {batch.firstError}
        </Text>
      ) : null}
    </View>
  );
}

function ConflictSheetBody(props: {
  readonly conflict: WorkspaceUploadConflictPrompt;
  readonly onResolve: (resolution: WorkspaceUploadConflictResolution) => void;
}) {
  const gt = useGT();
  const [applyToAll, setApplyToAll] = useState(false);

  return (
    <Sheet
      title={gt("File already exists")}
      onClose={() => props.onResolve({ choice: "cancel", applyToAll: false })}
    >
      <SheetScrollView
        contentContainerStyle={{
          paddingHorizontal: 20,
          paddingTop: 12,
          gap: 20,
        }}
      >
        <ListSection>
          <Text selectable textRole="body" className="px-4 py-3 text-foreground">
            <T>
              <Var>{props.conflict.relativePath}</Var> already exists in this workspace. Choose how
              to handle it.
            </T>
          </Text>
          {props.conflict.canApplyToAll ? (
            <ListToggleRow
              label={gt("Apply to all remaining conflicts")}
              value={applyToAll}
              onValueChange={setApplyToAll}
            />
          ) : null}
        </ListSection>
        <ListSection>
          <ListActionRow
            icon="arrow.up.circle"
            label={gt("Overwrite")}
            onPress={() => props.onResolve({ choice: "overwrite", applyToAll })}
          />
          <ListActionRow
            icon="doc.on.doc"
            label={gt("Keep both")}
            onPress={() => props.onResolve({ choice: "rename", applyToAll })}
          />
          <ListActionRow
            icon="arrow.right.circle"
            label={gt("Skip")}
            onPress={() => props.onResolve({ choice: "skip", applyToAll })}
          />
          <ListActionRow
            icon="xmark.circle"
            label={gt("Cancel")}
            tone="danger"
            onPress={() => props.onResolve({ choice: "cancel", applyToAll: false })}
          />
        </ListSection>
      </SheetScrollView>
    </Sheet>
  );
}

export function MobileUploadConflictSheet(props: {
  readonly conflict: WorkspaceUploadConflictPrompt | null;
  readonly onResolve: (resolution: WorkspaceUploadConflictResolution) => void;
}) {
  if (props.conflict === null) return null;
  return (
    <ConflictSheetBody
      key={props.conflict.itemId}
      conflict={props.conflict}
      onResolve={props.onResolve}
    />
  );
}

export function expandUploadedTargetDirectories(input: {
  readonly targetDirectories: ReadonlyArray<string>;
  readonly setExpandedPaths: (
    update: (current: ReadonlySet<string>) => ReadonlySet<string>,
  ) => void;
  readonly loadDirectory: (path: string, retry?: boolean) => void;
  readonly refresh: () => unknown;
}): void {
  void input.refresh();
  const ancestorsToExpand: Array<string> = [];
  for (const directory of input.targetDirectories) {
    if (!directory) continue;
    const segments = directory.split("/").filter(Boolean);
    let ancestor = "";
    for (const segment of segments) {
      ancestor = ancestor ? `${ancestor}/${segment}` : segment;
      ancestorsToExpand.push(ancestor);
      input.loadDirectory(ancestor, true);
    }
  }
  if (ancestorsToExpand.length > 0) {
    input.setExpandedPaths((current) => {
      const next = new Set(current);
      for (const ancestor of ancestorsToExpand) next.add(ancestor);
      return next;
    });
  }
}
