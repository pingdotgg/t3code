import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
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
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  VcsListWorktreesInput,
  VcsListWorktreesResult,
  VcsWorktreeEntry,
} from "@t3tools/contracts/git";
import { part, plural, useGT, useMessages } from "gt-react";
import { GitBranchIcon, LockKeyholeIcon, RefreshCwIcon, Trash2Icon } from "lucide-react";
import { useContext, useEffect, useState, useSyncExternalStore } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatBytes } from "../../lib/formatBytes";
import { useVisibleThreadShells } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { vcsEnvironment } from "../../state/vcs";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { useSettingsScope } from "./SettingsScopeContext";
import { BulkCleanup } from "./StorageGraph";
import { SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useSettingsCommandError } from "./useSettingsCommandError";

export function WorktreeManager() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const { scope, groups, connectedEnvironments, environment } = useSettingsScope();
  const [choice, setChoice] = useState<string | null>(null);
  const connected = new Map(connectedEnvironments.map((host) => [host.environmentId, host.label]));
  const members =
    scope.kind === "project" || scope.kind === "checkout"
      ? scope.members
      : groups.flatMap((group) => group.memberProjects);
  const repositories = worktreeRepositories(
    members.filter((member) => connected.has(member.environmentId)),
  ).map(({ project, cwd, name }) => ({
    key: JSON.stringify([project.environmentId, project.id, cwd]),
    environmentId: project.environmentId,
    input: { projectId: project.id, cwd },
    name,
    machine: connected.get(project.environmentId) ?? project.environmentId,
  }));
  const current =
    choice === null
      ? (repositories.find((entry) => entry.environmentId === environment?.environmentId) ??
        repositories[0])
      : repositories.find((entry) => entry.key === choice);
  const canRead = useAtomValue(
    vcsEnvironment.listWorktrees.permissionAtom(current?.environmentId ?? null),
  );

  return (
    <SettingsSection {...searchableSetting("manage-worktrees")}>
      {repositories.length > 0 ? (
        <div className="space-y-1.5 px-3 py-3 sm:px-4" data-broadcast-private>
          <Select value={current?.key ?? null} onValueChange={setChoice}>
            <SelectTrigger aria-label={gt`Repository`} size="sm">
              <SelectValue placeholder={gt`Choose a repository`}>
                {current ? (
                  <>
                    <bdi>{current.name}</bdi> · <bdi>{current.machine}</bdi>
                  </>
                ) : null}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {repositories.map((repo) => (
                <SelectItem key={repo.key} value={repo.key}>
                  <span className="block min-w-0" data-broadcast-private>
                    <span className="block truncate">
                      <bdi>{repo.name}</bdi> · <bdi>{repo.machine}</bdi>
                    </span>
                    <span
                      className="block truncate font-mono text-xs text-muted-foreground"
                      dir="ltr"
                    >
                      {repo.input.cwd}
                    </span>
                  </span>
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          {current && (
            <p className="wrap-anywhere font-mono text-xs text-muted-foreground" dir="ltr">
              {current.input.cwd}
            </p>
          )}
        </div>
      ) : (
        <p className="px-3 py-3 text-sm text-muted-foreground sm:px-4">
          {connected.size === 0
            ? gt`Connect an environment to manage worktrees.`
            : gt`Add a project to manage its worktrees.`}
        </p>
      )}
      {current &&
        (canRead ? (
          <WorktreeList
            key={current.key}
            environmentId={current.environmentId}
            machine={current.machine}
            input={current.input}
          />
        ) : (
          <p className="px-3 py-3 text-sm text-muted-foreground sm:px-4">{gt`You don’t have permission to view worktrees.`}</p>
        ))}
    </SettingsSection>
  );
}

function WorktreeList({
  environmentId,
  machine,
  input,
}: {
  environmentId: EnvironmentId;
  machine: string;
  input: VcsListWorktreesInput;
}) {
  const gt = useGT();
  const m = useMessages();
  const canDelete = useAtomValue(vcsEnvironment.cleanupWorktree.permissionAtom(environmentId));
  const commandError = useSettingsCommandError("manage-worktrees");
  const list = useAtomCommand(vcsEnvironment.listWorktrees, { reportFailure: false });
  const cleanup = useAtomCommand(vcsEnvironment.cleanupWorktree, { reportFailure: false });
  const [data, setData] = useState<VcsListWorktreesResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [mergedOnly, setMergedOnly] = useState(false);
  const [selected, setSelected] = useState<VcsWorktreeEntry | null>(null);
  const [deleting, setDeleting] = useState(false);
  const registry = useContext(RegistryContext);
  const [scan] = useState(() =>
    createWorktreeScan(registry, environmentId, vcsEnvironment, serverEnvironment),
  );
  const {
    loading: measuring,
    cleaning,
    incomplete,
  } = useSyncExternalStore(scan.subscribe, scan.getSnapshot);
  const canMeasure = useAtomValue(serverEnvironment.analyzeStorage.permissionAtom(environmentId));
  const cached = useAtomValue(scan.sizesAtom);
  const storage = repositoryStorage(
    input,
    data,
    canMeasure ? cached : null,
    environmentId,
    useVisibleThreadShells(),
  );
  const busy = loading || deleting || measuring || cleaning !== null;
  const load = useStableCallback(async (signal: AbortSignal) => {
    const result = await list({ environmentId, input }, { signal });
    if (signal.aborted) return;
    setLoading(false);
    if (result._tag === "Failure") {
      setData(null);
      setError(commandError(result));
      return;
    }
    setData(result.value);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancel the Git query when switching repositories or leaving settings
  useEffect(() => {
    if (!loading) return;
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load, loading]);

  const refresh = () => {
    setLoading(true);
    setError(null);
  };
  const base = data?.baseBranch ?? null;
  const entries = filterWorktrees(data?.worktrees ?? [], query, mergedOnly);
  const remove = async () => {
    if (!canDelete || !selected || loading || deleting) return;
    const target = worktreeCleanupInput(base ? { ...input, baseBranch: base } : input, selected);
    if (!target) return;
    setDeleting(true);
    const result = await cleanup({ environmentId, input: target });
    setDeleting(false);
    setSelected(null);
    if (result._tag === "Success") {
      toastManager.add({ type: "success", title: gt`Worktree deleted` });
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not delete worktree`,
        description: commandError(result),
      });
    }
    refresh();
  };

  return (
    <>
      <div className="space-y-2 px-3 py-3 sm:px-4">
        <div className="flex flex-wrap items-center gap-2">
          <div className="min-w-32 flex-1">
            <Input
              type="search"
              dir="ltr"
              placeholder={gt`Find a branch or path`}
              aria-label={gt`Search worktrees`}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
          <label className="flex items-center gap-2 text-xs">
            <Switch checked={mergedOnly} onCheckedChange={setMergedOnly} />
            {gt`Merged only`}
          </label>
          <Button size="sm" variant="outline" disabled={busy} onClick={refresh}>
            {loading ? <Spinner /> : <RefreshCwIcon />}
            {gt`Refresh`}
          </Button>
        </div>
        {data && (
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
            <span className="wrap-anywhere" data-broadcast-private>
              {base ? gt`Base branch: ${{ branch: base }}` : gt`Base branch unknown`}
            </span>
            {!canDelete && <span>{gt`You don’t have permission to delete worktrees.`}</span>}
          </div>
        )}
        {data && (
          <div className="flex flex-wrap items-center gap-2">
            <span className="flex-1 text-xs font-medium">
              {m(repositorySizeLabel(storage, incomplete, formatBytes))}
            </span>
            {canMeasure && (
              <Button
                variant="outline"
                size="sm"
                disabled={busy && !measuring}
                onClick={() => (measuring ? scan.cancel() : void scan.measure(input, data))}
              >
                {measuring ? gt`Cancel scan` : gt`Measure sizes`}
              </Button>
            )}
            <BulkCleanup
              manager
              environmentId={environmentId}
              scan={scan}
              cleaning={cleaning}
              plan={storage}
              disabled={loading || deleting || measuring}
              onRefresh={refresh}
            />
          </div>
        )}
        {error && (
          <p className="wrap-anywhere text-xs text-destructive-foreground" role="alert">
            {error}
          </p>
        )}
      </div>
      {data && (
        <ul
          className="max-h-[min(28rem,52dvh)] divide-y divide-border/50 overflow-y-auto"
          aria-busy={loading}
          data-broadcast-private
        >
          {entries.map((entry) => (
            <WorktreeRow
              key={entry.path}
              entry={entry}
              bytes={storage.sizes.get(entry.path) ?? null}
              onDelete={canDelete ? () => setSelected(entry) : null}
              disabled={busy}
            />
          ))}
          {entries.length === 0 && (
            <li className="px-3 py-3 text-sm text-muted-foreground sm:px-4">
              {data.worktrees.length === 0 ? gt`No worktrees found.` : gt`No matching worktrees.`}
            </li>
          )}
        </ul>
      )}
      <AlertDialog
        open={selected !== null && canDelete}
        onOpenChange={(open) => {
          if (!open && !deleting) setSelected(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{gt`Delete worktree?`}</AlertDialogTitle>
            {selected && (
              <AlertDialogDescription data-broadcast-private>
                <span dir="auto" className="mb-2 block font-medium text-foreground">
                  {machine}
                </span>
                {m(worktreeCleanupMessage(selected, base))}
              </AlertDialogDescription>
            )}
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose
              render={<Button variant="outline" disabled={deleting} />}
            >{gt`Cancel`}</AlertDialogClose>
            <Button
              variant="destructive"
              disabled={deleting || !canDelete}
              onClick={() => void remove()}
            >
              {deleting && <Spinner />}
              {gt`Delete worktree`}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}

function WorktreeRow({
  entry,
  bytes,
  onDelete,
  disabled,
}: {
  entry: VcsWorktreeEntry;
  bytes: number | null;
  onDelete: (() => void) | null;
  disabled: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const count = entry.threadCount.toLocaleString(locale);
  return (
    <li className="flex items-start gap-2 px-3 py-3 sm:px-4">
      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <GitBranchIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <span dir="ltr" className="wrap-anywhere font-mono text-sm font-medium">
            {entry.branch ?? gt`Detached HEAD`}
          </span>
          {bytes !== null && <Badge variant="info">{formatBytes(bytes)}</Badge>}
          {entry.main && (
            <Badge variant="secondary">{gt({ context: "primary Git worktree" })`Main`}</Badge>
          )}
          {entry.locked && (
            <Badge variant="secondary">
              <LockKeyholeIcon />
              {gt`Locked`}
            </Badge>
          )}
          <Badge variant={entry.merged ? "success" : "secondary"}>
            {entry.merged === null
              ? gt`Merge status unknown`
              : entry.merged
                ? gt`Merged`
                : gt`Unmerged`}
          </Badge>
          <Badge variant={entry.dirty ? "warning" : "outline"}>
            {entry.dirty === null
              ? gt`Status unknown`
              : entry.dirty
                ? gt`Local changes`
                : gt({ context: "Git worktree without local changes" })`Clean`}
          </Badge>
        </div>
        <p className="wrap-anywhere font-mono text-xs text-muted-foreground" dir="ltr">
          {entry.path}
        </p>
        <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span className="wrap-anywhere">
            {entry.upstream ? gt`Upstream: ${{ branch: entry.upstream }}` : gt`No upstream`}
          </span>
          <span>{gt`${plural({ threads: entry.threadCount }, { one: part`${{ count }} linked thread`, other: part`${{ count }} linked threads` })}`}</span>
        </div>
        {entry.blockedReason &&
          !["main", "locked", "dirty", "detached"].includes(entry.blockedReason) && (
            <p className="text-xs text-muted-foreground">
              {m(worktreeBlockedMessage(entry.blockedReason))}
            </p>
          )}
      </div>
      {onDelete && !entry.blockedReason && entry.branch && entry.head && (
        <Button
          size="icon-sm"
          variant="ghost-destructive"
          disabled={disabled}
          onClick={onDelete}
          aria-label={gt`Delete worktree for ${{ branch: entry.branch }}`}
        >
          <Trash2Icon />
        </Button>
      )}
    </li>
  );
}
