import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  atomCommandFailureMessage,
  runAtomCommand,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { isUnknownRequestTag } from "@t3tools/client-runtime/state/server";
import {
  filterWorktrees,
  worktreeBlockedMessage,
  worktreeCleanupInput,
  worktreeCleanupMessage,
  worktreeRepositories,
} from "@t3tools/client-runtime/worktreeManagement";
import {
  createWorktreeScan,
  repositoryStorage,
  repositorySizeLabel,
} from "@t3tools/client-runtime/worktreeStorage";
import { AuthOrchestrationReadScope, AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { VcsListWorktreesResult, VcsWorktreeEntry } from "@t3tools/contracts/git";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import * as Dialog from "../../../components/ui/Dialog";
import { FitSheet } from "../../../components/ui/FitSheet";
import { FormField } from "../../../components/ui/FormSection";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListRow } from "../../../components/ui/ListRow";
import { ListSection } from "../../../components/ui/ListSection";
import { ListToggleRow } from "../../../components/ui/ListToggleRow";
import { SheetHeader } from "../../../components/ui/SheetHeader";
import { appAtomRegistry } from "../../../state/atom-registry";
import { useProjects, useVisibleThreadShells } from "../../../state/entities";
import { useEnvironments } from "../../../state/environments";
import { serverEnvironment } from "../../../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../../state/session";
import { vcsEnvironment } from "../../../state/vcs";
import { BulkCleanup } from "../../settings/StorageAnalysis";

type WorktreeManagerProps = StaticScreenProps<{
  readonly targets: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: string | null;
  }>;
  readonly cwd?: string;
}>;

export function WorktreeManagerSheet({ route }: WorktreeManagerProps) {
  const navigation = useNavigation();
  const gt = useGT();
  const { targets, cwd } = route.params;
  const { presentationById } = useEnvironments();
  const projects = useProjects();
  const repositories = worktreeRepositories(
    projects.filter(
      (project) =>
        presentationById.get(project.environmentId)?.connection.phase === "connected" &&
        targets.some(
          (target) =>
            target.environmentId === project.environmentId &&
            (target.projectId === null || target.projectId === project.id),
        ),
    ),
  );
  const [selection, setSelection] = useState(() =>
    targets.length === 1 && targets[0]?.projectId
      ? { environmentId: targets[0].environmentId, projectId: targets[0].projectId, cwd }
      : null,
  );
  const selected = repositories.find(
    (repo) =>
      repo.project.id === selection?.projectId &&
      repo.project.environmentId === selection.environmentId &&
      repo.cwd === (selection.cwd ?? repo.project.workspaceRoot),
  );
  const canRead = useEnvironmentScope(
    selected?.project.environmentId ?? null,
    AuthOrchestrationReadScope,
  );
  const choices = selected ? [selected] : repositories;
  return (
    <FitSheet
      header={<SheetHeader title={gt`Manage worktrees`} onClose={() => navigation.goBack()} />}
      keyboardShouldPersistTaps="handled"
      showsVerticalScrollIndicator={false}
    >
      <ListSection title={selected ? gt`Repository` : gt`Select a repository`}>
        {choices.length === 0 ? (
          <Text className="p-4 text-foreground-muted">{gt`No connected projects`}</Text>
        ) : selected && repositories.length === 1 ? (
          <View className="gap-1 p-4">
            <Text className="font-t3-medium text-foreground">{selected.name}</Text>
            <Text textRole="footnote" className="text-foreground-muted">
              {presentationById.get(selected.project.environmentId)?.entry.target.label}
            </Text>
            <Text selectable textRole="footnote" className="text-foreground-muted">
              {selected.cwd}
            </Text>
          </View>
        ) : (
          choices.map(({ project, name, cwd }) => (
            <ListRow
              key={JSON.stringify([project.environmentId, project.id, cwd])}
              icon="folder"
              label={name}
              description={`${presentationById.get(project.environmentId)?.entry.target.label}\n${cwd}`}
              onPress={() =>
                setSelection(
                  selected
                    ? null
                    : { environmentId: project.environmentId, projectId: project.id, cwd },
                )
              }
            />
          ))
        )}
      </ListSection>
      {selected &&
        (canRead ? (
          <WorktreeList
            key={JSON.stringify([
              selected.project.environmentId,
              selected.project.id,
              selected.cwd,
            ])}
            environmentId={selected.project.environmentId}
            projectId={selected.project.id}
            cwd={selected.cwd}
          />
        ) : (
          <Text className="text-foreground-muted">{gt`This connection cannot read worktrees.`}</Text>
        ))}
    </FitSheet>
  );
}

function WorktreeList({
  environmentId,
  projectId,
  cwd,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly cwd: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const canWrite = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const [result, setResult] = useState<AtomCommandResult<VcsListWorktreesResult, unknown> | null>(
    null,
  );
  const [request, setRequest] = useState({ projectId, cwd });
  const [deleting, setDeleting] = useState(false);
  const [scan] = useState(() =>
    createWorktreeScan(appAtomRegistry, environmentId, vcsEnvironment, serverEnvironment),
  );
  const {
    loading: measuring,
    cleaning,
    incomplete,
  } = useSyncExternalStore(scan.subscribe, scan.getSnapshot);
  const busy = deleting || measuring || cleaning !== null;
  const canMeasure = useAtomValue(serverEnvironment.analyzeStorage.permissionAtom(environmentId));
  const cached = useAtomValue(scan.sizesAtom);
  const threads = useVisibleThreadShells();
  const [query, setQuery] = useState("");
  const [mergedOnly, setMergedOnly] = useState(false);
  const active = useRef<AbortController | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Cancel the host request and invalidate its confirmation when switching repositories.
  useEffect(() => {
    const controller = new AbortController();
    active.current = controller;
    void runAtomCommand(
      appAtomRegistry,
      vcsEnvironment.listWorktrees,
      { environmentId, input: request },
      { signal: controller.signal, reportFailure: false },
    ).then((response) => {
      if (!controller.signal.aborted) setResult(response);
    });
    return () => controller.abort();
  }, [environmentId, request]);

  const refresh = () => {
    active.current?.abort();
    setResult(null);
    setRequest({ projectId, cwd });
  };
  const data = result?._tag === "Success" ? result.value : null;
  const storage = repositoryStorage(
    request,
    data,
    canMeasure ? cached : null,
    environmentId,
    threads,
  );
  const baseBranch = data?.baseBranch ?? null;
  const entries = filterWorktrees(data?.worktrees ?? [], query, mergedOnly);
  const remove = (entry: VcsWorktreeEntry) => {
    const controller = active.current;
    const input = worktreeCleanupInput(
      { projectId, cwd, ...(baseBranch ? { baseBranch } : {}) },
      entry,
    );
    if (!controller || controller.signal.aborted || busy || !input || !canWrite) return;
    setDeleting(true);
    void Dialog.confirm({
      title: gt`Delete worktree?`,
      message: m(worktreeCleanupMessage(entry, baseBranch)),
      confirmText: gt`Delete worktree`,
      destructive: true,
      onCancel: () => setDeleting(false),
      onConfirm: () => {
        if (
          controller.signal.aborted ||
          !readEnvironmentScope(environmentId, AuthSourceControlWriteScope)
        ) {
          setDeleting(false);
          return;
        }
        void runAtomCommand(
          appAtomRegistry,
          vcsEnvironment.cleanupWorktree,
          { environmentId, input },
          { reportFailure: false },
        ).then((response) => {
          if (controller.signal.aborted) return;
          setDeleting(false);
          if (response._tag === "Failure")
            Dialog.alert(
              gt`Could not delete worktree`,
              isUnknownRequestTag(response.cause)
                ? gt`Update the client and server to compatible versions.`
                : atomCommandFailureMessage(response, m),
            );
          refresh();
        });
      },
    });
  };
  return (
    <>
      <ListSection
        title={baseBranch ? gt`Base branch ${{ baseBranch }}` : gt`Worktrees`}
        trailing={
          <Button
            size="compact"
            tone="text"
            label={gt`Refresh`}
            icon="arrow.clockwise"
            disabled={busy}
            loading={result === null}
            onPress={refresh}
          />
        }
        problem={
          result?._tag === "Failure"
            ? isUnknownRequestTag(result.cause)
              ? gt`Update the client and server to compatible versions.`
              : atomCommandFailureMessage(result, m)
            : undefined
        }
        {...(!canWrite ? { footer: gt`This connection cannot change source control.` } : {})}
      >
        {data && (
          <>
            {canMeasure && (
              <ListActionRow
                label={measuring ? gt`Cancel scan` : gt`Measure sizes`}
                description={m(repositorySizeLabel(storage, incomplete, formatBytes))}
                disabled={busy && !measuring}
                icon="internaldrive"
                onPress={() => (measuring ? scan.cancel() : void scan.measure(request, data))}
              />
            )}
            <BulkCleanup
              manager
              environmentId={environmentId}
              plan={storage}
              scan={scan}
              cleaning={cleaning}
              disabled={busy}
              onRefresh={refresh}
            />
          </>
        )}
        <View className="px-4 pt-3">
          <FormField
            accessibilityLabel={gt`Search worktrees`}
            placeholder={gt`Search worktrees`}
            autoCapitalize="none"
            autoCorrect={false}
            value={query}
            onChangeText={setQuery}
          />
        </View>
        <ListToggleRow
          label={gt`Show merged only`}
          value={mergedOnly}
          onValueChange={setMergedOnly}
        />
      </ListSection>
      {data && entries.length === 0 ? (
        <Text className="text-foreground-muted">{gt`No matching worktrees`}</Text>
      ) : null}
      {entries.map((entry) => {
        const bytes = storage.sizes.get(entry.path);
        const merge =
          entry.merged === null || !baseBranch
            ? gt`Merge status unknown`
            : entry.merged
              ? gt`Merged into ${{ baseBranch }}`
              : gt`Not merged into ${{ baseBranch }}`;
        const clean =
          entry.dirty === null
            ? gt`Working tree status unknown`
            : entry.dirty
              ? gt`Uncommitted changes`
              : gt`Clean`;
        return (
          <ListSection key={entry.path}>
            <View className="gap-1.5 p-4">
              <View className="flex-row flex-wrap items-center gap-2">
                <Text selectable className="shrink font-t3-medium text-foreground">
                  {entry.branch ?? gt`Detached HEAD`}
                  {entry.head ? `  ·  ${entry.head.slice(0, 8)}` : ""}
                </Text>
                {bytes != null ? (
                  <Text
                    className="rounded bg-subtle-strong px-2 text-foreground"
                    textRole="footnote"
                  >
                    {formatBytes(bytes)}
                  </Text>
                ) : null}
              </View>
              <Text selectable textRole="footnote" className="text-foreground-muted">
                {entry.path}
              </Text>
              <Text textRole="footnote" className="text-foreground-muted">
                {entry.upstream ? gt`Upstream ${{ upstream: entry.upstream }}` : gt`No upstream`}
              </Text>
              <Text textRole="footnote">
                {merge} · {clean}
              </Text>
              {entry.blockedReason &&
              entry.blockedReason !== "dirty" &&
              entry.blockedReason !== "detached" ? (
                <Text textRole="footnote" className="text-foreground-muted">
                  {m(worktreeBlockedMessage(entry.blockedReason))}
                </Text>
              ) : null}
              {canWrite && worktreeCleanupInput({ projectId, cwd }, entry) ? (
                <View className="pt-2">
                  <Button
                    fullWidth
                    size="compact"
                    tone="danger"
                    icon="trash"
                    label={gt`Delete worktree`}
                    disabled={busy}
                    onPress={() => remove(entry)}
                  />
                </View>
              ) : null}
            </View>
          </ListSection>
        );
      })}
    </>
  );
}
