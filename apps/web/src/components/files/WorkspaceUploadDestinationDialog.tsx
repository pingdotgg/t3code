import {
  formatWorkspaceUploadBytes,
  validateUploadTargetDirectory,
  type WorkspaceUploadCandidate,
} from "@t3tools/client-runtime/state/workspace-uploads";
import type { EnvironmentId } from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import { FileUpIcon, FolderPlusIcon, FolderUpIcon } from "lucide-react";
import { useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogAction,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";

import { candidatesFromFileList, type ExtractedDroppedWorkspaceFiles } from "./fileTreeUploadDrop";
import { WorkspaceUploadInput } from "./FileUploadControls";
import { WorkspaceFolderBrowser } from "./WorkspaceFolderBrowser";

export interface PendingWorkspaceUploadDestination {
  readonly id: number;
  readonly initialDirectory: string;
  readonly extracted: ExtractedDroppedWorkspaceFiles | null;
}

function UploadSummarySection(props: {
  readonly candidates: ReadonlyArray<WorkspaceUploadCandidate<File>>;
  readonly onPickFiles: () => void;
  readonly onPickFolder: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const totalBytes = props.candidates.reduce((sum, item) => sum + Math.max(0, item.sizeBytes), 0);
  const samplePaths = props.candidates.slice(0, 3).map((item) => item.relativePath);
  const remainingCount = Math.max(0, props.candidates.length - samplePaths.length);

  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border/70 bg-muted/25 px-3 py-2 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium text-foreground">
          {props.candidates.length > 0
            ? gt("{count, plural, one {{count} file ({size})} other {{count} files ({size})}}", {
                count: props.candidates.length,
                size: formatWorkspaceUploadBytes(totalBytes, messages),
              })
            : gt("No files selected yet")}
        </span>
        <div className="flex items-center gap-1.5">
          <Button type="button" size="xs" variant="outline" onClick={props.onPickFiles}>
            <FileUpIcon className="size-3" />
            <T>Choose files…</T>
          </Button>
          <Button type="button" size="xs" variant="outline" onClick={props.onPickFolder}>
            <FolderUpIcon className="size-3" />
            <T>Choose folder…</T>
          </Button>
        </div>
      </div>
      {samplePaths.length > 0 ? (
        <ul className="space-y-0.5 font-mono text-2xs text-muted-foreground">
          {samplePaths.map((path) => (
            <li key={path} dir="ltr" className="truncate">
              {path}
            </li>
          ))}
          {remainingCount > 0 ? (
            <li className="font-sans">
              <T>
                +<Var>{remainingCount}</Var> more
              </T>
            </li>
          ) : null}
        </ul>
      ) : null}
    </div>
  );
}

function NewSubfolderInputRow(props: {
  readonly baseDirectory: string;
  readonly onApply: (combinedDirectory: string) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);

  const apply = () => {
    const result = validateUploadTargetDirectory(name, messages);
    if (!result.ok) {
      setError(result.reason);
      return;
    }
    if (!result.normalized) {
      setError(gt("Enter a folder name."));
      return;
    }
    props.onApply(
      props.baseDirectory ? `${props.baseDirectory}/${result.normalized}` : result.normalized,
    );
  };

  return (
    <div className="space-y-1 rounded-lg border border-border/70 bg-muted/20 p-2">
      <div className="flex items-center gap-1.5">
        <Input
          font="mono"
          size="compact"
          aria-label={gt("New subfolder name")}
          placeholder={gt("e.g. uploads/2027")}
          value={name}
          spellCheck={false}
          onChange={(event) => {
            setName(event.target.value);
            setError(null);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              apply();
            }
          }}
        />
        <Button type="button" size="xs" variant="outline" onClick={apply}>
          <T>Use</T>
        </Button>
      </div>
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function DestinationDialogBody(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly projectName: string;
  readonly destination: PendingWorkspaceUploadDestination;
  readonly onConfirm: (targetDirectory: string, extracted: ExtractedDroppedWorkspaceFiles) => void;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [targetInput, setTargetInput] = useState(props.destination.initialDirectory);
  const [staged, setStaged] = useState<ExtractedDroppedWorkspaceFiles>(
    () =>
      props.destination.extracted ?? { candidates: [], skippedGitCount: 0, unreadablePaths: [] },
  );
  const [creatingSubfolder, setCreatingSubfolder] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);

  const validation = validateUploadTargetDirectory(targetInput, messages);
  const canSubmit = validation.ok && staged.candidates.length > 0;
  const handleFilesPicked = (files: ReadonlyArray<File>) =>
    setStaged({
      candidates: candidatesFromFileList(files),
      skippedGitCount: 0,
      unreadablePaths: [],
    });
  const handleSubmit = () => {
    if (validation.ok && staged.candidates.length > 0)
      props.onConfirm(validation.normalized, staged);
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <T>Upload to workspace folder</T>
        </DialogTitle>
        <DialogDescription>
          <T>
            Confirm or edit the destination path. Missing subfolders are created automatically on
            upload.
          </T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel scrollFade={false}>
        <WorkspaceUploadInput ref={fileInputRef} onFilesPicked={handleFilesPicked} />
        <WorkspaceUploadInput ref={folderInputRef} directory onFilesPicked={handleFilesPicked} />
        <UploadSummarySection
          candidates={staged.candidates}
          onPickFiles={() => fileInputRef.current?.click()}
          onPickFolder={() => folderInputRef.current?.click()}
        />
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor="workspace-upload-target-directory"
              className="text-xs font-medium text-foreground"
            >
              <T>Target directory</T>
            </label>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => setCreatingSubfolder((open) => !open)}
            >
              <FolderPlusIcon className="size-3.5" />
              <T>New subfolder</T>
            </Button>
          </div>
          <Input
            id="workspace-upload-target-directory"
            font="mono"
            size="sm"
            aria-invalid={!validation.ok}
            value={targetInput}
            placeholder={gt(". (workspace root)")}
            spellCheck={false}
            onChange={(event) => setTargetInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && canSubmit) {
                event.preventDefault();
                handleSubmit();
              }
            }}
          />
          {!validation.ok ? (
            <p role="alert" className="text-xs text-destructive">
              {validation.reason}
            </p>
          ) : validation.normalized ? (
            <p className="text-2xs text-muted-foreground">
              {gt("Uploads into {folder} (created if missing).", { folder: validation.normalized })}
            </p>
          ) : (
            <p className="text-2xs text-muted-foreground">
              <T>Uploads into workspace root.</T>
            </p>
          )}
          {creatingSubfolder ? (
            <NewSubfolderInputRow
              baseDirectory={validation.ok ? validation.normalized : ""}
              onApply={(combined) => {
                setTargetInput(combined);
                setCreatingSubfolder(false);
              }}
            />
          ) : null}
        </div>
        <WorkspaceFolderBrowser
          environmentId={props.environmentId}
          cwd={props.cwd}
          projectName={props.projectName}
          initialDirectory={props.destination.initialDirectory}
          selectedDirectory={validation.ok ? validation.normalized : null}
          onSelectDirectory={setTargetInput}
        />
      </DialogPanel>
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={props.onCancel}>
          <T>Cancel</T>
        </Button>
        <DialogAction type="button" disabled={!canSubmit} onClick={handleSubmit}>
          <T>Upload</T>
        </DialogAction>
      </DialogFooter>
    </>
  );
}

export function WorkspaceUploadDestinationDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly projectName: string;
  readonly destination: PendingWorkspaceUploadDestination | null;
  readonly onConfirm: (targetDirectory: string, extracted: ExtractedDroppedWorkspaceFiles) => void;
  readonly onCancel: () => void;
}) {
  const open = props.destination !== null;
  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && open) props.onCancel();
      }}
    >
      <DialogPopup>
        {props.destination !== null ? (
          <DestinationDialogBody
            key={props.destination.id}
            environmentId={props.environmentId}
            cwd={props.cwd}
            projectName={props.projectName}
            destination={props.destination}
            onConfirm={props.onConfirm}
            onCancel={props.onCancel}
          />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}
