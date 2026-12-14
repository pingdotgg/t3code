import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ResidualWorktree } from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useRef, useState, useSyncExternalStore } from "react";
import { useUiTranslation } from "../../hooks/useUiTranslation";
import { formatBytes } from "../../lib/formatBytes";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  AlertDialog,
  AlertDialogPopup,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
} from "../ui/alert-dialog";
import { toastManager } from "../ui/toast";

const activeResidualCleanups = new Set<EnvironmentId>();
const residualCleanupListeners = new Set<() => void>();

function subscribeActiveResidualCleanups(listener: () => void) {
  residualCleanupListeners.add(listener);
  return () => {
    residualCleanupListeners.delete(listener);
  };
}

function setResidualCleanupActive(environmentId: EnvironmentId, active: boolean) {
  const changed = active
    ? !activeResidualCleanups.has(environmentId) &&
      (activeResidualCleanups.add(environmentId), true)
    : activeResidualCleanups.delete(environmentId);
  if (!changed) return;
  for (const listener of residualCleanupListeners) listener();
}

function useResidualCleanupActive(environmentId: EnvironmentId) {
  return useSyncExternalStore(
    subscribeActiveResidualCleanups,
    () => activeResidualCleanups.has(environmentId),
    () => false,
  );
}

export function ResidualWorktreesSettings({ environmentId }: { environmentId: EnvironmentId }) {
  const t = useUiTranslation();
  const [open, setOpen] = useState(false);
  const query = useEnvironmentQuery(
    open ? serverEnvironment.residualWorktrees({ environmentId, input: {} }) : null,
  );
  const allowed = useAtomValue(
    serverEnvironment.removeResidualWorktrees.permissionAtom(environmentId),
  );
  const remove = useAtomCommand(serverEnvironment.removeResidualWorktrees);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [confirmation, setConfirmation] = useState<ReadonlyArray<ResidualWorktree> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busy = useResidualCleanupActive(environmentId);
  const backgroundedCleanupRef = useRef(false);
  const rows = query.data?.directories ?? [];
  const results = query.data?.results ?? [];
  const eligible = rows.filter((row) => row.reason === null);
  const allSelected = eligible.length > 0 && eligible.every((row) => selected.has(row.id));
  const selection = eligible.filter((row) => selected.has(row.id));
  const dismissConfirmation = () => {
    if (busy && !backgroundedCleanupRef.current) {
      backgroundedCleanupRef.current = true;
      toastManager.add({
        type: "info",
        title: t("Cleaning worktrees in the background"),
      });
    }
    setConfirmation(null);
  };
  const clean = async () => {
    if (!confirmation || busy) return;
    const targets = confirmation.map(({ id, fingerprint }) => ({ id, fingerprint }));
    backgroundedCleanupRef.current = false;
    setResidualCleanupActive(environmentId, true);
    setError(null);
    const result = await remove({
      environmentId,
      input: { targets },
    }).finally(() => setResidualCleanupActive(environmentId, false));
    const ranInBackground = backgroundedCleanupRef.current;
    backgroundedCleanupRef.current = false;
    if (result._tag === "Success") {
      setConfirmation(null);
      setSelected(new Set());
      query.refresh();
      if (ranInBackground) {
        const removedCount = result.value.filter((entry) => entry.outcome === "removed").length;
        const failedCount = result.value.filter((entry) => entry.outcome !== "removed").length;
        toastManager.add({
          type: failedCount > 0 ? "warning" : "success",
          title: t("Worktree cleanup finished"),
          description:
            failedCount > 0
              ? t("Shown results: {removed} removed, {kept} retained, {failed} failed", {
                  removed: removedCount,
                  kept: result.value.filter((entry) => entry.outcome === "skipped").length,
                  failed: result.value.filter((entry) => entry.outcome === "failed").length,
                })
              : t("{count} items removed", { count: removedCount }),
        });
      }
    } else if (!isAtomCommandInterrupted(result))
      setError(String(squashAtomCommandFailure(result)));
  };
  return (
    <div className="space-y-3 border-y border-border/50 py-3">
      <Button variant="outline" size="sm" onClick={() => setOpen(!open)} aria-expanded={open}>
        {t("Clean historical leftovers")}
      </Button>
      {open ? (
        <>
          <p className="text-xs text-muted-foreground">
            {t(
              "Unused folders in this environment. Select each folder to permanently delete all its files. Age and local changes do not determine eligibility.",
            )}
          </p>
          <p className="text-xs text-muted-foreground">
            {t("Disk usage is an estimate; shared files may not free the displayed space.")}
          </p>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Button
              variant="ghost"
              size="sm"
              disabled={busy || query.isPending}
              onClick={query.refresh}
            >
              {t("Refresh")}
            </Button>
            {eligible.length > 0 ? (
              <label className="flex min-h-9 items-center gap-2 text-xs text-muted-foreground pointer-coarse:min-h-11">
                <Checkbox
                  checked={allSelected}
                  indeterminate={!allSelected && selection.length > 0}
                  disabled={!allowed || busy || query.isPending}
                  onCheckedChange={(value) =>
                    setSelected((current) => {
                      const next = new Set(current);
                      for (const row of eligible) {
                        if (value) next.add(row.id);
                        else next.delete(row.id);
                      }
                      return next;
                    })
                  }
                />
                {t("Select cleanable ({count})", { count: eligible.length })}
              </label>
            ) : null}
          </div>
          {busy && confirmation === null ? (
            <p role="status" className="text-xs text-muted-foreground">
              {t("Cleaning worktrees in the background...")}
            </p>
          ) : null}
          {query.isPending ? (
            <p role="status" className="text-xs">
              {t("Checking worktrees...")}
            </p>
          ) : null}
          {query.error || error ? (
            <p role="alert" className="wrap-anywhere text-xs text-destructive">
              {query.error ?? error}
            </p>
          ) : null}
          {!query.isPending && !query.error && rows.length === 0 ? (
            <p className="text-xs">{t("No historical leftovers found.")}</p>
          ) : null}
          {rows.map((row) => (
            <div key={row.id} className="space-y-1.5 border-t border-border/50 py-3">
              <label className="flex min-h-9 items-start gap-2.5 pointer-coarse:min-h-11">
                <span className="pt-0.5">
                  <Checkbox
                    checked={selected.has(row.id)}
                    disabled={!allowed || busy || query.isPending || row.reason !== null}
                    onCheckedChange={(value) =>
                      setSelected((current) => {
                        const next = new Set(current);
                        if (value) next.add(row.id);
                        else next.delete(row.id);
                        return next;
                      })
                    }
                  />
                </span>
                <code className="min-w-0 select-text break-all font-mono text-xs leading-5">
                  {row.path}
                </code>
              </label>
              <p className="text-xs text-muted-foreground">
                {t(
                  row.kind === "repository"
                    ? "Independent repository: its Git history will also be deleted."
                    : row.kind === "worktree"
                      ? "Linked worktree"
                      : "Working folder",
                )}{" "}
                · {row.bytes === null ? t("Size unavailable") : formatBytes(row.bytes)}
              </p>
              <p className="wrap-anywhere text-xs text-muted-foreground">
                {row.threads.length === 0
                  ? t("No linked threads")
                  : row.threads
                      .map(
                        (thread) =>
                          `${thread.title} (${t(thread.deleted ? "Deleted thread" : "Thread still exists")})`,
                      )
                      .join(" · ")}
              </p>
              {row.reason ? (
                <p className="wrap-anywhere text-xs text-muted-foreground">{t(row.reason)}</p>
              ) : null}
              {results.some((result) => result.id === row.id && result.outcome === "failed") ? (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!allowed || busy || query.isPending || row.reason !== null}
                  onClick={() => setConfirmation([row])}
                >
                  {t("Retry cleanup")}
                </Button>
              ) : null}
            </div>
          ))}
          <Button
            variant="destructive"
            size="sm"
            disabled={!allowed || busy || query.isPending || selection.length === 0}
            onClick={() => setConfirmation(selection)}
          >
            {t("Permanently delete selected ({count})", { count: selection.length })}
          </Button>
          {!allowed ? (
            <p className="text-xs text-muted-foreground">
              {t("This connection cannot manage worktrees.")}
            </p>
          ) : null}
          {results.map((result) => (
            <p key={result.id} role="status" className="wrap-anywhere text-xs">
              <code>{result.id}</code>: {t(result.detail)}
            </p>
          ))}
        </>
      ) : null}
      <AlertDialog
        open={confirmation !== null}
        onOpenChange={(value) => {
          if (!value) dismissConfirmation();
        }}
      >
        <AlertDialogPopup showCloseButton>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("Permanently delete {count} folders?", { count: confirmation?.length ?? 0 })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t(
                "All source files, local changes, untracked and ignored files will be permanently deleted without a backup or trash. Unused local branches of deleted worktrees and Git history of independent repositories are deleted too. References and running resources are checked again before deletion.",
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="max-h-72 overflow-y-auto px-6 pb-6">
            <ul className="space-y-2 text-xs">
              {confirmation?.map((row) => (
                <li
                  key={row.id}
                  className="space-y-1 rounded-lg border border-border/60 bg-muted/40 px-3 py-2 wrap-anywhere"
                >
                  <p className="select-text break-all font-mono text-xs text-foreground">
                    {row.path}
                  </p>
                  {row.threads.length > 0 ? (
                    <p className="text-muted-foreground">
                      {row.threads
                        .map(
                          (thread) =>
                            `${thread.title} (${t(thread.deleted ? "Deleted thread" : "Thread still exists")})`,
                        )
                        .join(" · ")}
                    </p>
                  ) : null}
                  {row.kind === "repository" ? (
                    <p className="text-destructive">
                      {t("Independent repository: its Git history will also be deleted.")}
                    </p>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
          {error ? (
            <p role="alert" className="px-6 pb-4 text-xs text-destructive">
              {error}
            </p>
          ) : null}
          <AlertDialogFooter>
            <Button variant="outline" onClick={dismissConfirmation}>
              {busy ? t("Continue in background") : t("Cancel")}
            </Button>
            <Button variant="destructive" disabled={!allowed || busy} onClick={() => void clean()}>
              {t(busy ? "Cleaning..." : "Permanently delete")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
}
