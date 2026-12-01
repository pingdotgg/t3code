import { AuthOrchestrationOperateScope, type EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { CopyIcon, FolderOpenIcon, RefreshCwIcon } from "lucide-react";
import { useState } from "react";

import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { type EnvironmentBoardCard, mutateBoard } from "../../state/board";
import { readEnvironmentScope } from "../../state/session";
import { shellEnvironment } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { joinDocPath } from "./boardTasks.logic";

/** Shows a file or folder in the file manager of the machine the board runs on. */
function useShowOnServer() {
  const gt = useGT();
  const openInEditor = useAtomCommand(shellEnvironment.openInEditor, { reportFailure: false });
  return async (environmentId: EnvironmentId, path: string, reveal: boolean) => {
    const failed = (description: string) =>
      toastManager.add(
        stackedThreadToast({ type: "error", title: gt("Could not open the folder"), description }),
      );
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) {
      failed(gt("This connection cannot open files on that machine."));
      return;
    }
    const result = await openInEditor({
      environmentId,
      input: { cwd: path, editor: "file-manager", ...(reveal ? { reveal: true } : {}) },
    });
    if (result._tag !== "Success") failed(gt("The folder may not exist yet."));
  };
}

const copyPath = (path: string) => void writeTextToClipboard(path).catch(() => undefined);

/** Where the card's summary was written, with a way to find it. */
export function CardDocLink({
  card,
  docsDir,
}: {
  readonly card: EnvironmentBoardCard;
  readonly docsDir: string | null;
}) {
  const gt = useGT();
  const show = useShowOnServer();
  if (card.docPath === null || docsDir === null) return null;
  const isFolder = !card.docPath.endsWith(".md");
  const absolute = joinDocPath(docsDir, isFolder ? `${card.docPath}/README.md` : card.docPath);
  return (
    <div className="flex min-w-0 items-center gap-1 text-2xs text-muted-foreground">
      <span className="shrink-0">{gt("Document")}</span>
      <span className="min-w-0 flex-1 truncate font-mono">{card.docPath}</span>
      <Button
        size="icon-xs"
        variant="ghost"
        aria-label={gt("Show the document in its folder")}
        onClick={() => void show(card.environmentId, absolute, true)}
      >
        <FolderOpenIcon />
      </Button>
      <Button
        size="icon-xs"
        variant="ghost"
        aria-label={gt("Copy the document's path")}
        onClick={() => copyPath(absolute)}
      >
        <CopyIcon />
      </Button>
    </div>
  );
}

/** When the day's brief is written on its own, so it is ready when the board is opened. */
export function BriefTimeDialog({
  time,
  onSave,
  onClose,
}: {
  readonly time: string;
  readonly onSave: (time: string) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const [value, setValue] = useState(time);
  const valid = /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="sm:max-w-sm">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            if (valid) onSave(value);
          }}
        >
          <DialogHeader>
            <DialogTitle>{gt("Daily brief")}</DialogTitle>
            <DialogDescription>
              {gt(
                "Once this time has passed each day, AI orders that day's list, so it is ready when you open the board.",
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <Input
              type="time"
              value={value}
              onChange={(event) => setValue(event.target.value)}
              aria-label={gt("Time of the daily brief")}
            />
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              {gt("Cancel")}
            </Button>
            <Button type="submit" disabled={!valid}>
              {gt("Save")}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

/** The document library's folder: open it, write it again, or move it. */
export function BoardDocsDialog({
  environmentId,
  docsDir,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly docsDir: string | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const show = useShowOnServer();
  const [dir, setDir] = useState("");
  const [saving, setSaving] = useState(false);
  const failure = gt("Could not update the document library");
  const run = async (mutation: Parameters<typeof mutateBoard>[1]) => {
    setSaving(true);
    const landed = await mutateBoard(environmentId, mutation, failure);
    setSaving(false);
    return landed;
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="sm:max-w-lg">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            const next = dir.trim();
            if (next.length === 0 || next === docsDir) return;
            void run({ type: "docs.setDir", dir: next }).then((landed) => {
              if (landed) onClose();
            });
          }}
        >
          <DialogHeader>
            <DialogTitle>{gt("Document library")}</DialogTitle>
            <DialogDescription>
              {gt(
                "Every requirement, task and finished card is written here as Markdown, so you and other AI clients can read what was done and why.",
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            {/* Where it is now, with what acts on it; where to move it is a field of its own. */}
            <div className="flex flex-col gap-4 text-sm">
              <div className="flex flex-col gap-1.5">
                <span className="text-muted-foreground">{gt("Current folder")}</span>
                <div className="flex min-w-0 items-center gap-1.5 rounded-lg border border-border bg-secondary/50 px-2.5 py-1.5">
                  <span className="min-w-0 flex-1 truncate font-mono text-xs">
                    {docsDir ?? gt("Not set", { $context: "no document folder chosen" })}
                  </span>
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label={gt("Open the folder")}
                    disabled={docsDir === null}
                    onClick={() => docsDir !== null && void show(environmentId, docsDir, false)}
                  >
                    <FolderOpenIcon />
                  </Button>
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label={gt("Copy path")}
                    disabled={docsDir === null}
                    onClick={() => docsDir !== null && copyPath(docsDir)}
                  >
                    <CopyIcon />
                  </Button>
                </div>
              </div>
              <label className="flex flex-col gap-1.5">
                <span className="text-muted-foreground">{gt("Move to")}</span>
                <Input
                  value={dir}
                  placeholder={docsDir ?? ""}
                  onChange={(event) => setDir(event.target.value)}
                  aria-label={gt("Move to")}
                />
              </label>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={saving}
                  onClick={() => void run({ type: "docs.rebuild" })}
                >
                  <RefreshCwIcon />
                  {gt("Write everything again")}
                </Button>
                <span className="text-xs text-muted-foreground">
                  {gt("Only the Notes section at the end of each file is kept.")}
                </span>
              </div>
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              disabled={saving}
              onClick={() =>
                void run({ type: "docs.setDir", dir: null }).then((landed) => {
                  if (landed) onClose();
                })
              }
            >
              {gt("Use the default folder")}
            </Button>
            <Button type="button" variant="outline" onClick={onClose}>
              {gt("Close")}
            </Button>
            <Button
              type="submit"
              disabled={saving || dir.trim().length === 0 || dir.trim() === docsDir}
            >
              {gt("Move here")}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
