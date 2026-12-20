import { resolveFilesystemReadAccess } from "@t3tools/client-runtime/state/filesystem";
import { projectPanelPath } from "@t3tools/client-runtime/project-entry-path";
import { environmentSession } from "../../state/session";
import type { EnvironmentId } from "@t3tools/contracts";
import { AppBar } from "../../components/ui/AppBar";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { SheetPane } from "../../components/ui/SheetPane";

import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentConnection } from "../../state/presentation";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { FileTreeBrowser } from "./FileTreeBrowser";
import { preloadWorkspaceFileContents } from "./preload-workspace-file";
import { useFileTreeEntries } from "./useFileTreeEntries";
import { useMobileWorkspaceUpload } from "./useMobileWorkspaceUpload";
import {
  buildWorkspaceUploadMenu,
  expandUploadedTargetDirectories,
  MobileUploadConflictSheet,
  MobileUploadProgressBanner,
} from "./WorkspaceUploadOverlay";

export function ThreadFileNavigatorPane(props: {
  readonly cwd: string;
  readonly uploadRootCwd?: string | null;
  readonly uploadTargetDirectory?: string;
  readonly environmentId: EnvironmentId;
  readonly projectName: string;
  readonly selectedPath: string | null;
  readonly onSelectFile: (path: string) => void;
}) {
  const gt = useGT();
  const workspaceKey = JSON.stringify([props.environmentId, props.cwd]);
  // The pane stays mounted across thread switches; a query only filters the workspace it was typed in.
  const [search, setSearch] = useState({ workspaceKey, query: "" });
  const searchQuery = search.workspaceKey === workspaceKey ? search.query : "";
  const setSearchQuery = (query: string) => setSearch({ workspaceKey, query });
  const { themeAppearance: highlightTheme } = useAppearancePreferences();
  const messages = useMessages();
  const fileAccessSession = useEnvironmentQuery(
    environmentSession.sessionStateAtom(props.environmentId),
  );
  const fileEnvironment = useEnvironmentConnection(props.environmentId);
  const fileAccess = resolveFilesystemReadAccess(
    {
      isCatalogReady: fileEnvironment.isReady,
      connection: fileEnvironment.connection,
      session: fileAccessSession.data,
      sessionError: fileAccessSession.error,
    },
    messages,
  );
  const { canReadFiles } = fileAccess;
  const entriesQuery = useFileTreeEntries({
    environmentId: props.environmentId,
    cwd: canReadFiles ? props.cwd : null,
    searchQuery,
  });
  const effectiveUploadCwd = props.uploadRootCwd === undefined ? props.cwd : props.uploadRootCwd;
  const uploadPrefix = props.uploadTargetDirectory ?? "";
  const upload = useMobileWorkspaceUpload({
    environmentId: props.environmentId,
    cwd: canReadFiles ? effectiveUploadCwd : null,
    defaultTargetDirectory: uploadPrefix,
    onBatchSettled: (summary) => {
      const localTargets = uploadPrefix
        ? summary.targetDirectories.map((dir) =>
            dir === uploadPrefix
              ? ""
              : dir.startsWith(`${uploadPrefix}/`)
                ? dir.slice(uploadPrefix.length + 1)
                : dir,
          )
        : summary.targetDirectories;
      expandUploadedTargetDirectories({
        targetDirectories: localTargets,
        setExpandedPaths: entriesQuery.setExpandedPaths,
        loadDirectory: entriesQuery.loadDirectory,
        refresh: entriesQuery.refresh,
      });
    },
  });
  const uploadActions = upload.canWriteFiles
    ? { chooseFiles: upload.chooseFiles, choosePhotos: upload.choosePhotos }
    : undefined;
  const handlePreviewFile = (relativePath: string) => {
    preloadWorkspaceFileContents({
      cwd: props.cwd,
      environmentId: props.environmentId,
      relativePath: projectPanelPath(relativePath),
      theme: highlightTheme,
    });
  };
  const fileTree = (
    <FileTreeBrowser
      key={workspaceKey}
      revealSelection={entriesQuery.revealSelection}
      expandedPaths={entriesQuery.expandedPaths}
      setExpandedPaths={entriesQuery.setExpandedPaths}
      entries={entriesQuery.entries}
      loadingDirectories={entriesQuery.loadingDirectories}
      onLoadDirectory={entriesQuery.loadDirectory}
      error={
        canReadFiles
          ? entriesQuery.error
          : fileAccess.isPending
            ? null
            : (fileAccess.error ?? gt("This connection cannot read host files."))
      }
      isPending={fileAccess.isPending || entriesQuery.isPending}
      isRefreshing={entriesQuery.isRefreshing}
      searchQuery={searchQuery}
      searchResultPaths={entriesQuery.searchResultPaths}
      searchTruncated={entriesQuery.searchTruncated}
      selectedPath={props.selectedPath ?? entriesQuery.selectedPath}
      onPreviewFile={handlePreviewFile}
      onRefresh={entriesQuery.refresh}
      onUploadToDirectory={uploadActions}
      headerBanner={
        upload.batch ? (
          <MobileUploadProgressBanner
            batch={upload.batch}
            onCancel={upload.cancel}
            onRetry={upload.retryFailed}
            onDismiss={upload.dismiss}
          />
        ) : null
      }
      onSelectFile={(path) => {
        entriesQuery.selectPath(path);
        props.onSelectFile(path);
      }}
    />
  );

  return (
    <SheetPane>
      <AppBar
        title={gt("Files", { $context: "screen title, workspace files" })}
        subtitle={props.projectName}
        search={{
          value: searchQuery,
          onChangeText: setSearchQuery,
          placeholder: gt("Search files"),
        }}
        refresh={{ accessibilityLabel: gt("Refresh files"), onPress: entriesQuery.refresh }}
        menus={uploadActions ? [buildWorkspaceUploadMenu(gt, uploadActions)] : undefined}
      />
      <ScreenContent insetHorizontal avoidsKeyboard>
        {fileTree}
      </ScreenContent>
      <MobileUploadConflictSheet
        conflict={upload.batch?.pendingConflict ?? null}
        onResolve={upload.resolveConflict}
      />
    </SheetPane>
  );
}
