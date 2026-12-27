import type {
  GitHistoryMutationAction,
  GitHistoryMutationResult,
  GitHistoryWorkingTree,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { AlertTriangleIcon, BotIcon } from "lucide-react";
import { useComposerDraftStore } from "~/composerDraftStore";
import { selectPopoutWindowEntry, usePopoutStore } from "~/popout/popoutStore";
import { focusMainWindowWorkspace } from "~/popout/popoutWindows";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { activeGitComposerTargetAtom, type HistoryTarget } from "./windows";

type GitConflictInfo = NonNullable<GitHistoryWorkingTree["conflict"]>;

interface ConflictBannerProps {
  readonly target: HistoryTarget;
  readonly conflict: GitConflictInfo | null;
  readonly canMutate: boolean;
  readonly pending: boolean;
  readonly runMutation: (
    action: GitHistoryMutationAction,
    options?: { readonly silentError?: boolean; readonly successMessage?: string },
  ) => Promise<GitHistoryMutationResult | null>;
  readonly onInspectFile?: ((path: string) => void) | undefined;
}

function sendConflictsToMainComposer(
  target: HistoryTarget,
  conflict: GitConflictInfo,
  missingThreadTitle: string,
  addedTitle: string,
): void {
  const candidateRef =
    appAtomRegistry.get(activeGitComposerTargetAtom) ??
    selectPopoutWindowEntry(usePopoutStore.getState(), "right-panel").lastActiveRef;
  const activeRef =
    candidateRef && candidateRef.environmentId === target.environmentId ? candidateRef : null;
  if (!activeRef) {
    toastManager.add({ type: "error", title: missingThreadTitle });
    return;
  }
  const draftStore = useComposerDraftStore.getState();
  const composerTarget = draftStore.getDraftIdByRef(activeRef) ?? activeRef;
  const existing = draftStore.getComposerDraft(composerTarget)?.prompt?.trim() ?? "";
  const fileLines = conflict.files.map((filePath) => `- @${filePath}`).join("\n");
  const conflictPrompt = [
    `Resolve the Git ${conflict.operation} conflicts in ${target.cwd}:`,
    fileLines || "- Check current Git status and finish the paused operation.",
  ].join("\n");
  draftStore.setPrompt(
    composerTarget,
    existing ? `${existing}\n\n${conflictPrompt}` : conflictPrompt,
  );
  focusMainWindowWorkspace("composer");
  toastManager.add({ type: "success", title: addedTitle });
}

export function ConflictBanner({
  target,
  conflict,
  canMutate,
  pending,
  runMutation,
  onInspectFile,
}: ConflictBannerProps) {
  const gt = useGT();
  if (!conflict) return null;

  const operationLabel =
    conflict.operation === "merge"
      ? gt("Merge in progress")
      : conflict.operation === "rebase"
        ? gt("Rebase in progress")
        : gt("Cherry-pick in progress");

  return (
    <section
      aria-label={gt("Git conflict resolution")}
      className="flex shrink-0 flex-col gap-2 border-b border-destructive/30 bg-destructive/10 px-3 py-2 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 font-semibold text-destructive">
          <AlertTriangleIcon size={14} aria-hidden />
          <span>{operationLabel}</span>
          <span className="font-normal text-foreground/80">
            {conflict.files.length > 0
              ? gt("{count} conflicted files", { count: conflict.files.length })
              : gt("All conflicts resolved. Ready to continue.")}
          </span>
        </div>

        <ConflictHeaderActions
          conflict={conflict}
          canMutate={canMutate}
          pending={pending}
          onAskAi={() =>
            sendConflictsToMainComposer(
              target,
              conflict,
              gt("Open a thread in the main window first to send conflict context to AI."),
              gt("Added conflict files to the active thread composer."),
            )
          }
          runMutation={runMutation}
        />
      </div>

      {conflict.files.length > 0 ? (
        <ConflictFilesList
          files={conflict.files}
          canMutate={canMutate}
          pending={pending}
          onInspectFile={onInspectFile}
          runMutation={runMutation}
        />
      ) : null}
    </section>
  );
}

function ConflictHeaderActions(props: {
  readonly conflict: GitConflictInfo;
  readonly canMutate: boolean;
  readonly pending: boolean;
  readonly onAskAi: () => void;
  readonly runMutation: ConflictBannerProps["runMutation"];
}) {
  const gt = useGT();
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Button type="button" size="xs" variant="outline" onClick={props.onAskAi}>
        <BotIcon aria-hidden />
        {gt("Ask AI in Active Thread")}
      </Button>
      {props.canMutate ? (
        <>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={props.pending}
            onClick={() => void props.runMutation({ kind: "conflictResolve", operation: "abort" })}
          >
            {gt("Abort")}
          </Button>
          <Button
            type="button"
            size="xs"
            disabled={props.pending || props.conflict.files.length > 0}
            onClick={() =>
              void props.runMutation({ kind: "conflictResolve", operation: "continue" })
            }
          >
            {gt("Continue")}
          </Button>
        </>
      ) : null}
    </div>
  );
}

function ConflictFilesList(props: {
  readonly files: readonly string[];
  readonly canMutate: boolean;
  readonly pending: boolean;
  readonly onInspectFile?: ((path: string) => void) | undefined;
  readonly runMutation: ConflictBannerProps["runMutation"];
}) {
  const gt = useGT();
  return (
    <div className="max-h-28 overflow-auto divide-y rounded border border-border/60 bg-background/80">
      {props.files.map((filePath) => (
        <div key={filePath} className="flex items-center justify-between gap-2 px-2.5 py-1">
          <button
            type="button"
            onClick={() => props.onInspectFile?.(filePath)}
            className="min-w-0 flex-1 truncate text-left font-mono text-2xs hover:underline"
          >
            {filePath}
          </button>
          {props.canMutate ? (
            <div className="flex shrink-0 items-center gap-1">
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={props.pending}
                onClick={() =>
                  void props.runMutation({
                    kind: "conflictResolve",
                    operation: "accept-ours",
                    path: filePath,
                  })
                }
              >
                {gt("Accept Yours")}
              </Button>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={props.pending}
                onClick={() =>
                  void props.runMutation({
                    kind: "conflictResolve",
                    operation: "accept-theirs",
                    path: filePath,
                  })
                }
              >
                {gt("Accept Theirs")}
              </Button>
            </div>
          ) : null}
        </div>
      ))}
    </div>
  );
}
