import type {
  GitHistoryFile,
  GitHistoryMutationAction,
  GitHistoryMutationResult,
  GitStashEntry,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ExternalLinkIcon } from "lucide-react";
import { useState } from "react";
import { cn } from "~/lib/utils";
import { gitHistory } from "~/state/gitHistory";
import { useEnvironmentQuery } from "~/state/query";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { gitFileStatusMeta } from "./fileTreeModel";
import { openGitHistoryWindow, type HistoryTarget } from "./windows";

export type StashModalMode = "save" | "list" | null;

interface StashDialogProps {
  readonly mode: StashModalMode;
  readonly onClose: () => void;
  readonly target: HistoryTarget;
  readonly stashes: readonly GitStashEntry[];
  readonly canMutate: boolean;
  readonly pending: boolean;
  readonly runMutation: (
    action: GitHistoryMutationAction,
    options?: { readonly silentError?: boolean; readonly successMessage?: string },
  ) => Promise<GitHistoryMutationResult | null>;
}

export function StashDialog(props: StashDialogProps) {
  return (
    <Dialog
      open={props.mode !== null}
      onOpenChange={(open) => {
        if (!open && !props.pending) props.onClose();
      }}
    >
      {props.mode ? (
        <DialogPopup>
          {props.mode === "save" ? (
            <StashSaveForm
              pending={props.pending}
              onClose={props.onClose}
              runMutation={props.runMutation}
            />
          ) : (
            <UnstashBrowser
              target={props.target}
              stashes={props.stashes}
              canMutate={props.canMutate}
              pending={props.pending}
              onClose={props.onClose}
              runMutation={props.runMutation}
            />
          )}
        </DialogPopup>
      ) : null}
    </Dialog>
  );
}

function StashSaveForm(props: {
  readonly pending: boolean;
  readonly onClose: () => void;
  readonly runMutation: StashDialogProps["runMutation"];
}) {
  const gt = useGT();
  const [message, setMessage] = useState("");
  const [includeUntracked, setIncludeUntracked] = useState(true);
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void props
          .runMutation({
            kind: "stashSave",
            ...(message.trim() ? { message: message.trim() } : {}),
            includeUntracked,
          })
          .then((res) => {
            if (res?.status === "ok") props.onClose();
          });
      }}
    >
      <DialogHeader>
        <DialogTitle>{gt("Stash Changes")}</DialogTitle>
        <DialogDescription>
          {gt("Save uncommitted modifications to the Git stash stack.")}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <label className="grid gap-1.5 text-xs font-medium">
          {gt("Message (optional)")}
          <Input
            autoFocus
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            placeholder={gt("WIP description")}
          />
        </label>
        <label className="flex items-center gap-2 text-xs">
          <Checkbox
            checked={includeUntracked}
            onCheckedChange={(val) => setIncludeUntracked(Boolean(val))}
          />
          <span>{gt("Include untracked files (--include-untracked)")}</span>
        </label>
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button variant="outline" size="sm" />}>{gt("Cancel")}</DialogClose>
        <Button type="submit" size="sm" disabled={props.pending}>
          {gt("Create Stash")}
        </Button>
      </DialogFooter>
    </form>
  );
}

function UnstashBrowser(props: {
  readonly target: HistoryTarget;
  readonly stashes: readonly GitStashEntry[];
  readonly canMutate: boolean;
  readonly pending: boolean;
  readonly onClose: () => void;
  readonly runMutation: StashDialogProps["runMutation"];
}) {
  const gt = useGT();
  const [selectedRef, setSelectedRef] = useState<string | null>(props.stashes[0]?.ref ?? null);
  const activeRef =
    selectedRef && props.stashes.some((item) => item.ref === selectedRef)
      ? selectedRef
      : (props.stashes[0]?.ref ?? null);

  const hasStashFilesAtom = typeof gitHistory.stashFiles === "function";
  const filesQuery = useEnvironmentQuery(
    hasStashFilesAtom && activeRef
      ? gitHistory.stashFiles({
          environmentId: props.target.environmentId,
          input: { cwd: props.target.cwd, stashRef: activeRef },
        })
      : null,
  );

  return (
    <>
      <DialogHeader>
        <DialogTitle>{gt("Unstash Changes")}</DialogTitle>
        <DialogDescription>
          {props.stashes.length === 0
            ? gt("No stashes found in this repository.")
            : gt("Inspect, apply, pop, or drop saved stashes.")}
        </DialogDescription>
      </DialogHeader>
      {props.stashes.length > 0 ? (
        <DialogPanel>
          <div className="max-h-40 overflow-auto divide-y rounded border">
            {props.stashes.map((stash) => (
              <button
                key={stash.ref}
                type="button"
                aria-pressed={activeRef === stash.ref}
                onClick={() => setSelectedRef(stash.ref)}
                className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-xs hover:bg-accent aria-pressed:bg-accent"
              >
                <span className="truncate font-medium">{stash.message}</span>
                <code className="shrink-0 text-2xs text-muted-foreground">{stash.ref}</code>
              </button>
            ))}
          </div>
          {activeRef ? (
            <StashFilesPreview
              target={props.target}
              stashRef={activeRef}
              files={filesQuery.data?.files ?? []}
              truncated={Boolean(filesQuery.data?.truncated)}
            />
          ) : null}
        </DialogPanel>
      ) : null}
      <UnstashFooter
        activeRef={activeRef}
        canMutate={props.canMutate}
        pending={props.pending}
        onClose={props.onClose}
        runMutation={props.runMutation}
      />
    </>
  );
}

function StashFilesPreview(props: {
  readonly target: HistoryTarget;
  readonly stashRef: string;
  readonly files: readonly GitHistoryFile[];
  readonly truncated: boolean;
}) {
  const gt = useGT();
  const openStashDiff = (filePath: string) => {
    openGitHistoryWindow(props.target, {
      compare: {
        files: props.files,
        path: filePath,
        stashRef: props.stashRef,
        titleLabel: props.stashRef,
        truncated: props.truncated,
      },
      path: filePath,
    });
  };
  return (
    <div className="grid gap-1.5">
      <div className="flex items-center justify-between text-xs font-medium">
        <span>{gt("Files in {stash}", { stash: props.stashRef })}</span>
        {props.files[0] ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => openStashDiff(props.files[0]!.path)}
          >
            <ExternalLinkIcon aria-hidden />
            {gt("Inspect Diff")}
          </Button>
        ) : null}
      </div>
      <div className="max-h-36 overflow-auto rounded border py-1 text-xs">
        {props.files.map((file) => {
          const meta = gitFileStatusMeta(file.status);
          return (
            <button
              key={file.path}
              type="button"
              onClick={() => openStashDiff(file.path)}
              className="flex w-full items-center gap-2 px-2.5 py-1 text-left hover:bg-accent"
            >
              <span className={cn("w-4 font-mono font-semibold", meta.className)}>{meta.code}</span>
              <span dir="ltr" className="truncate">
                {file.path}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function UnstashFooter(props: {
  readonly activeRef: string | null;
  readonly canMutate: boolean;
  readonly pending: boolean;
  readonly onClose: () => void;
  readonly runMutation: StashDialogProps["runMutation"];
}) {
  const gt = useGT();
  return (
    <DialogFooter>
      <DialogClose render={<Button variant="outline" size="sm" />}>{gt("Close")}</DialogClose>
      {props.canMutate && props.activeRef ? (
        <>
          <Button
            type="button"
            size="sm"
            variant="destructive"
            disabled={props.pending}
            onClick={() =>
              void props.runMutation({
                kind: "stashAction",
                operation: "drop",
                stashRef: props.activeRef!,
              })
            }
          >
            {gt("Drop")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={props.pending}
            onClick={() =>
              void props
                .runMutation({
                  kind: "stashAction",
                  operation: "apply",
                  stashRef: props.activeRef!,
                })
                .then((res) => {
                  if (res?.status === "ok") props.onClose();
                })
            }
          >
            {gt("Apply")}
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={props.pending}
            onClick={() =>
              void props
                .runMutation({
                  kind: "stashAction",
                  operation: "pop",
                  stashRef: props.activeRef!,
                })
                .then((res) => {
                  if (res?.status === "ok") props.onClose();
                })
            }
          >
            {gt("Pop")}
          </Button>
        </>
      ) : null}
    </DialogFooter>
  );
}
