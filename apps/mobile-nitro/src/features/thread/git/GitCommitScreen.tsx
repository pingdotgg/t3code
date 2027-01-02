import { useAtomValue } from "@effect/atom-react";
import { formatDiffCount } from "@t3tools/client-runtime/diff-count";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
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
import { useDiffCountColors } from "../../review/useDiffColors.ts";
import { useTheme } from "../../../ui/theme.ts";
import { dismissKeyboard } from "../../../ui/uikit.ts";
import { SelectionRow } from "../../pull-requests/PullRequestLabelsScreen.tsx";
import {
  pendingCreatedBranchForDraft,
  reconcileCommitSelectionBranch,
  type RetainedCommitDraft,
  settleRetainedCommitDraft,
} from "./commitDraft.ts";
import { returnToThread, runThreadGitAction, useThreadGit } from "./threadGit.ts";

// The screen closes on submit, but a reopened screen needs to observe the action settling.
const retainedDraftsAtom = Atom.make<ReadonlyMap<string, RetainedCommitDraft>>(new Map()).pipe(
  Atom.keepAlive,
);

/** apps/mobile's GitCommitSheet: a message, the files to include, and commit or a new branch. */
export function GitCommitScreen() {
  const theme = useTheme();
  const diffColors = useDiffCountColors();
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
  const retained = useAtomValue(retainedDraftsAtom, (entries) =>
    key === null ? undefined : entries.get(key),
  );
  const [message, setMessage] = useState(retained?.commitMessage ?? "");
  const [messageResetKey, setMessageResetKey] = useState(0);
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(retained?.excluded ?? new Set());
  const [previousRetained, setPreviousRetained] = useState(retained);
  if (previousRetained !== retained) {
    setPreviousRetained(retained);
    if (retained === undefined) {
      if (previousRetained?.excluded === excluded) {
        setExcluded(new Set());
      }
      if (previousRetained?.commitMessage === message) {
        setMessage("");
        setMessageResetKey((current) => current + 1);
      }
    }
  }
  const [selectionBranch, setSelectionBranch] = useState(
    retained !== undefined ? retained.refName : (status?.refName ?? null),
  );
  const [consumedTransfer, setConsumedTransfer] = useState<RetainedCommitDraft | undefined>();
  const createdBranch = pendingCreatedBranchForDraft({
    retained,
    consumedTransfer,
    selectionBranch,
  });
  const branchTransition =
    status === null
      ? null
      : reconcileCommitSelectionBranch({
          selectionBranch,
          statusRefName: status.refName,
          isAwaitingBranchFiles,
          pendingCreatedBranch: createdBranch,
        });
  if (branchTransition !== null) {
    setSelectionBranch(branchTransition.nextBranch);
    setConsumedTransfer(retained);
    if (branchTransition.clearExcluded) {
      setExcluded(new Set());
    }
  }
  const busy = git.operationLabel !== null || createdBranch === null;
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
    const submitted: RetainedCommitDraft = {
      refName: selectionBranch,
      commitMessage: message,
      excluded,
      createdBranch: featureBranch ? null : createdBranch,
    };
    if (key !== null) {
      appAtomRegistry.update(retainedDraftsAtom, (entries) => new Map(entries).set(key, submitted));
    }
    returnToThread(navigation, threadRef);
    const commitMessage = message.trim();
    let checkedOutBranch: string | undefined;
    let commitCreated = false;
    try {
      const result = await runThreadGitAction(
        target,
        {
          action: "commit",
          featureBranch,
          ...(commitMessage ? { commitMessage } : {}),
          ...(status?.refName ? { expectedBranch: status.refName } : {}),
          ...(excluded.size > 0 ? { filePaths: selected.map((file) => file.path) } : {}),
          onProgress: (event) => {
            if (event.kind === "action_failed") checkedOutBranch = event.createdBranch;
          },
        },
        navigation,
      );
      commitCreated = result?.commit.status === "created";
    } finally {
      if (key !== null) {
        appAtomRegistry.update(retainedDraftsAtom, (entries) =>
          settleRetainedCommitDraft(entries, key, submitted, {
            commitCreated,
            checkedOutBranch,
            priorCreatedBranch: createdBranch,
          }),
        );
      }
    }
  };

  const toggle = (path: string) =>
    setExcluded((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });

  const listsFiles = !isFilesLoading && filesError === null && hasCurrentFiles && files.length > 0;

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{
          text: m(msg("Commit changes")),
          subtitle: status?.refName ?? m(msg("(detached HEAD)")),
        }}
      />
      {/* A repository can have thousands of changed files, so each row is its own block of the lazy page. */}
      <ScrollPage lazy paddingTop={16} paddingBottom={24} paddingHorizontal={16}>
        {status?.isDefaultRef === true ? (
          <View key="default" layout={{ paddingBottom: 20 }}>
            <Text fontSize={14} color={theme.warningForeground} numberOfLines={0}>
              {m(msg("You’re on the default branch. You can create a new branch when committing."))}
            </Text>
          </View>
        ) : null}
        <View key="message" layout={{ gap: 8, paddingBottom: 20 }}>
          <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
            {m(msg("Commit message"))}
          </Text>
          <View
            style={{ background: theme.groupedCard, cornerRadius: 16 }}
            layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 8, paddingBottom: 8 }}
          >
            <TextInput
              key={messageResetKey}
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
        <View key="files" layout={{ gap: 8, paddingBottom: listsFiles ? 8 : 20 }}>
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
          ) : !listsFiles ? (
            <Text fontSize={14} color={theme.secondary}>
              {m(msg("No changed files to commit."))}
            </Text>
          ) : null}
        </View>
        {listsFiles
          ? files.map((file, index) => {
              const included = !excluded.has(file.path);
              const slash = file.path.lastIndexOf("/");
              const first = index === 0;
              const last = index === files.length - 1;
              return (
                <View key={`file:${file.path}`} layout={{ paddingBottom: last ? 20 : 0 }}>
                  <View
                    layout={{ overflow: "hidden" }}
                    style={{
                      background: theme.groupedCard,
                      cornerRadius: first || last ? 22 : 0,
                      maskedCorners: [
                        ...(first ? (["topLeft", "topRight"] as const) : []),
                        ...(last ? (["bottomLeft", "bottomRight"] as const) : []),
                      ],
                    }}
                  >
                    {first ? null : (
                      <View layout={{ height: 1 }} style={{ background: theme.separator }} />
                    )}
                    <SelectionRow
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
                          <Text fontSize={12} color={diffColors.added}>
                            {`+${formatDiffCount(file.insertions)}`}
                          </Text>
                          <Text fontSize={12} color={diffColors.removed}>
                            {`−${formatDiffCount(file.deletions)}`}
                          </Text>
                        </View>
                      }
                      onPress={() => toggle(file.path)}
                    />
                  </View>
                </View>
              );
            })
          : null}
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
