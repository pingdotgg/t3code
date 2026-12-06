import { formatDiffCount } from "@t3tools/client-runtime/diff-count";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { useMessages } from "../../../i18n/messages.ts";
import type { DetailRoutes } from "../../../routes.ts";
import { formatQueryError } from "../../../state/forge.ts";
import { useOptionalAtomValue } from "../../../state/optionalAtom.ts";
import { appAtomRegistry } from "../../../state/registry.ts";
import { vcsEnvironment } from "../../../state/vcs.ts";
import { ActivityIndicator } from "../../../ui/ActivityIndicator.tsx";
import { Button } from "../../../ui/Button.tsx";
import { Icon } from "../../../ui/Icon.tsx";
import { NavigationBar } from "../../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../../ui/ScrollPage.tsx";
import { useTheme } from "../../../ui/theme.ts";
import { dismissKeyboard } from "../../../ui/uikit.ts";
import { CardGroup } from "../../pull-requests/PullRequestUI.tsx";
import { SelectionRow } from "../../pull-requests/PullRequestLabelsScreen.tsx";
import { returnToThread, runThreadGitAction, useThreadGit } from "./threadGit.ts";

type Draft = {
  readonly refName: string | null;
  readonly commitMessage: string;
  readonly excluded: ReadonlySet<string>;
};

// The screen closes on submit; a failed commit hands its draft back when the screen reopens.
const retainedDrafts = new Map<string, Draft>();

/** apps/mobile's GitCommitSheet: a message, the files to include, and commit or a new branch. */
export function GitCommitScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["GitCommit"];
  const [threadRef] = useState(() => ({
    environmentId: params.environmentId,
    threadId: params.threadId,
  }));
  const git = useThreadGit(threadRef);
  const { status: slimStatus, target } = git;
  const fullStatusAtom =
    target === null
      ? null
      : vcsEnvironment.status({
          environmentId: target.environmentId,
          input: { cwd: target.cwd, omitWorkingTreeFiles: false },
        });
  const fullStatusResult = useOptionalAtomValue(fullStatusAtom);
  const refreshFullStatus = () => {
    if (fullStatusAtom !== null) appAtomRegistry.refresh(fullStatusAtom);
  };
  const fullStatus =
    fullStatusResult === null ? null : AsyncResult.getOrElse(fullStatusResult, () => null);
  // Retained full-file status can lag behind slim status across the idle TTL after a branch change.
  const hasStaleBranchFullStatus =
    fullStatus !== null && slimStatus !== null && fullStatus.refName !== slimStatus.refName;
  const status = hasStaleBranchFullStatus ? slimStatus : (fullStatus ?? slimStatus);
  const hasFullFiles = status !== null && status.workingTree.filesOmitted !== true;
  const isAwaitingBranchFiles = hasStaleBranchFullStatus && !hasFullFiles;
  const fullStatusError =
    fullStatusResult !== null && fullStatusResult._tag === "Failure"
      ? formatQueryError(fullStatusResult.cause)
      : null;
  const rawFilesError = fullStatusError ?? (!hasFullFiles ? git.statusError : null) ?? null;
  const isFullStatusPending =
    fullStatusResult !== null && (fullStatusResult._tag === "Initial" || fullStatusResult.waiting);
  const isFilesLoading =
    (isFullStatusPending && (!hasFullFiles || rawFilesError !== null)) ||
    (status !== null && !hasFullFiles && rawFilesError === null);
  const filesError = isFilesLoading ? null : rawFilesError;
  const hasCurrentFiles = hasFullFiles && rawFilesError === null;

  const key = target === null ? null : `${target.environmentId}\u0000${target.cwd}`;
  const [retained] = useState(() => (key === null ? undefined : retainedDrafts.get(key)));
  const [message, setMessage] = useState(retained?.commitMessage ?? "");
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(retained?.excluded ?? new Set());
  const [selectionBranch, setSelectionBranch] = useState(
    retained !== undefined ? retained.refName : (status?.refName ?? null),
  );
  if (!isAwaitingBranchFiles && status !== null && selectionBranch !== status.refName) {
    setSelectionBranch(status.refName);
    setExcluded(new Set());
  }
  const busy = git.operationLabel !== null;
  const files = hasCurrentFiles ? status.workingTree.files : [];
  const selected = files.filter((file) => !excluded.has(file.path));
  const allSelected = selected.length === files.length;
  const insertions = selected.reduce((sum, file) => sum + file.insertions, 0);
  const deletions = selected.reduce((sum, file) => sum + file.deletions, 0);
  const canCommit =
    git.canWrite && hasCurrentFiles && selected.length > 0 && !busy && target !== null;

  const commit = async (featureBranch: boolean) => {
    if (!canCommit || target === null || (featureBranch && !git.canChangeBranch)) return;
    dismissKeyboard();
    const draft: Draft = { refName: selectionBranch, commitMessage: message, excluded };
    if (key !== null) retainedDrafts.set(key, draft);
    returnToThread(navigation, threadRef);
    const commitMessage = message.trim();
    const result = await runThreadGitAction(
      target,
      {
        action: "commit",
        featureBranch,
        ...(commitMessage ? { commitMessage } : {}),
        ...(status?.refName ? { expectedBranch: status.refName } : {}),
        ...(excluded.size > 0 ? { filePaths: selected.map((file) => file.path) } : {}),
      },
      navigation,
    );
    if (key !== null && result?.commit.status === "created" && retainedDrafts.get(key) === draft)
      retainedDrafts.delete(key);
  };

  const toggle = (path: string) =>
    setExcluded((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{
          text: m(msg("Commit changes")),
          subtitle: status?.refName ?? m(msg("(detached HEAD)")),
        }}
      />
      <ScrollPage gap={20} paddingTop={16} paddingBottom={24} paddingHorizontal={16}>
        {status?.isDefaultRef === true ? (
          <Text key="default" fontSize={14} color={theme.warningForeground} numberOfLines={0}>
            {m(msg("You’re on the default branch. You can create a new branch when committing."))}
          </Text>
        ) : null}
        <View key="message" layout={{ gap: 8 }}>
          <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
            {m(msg("Commit message"))}
          </Text>
          <View
            style={{ background: theme.groupedCard, cornerRadius: 16 }}
            layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 8, paddingBottom: 8 }}
          >
            <TextInput
              multiline
              defaultValue={message}
              placeholder={m(msg("Describe your changes…"))}
              onTextChanged={(change) => setMessage(change.text)}
              layout={{ minHeight: 96, maxHeight: 240 }}
            />
          </View>
          <Text fontSize={12} color={theme.secondary}>
            {m(msg("Leave empty to generate a message automatically."))}
          </Text>
        </View>
        <View key="files" layout={{ gap: 8 }}>
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <View layout={{ flex: 1, gap: 2 }}>
              <Text fontSize={16} fontWeight="bold" color={theme.foreground}>
                {m(msg("Changed files"))}
              </Text>
              {hasCurrentFiles ? (
                <Text fontSize={12} color={theme.secondary}>
                  {m(
                    msg`${{ selected: selected.length }} of ${{ total: files.length }} selected · +${{ insertions: formatDiffCount(insertions) }} −${{ deletions: formatDiffCount(deletions) }}`,
                  )}
                </Text>
              ) : null}
            </View>
            {hasCurrentFiles && files.length > 0 ? (
              <Button
                label={
                  allSelected
                    ? m(msg("Deselect all"))
                    : m(msg({ context: "selects every changed file to commit" })`Select all`)
                }
                tone="text"
                compact
                onPress={() =>
                  setExcluded(allSelected ? new Set(files.map((file) => file.path)) : new Set())
                }
              />
            ) : null}
          </View>
          {isFilesLoading ? (
            <View layout={{ paddingTop: 12, paddingBottom: 12, alignItems: "center" }}>
              <ActivityIndicator />
            </View>
          ) : filesError !== null ? (
            <View
              style={{ background: theme.groupedCard, cornerRadius: 16 }}
              layout={{ padding: 14, gap: 10 }}
            >
              <Text fontSize={14} color={theme.danger} numberOfLines={0}>
                {filesError}
              </Text>
              <Button
                label={m(msg("Retry"))}
                tone="secondary"
                compact
                onPress={() => {
                  refreshFullStatus();
                  if (git.statusError !== null) git.refreshStatusQuery();
                }}
              />
            </View>
          ) : !hasCurrentFiles || files.length === 0 ? (
            <Text fontSize={14} color={theme.secondary}>
              {m(msg("No changed files to commit."))}
            </Text>
          ) : (
            <CardGroup>
              {files.map((file) => {
                const included = !excluded.has(file.path);
                const slash = file.path.lastIndexOf("/");
                return (
                  <SelectionRow
                    key={file.path}
                    title={file.path.slice(slash + 1)}
                    {...(slash >= 0 ? { subtitle: file.path.slice(0, slash) } : {})}
                    selected={included}
                    disabled={false}
                    leading={
                      <Icon
                        name={included ? "checkmark.circle.fill" : "circle"}
                        size={20}
                        color={included ? theme.primary : theme.iconMuted}
                      />
                    }
                    trailing={
                      <View layout={{ flexDirection: "row", gap: 6 }}>
                        <Text fontSize={12} color={theme.done}>
                          {`+${formatDiffCount(file.insertions)}`}
                        </Text>
                        <Text fontSize={12} color={theme.danger}>
                          {`−${formatDiffCount(file.deletions)}`}
                        </Text>
                      </View>
                    }
                    onPress={() => toggle(file.path)}
                  />
                );
              })}
            </CardGroup>
          )}
        </View>
        <View key="submit" layout={{ gap: 8 }}>
          <Button
            label={m(msg("Commit changes"))}
            icon="checkmark"
            tone="primary"
            fullWidth
            disabled={!canCommit}
            onPress={() => void commit(false)}
          />
          <Button
            label={m(msg("Commit on a new branch"))}
            icon="arrow.branch"
            tone="text"
            fullWidth
            disabled={!canCommit || !git.canChangeBranch}
            onPress={() => void commit(true)}
          />
        </View>
      </ScrollPage>
    </View>
  );
}
