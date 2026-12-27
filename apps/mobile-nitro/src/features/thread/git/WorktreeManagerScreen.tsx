import { useAtomValue } from "@effect/atom-react";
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
import { msg } from "gt-i18n";
import { useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import { type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { useMessages } from "../../../i18n/messages.ts";
import type { DetailRoutes } from "../../../routes.ts";
import { environmentPresentations } from "../../../state/environments.ts";
import { appAtomRegistry } from "../../../state/registry.ts";
import {
  serverEnvironment,
  readEnvironmentScope,
  useEnvironmentScope,
} from "../../../state/server.ts";
import { environmentProjects, environmentThreadShells } from "../../../state/threads.ts";
import { vcsEnvironment } from "../../../state/vcs.ts";
import { Button } from "../../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../../ui/Grouped.tsx";
import { NavigationBar } from "../../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../../ui/ScrollPage.tsx";
import { useTheme } from "../../../ui/theme.ts";
import { alert, confirmAlert } from "../../../ui/uikit.ts";
import { BulkCleanup } from "../../settings/StorageAnalysis.tsx";
import { FieldRow, Note, TextBlock, ToggleRow } from "../../settings/controls.tsx";

export function WorktreeManagerScreen() {
  const theme = useTheme();
  const m = useMessages();
  const { targets, cwd } = useRoute().params as DetailRoutes["ManageWorktrees"];
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const repositories = worktreeRepositories(
    projects.filter(
      (project) =>
        presentations.get(project.environmentId)?.connection.phase === "connected" &&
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
  const picker = (
    <GroupedSection
      key="repository"
      title={selected ? m(msg("Repository")) : m(msg("Select a repository"))}
    >
      {choices.length === 0 ? (
        <TextBlock lines={[m(msg("No connected projects"))]} />
      ) : selected && repositories.length === 1 ? (
        <TextBlock
          title={selected.name}
          lines={[
            presentations.get(selected.project.environmentId)?.entry.target.label,
            selected.cwd,
          ]}
        />
      ) : (
        choices.map(({ project, name, cwd }) => (
          <GroupedRow
            key={JSON.stringify([project.environmentId, project.id, cwd])}
            icon="folder"
            title={name}
            subtitle={`${presentations.get(project.environmentId)?.entry.target.label}\n${cwd}`}
            subtitleLines={0}
            chevron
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
    </GroupedSection>
  );
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: m(msg("Manage worktrees")) }} />
      {selected && canRead ? (
        <WorktreeList
          key={JSON.stringify([selected.project.environmentId, selected.project.id, selected.cwd])}
          picker={picker}
          environmentId={selected.project.environmentId}
          projectId={selected.project.id}
          cwd={selected.cwd}
        />
      ) : (
        <ScrollPage lazy gap={16} paddingTop={16} paddingBottom={24} paddingHorizontal={16}>
          {picker}
          {selected ? <Note>{m(msg("This connection cannot read worktrees."))}</Note> : null}
        </ScrollPage>
      )}
    </View>
  );
}

function WorktreeList({
  environmentId,
  projectId,
  cwd,
  picker,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly cwd: string;
  readonly picker: ReactNode;
}) {
  const m = useMessages();
  const theme = useTheme();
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
  const threads = useAtomValue(environmentThreadShells.visibleThreadShellsAtom);
  const [query, setQuery] = useState("");
  const [mergedOnly, setMergedOnly] = useState(false);
  const active = useRef<AbortController | null>(null);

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
  const remove = async (entry: VcsWorktreeEntry) => {
    const controller = active.current;
    const input = worktreeCleanupInput(
      { projectId, cwd, ...(baseBranch ? { baseBranch } : {}) },
      entry,
    );
    if (!controller || controller.signal.aborted || busy || !input || !canWrite) return;
    setDeleting(true);
    const confirmed = await confirmAlert({
      title: m(msg("Delete worktree?")),
      message: m(worktreeCleanupMessage(entry, baseBranch)),
      confirmTitle: m(msg("Delete worktree")),
      destructive: true,
    });
    if (
      !confirmed ||
      controller.signal.aborted ||
      !readEnvironmentScope(environmentId, AuthSourceControlWriteScope)
    ) {
      setDeleting(false);
      return;
    }
    const response = await runAtomCommand(
      appAtomRegistry,
      vcsEnvironment.cleanupWorktree,
      { environmentId, input },
      { reportFailure: false },
    );
    if (controller.signal.aborted) return;
    setDeleting(false);
    if (response._tag === "Failure")
      alert(
        m(msg("Could not delete worktree")),
        isUnknownRequestTag(response.cause)
          ? m(msg("Update the client and server to compatible versions."))
          : atomCommandFailureMessage(response, m),
      );
    refresh();
  };
  return (
    <ScrollPage lazy gap={16} paddingTop={16} paddingBottom={24} paddingHorizontal={16}>
      {picker}
      <GroupedSection
        key="filters"
        title={baseBranch ? m(msg`Base branch ${{ baseBranch }}`) : m(msg("Worktrees"))}
        problem={
          result?._tag === "Failure"
            ? isUnknownRequestTag(result.cause)
              ? m(msg("Update the client and server to compatible versions."))
              : atomCommandFailureMessage(result, m)
            : undefined
        }
        {...(!canWrite ? { footer: m(msg("This connection cannot change source control.")) } : {})}
      >
        {data && (
          <>
            {canMeasure && (
              <GroupedRow
                title={measuring ? m(msg("Cancel scan")) : m(msg("Measure sizes"))}
                subtitle={m(repositorySizeLabel(storage, incomplete, formatBytes))}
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
        <FieldRow
          verbatim
          placeholder={m(msg("Search worktrees"))}
          defaultValue={query}
          onChange={setQuery}
        />
        <ToggleRow title={m(msg("Show merged only"))} value={mergedOnly} onChange={setMergedOnly} />
      </GroupedSection>
      <Button
        key="refresh"
        compact
        fullWidth
        label={result === null ? m(msg("Loading worktrees…")) : m(msg("Refresh"))}
        icon="arrow.clockwise"
        disabled={busy || result === null}
        onPress={refresh}
      />
      {data && entries.length === 0 ? (
        <Note key="empty">{m(msg("No matching worktrees"))}</Note>
      ) : null}
      {entries.map((entry) => {
        const bytes = storage.sizes.get(entry.path);
        const merge =
          entry.merged === null || !baseBranch
            ? m(msg("Merge status unknown"))
            : entry.merged
              ? m(msg`Merged into ${{ baseBranch }}`)
              : m(msg`Not merged into ${{ baseBranch }}`);
        const clean =
          entry.dirty === null
            ? m(msg("Working tree status unknown"))
            : entry.dirty
              ? m(msg("Uncommitted changes"))
              : m(msg("Clean"));
        return (
          <GroupedSection key={entry.path}>
            <View layout={{ flexDirection: "row", alignItems: "center", paddingRight: 16 }}>
              <View layout={{ flex: 1 }}>
                {" "}
                <TextBlock
                  title={`${entry.branch ?? m(msg("Detached HEAD"))}${entry.head ? `  ·  ${entry.head.slice(0, 8)}` : ""}`}
                  lines={[
                    entry.path,
                    entry.upstream
                      ? m(msg`Upstream ${{ upstream: entry.upstream }}`)
                      : m(msg("No upstream")),
                    `${merge}  ·  ${clean}`,
                    entry.blockedReason &&
                    entry.blockedReason !== "dirty" &&
                    entry.blockedReason !== "detached"
                      ? m(worktreeBlockedMessage(entry.blockedReason))
                      : null,
                  ]}
                />
              </View>
              {bytes != null && (
                <View
                  layout={{ paddingHorizontal: 7, paddingVertical: 3 }}
                  style={{ background: theme.secondaryButton, cornerRadius: 6 }}
                >
                  <Text color={theme.secondaryButtonForeground} fontSize={13}>
                    {formatBytes(bytes)}
                  </Text>
                </View>
              )}
            </View>
            {canWrite && worktreeCleanupInput({ projectId, cwd }, entry) ? (
              <GroupedRow
                tint={theme.danger}
                icon="trash"
                title={m(msg("Delete worktree"))}
                disabled={busy}
                onPress={() => void remove(entry)}
              />
            ) : null}
          </GroupedSection>
        );
      })}
    </ScrollPage>
  );
}
