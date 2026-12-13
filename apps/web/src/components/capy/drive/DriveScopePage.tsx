import { DRIVE_WRITE_MAX_BYTES, type DriveFile, type EnvironmentId } from "@t3tools/contracts";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { CopyIcon, FilePlusIcon, SearchIcon, UploadIcon, XIcon } from "lucide-react";
import { useRef, useState, type CSSProperties, type DragEvent } from "react";

import { useCopyToClipboard } from "../../../hooks/useCopyToClipboard";
import { cn } from "../../../lib/utils";
import { useEnvironmentQuery } from "../../../state/query";
import { useAtomCommand } from "../../../state/use-atom-command";
import { toastManager } from "../../ui/toast";
import { CapyRefreshButton, CapyTextButton } from "../CapyListKit";
import { CapyEmpty, CapyIconButton, CapyPageHeader, CapyPageShell } from "../CapyPage";
import { DriveFilePreview } from "./DriveFilePreview";
import { DriveAge, DriveFileIcon, DRIVE_TABLE_HEAD_CLASS } from "./DriveTable";
import { cleanDrivePath, fileFolder, fileName, readFileAsBase64 } from "./driveFiles";
import { useDriveScopes } from "./driveScopes";
import { driveListFiles, driveWriteFile } from "./driveState";

const FILE_COLUMNS: CSSProperties = {
  gridTemplateColumns: "minmax(0,1fr) minmax(4.5rem,auto) minmax(5.5rem,auto)",
};

/** One drive scope: its files, where agents find them, and a preview of the open file. */
export function DriveScopePage() {
  const gt = useGT();
  const navigate = useNavigate();
  const params = useParams({ from: "/_chat/drive_/$environment/$scope" });
  const search = useSearch({ from: "/_chat/drive_/$environment/$scope" });
  const environmentId = params.environment as EnvironmentId;
  const scope = params.scope;
  const { rows } = useDriveScopes(environmentId);
  const row = rows.find((candidate) => candidate.scope === scope);
  const files = useEnvironmentQuery(driveListFiles({ environmentId, input: { scope } }));
  const writeFile = useAtomCommand(driveWriteFile);
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const uploadRef = useRef<HTMLInputElement>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [text, setText] = useState("");
  const [newName, setNewName] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState(false);

  const scopePath = files.data?.path ?? null;
  const needle = text.trim().toLowerCase();
  const visible = (files.data?.files ?? []).filter((file) =>
    needle === "" ? true : file.path.toLowerCase().includes(needle),
  );

  const openFile = (path: string | undefined) =>
    void navigate({
      to: "/drive/$environment/$scope",
      params: { environment: environmentId, scope },
      search: { file: path },
    });

  const upload = async (picked: ReadonlyArray<File>) => {
    setUploading(true);
    for (const file of picked) {
      if (file.size > DRIVE_WRITE_MAX_BYTES) {
        toastManager.add({
          type: "error",
          title: gt`${{ name: file.name }} is too large`,
          description: gt`Files up to ${{ size: formatBytes(DRIVE_WRITE_MAX_BYTES) }} can be uploaded.`,
        });
        continue;
      }
      const contents = await readFileAsBase64(file);
      await writeFile({
        environmentId,
        input: { scope, path: file.name, contents, encoding: "base64" },
      });
    }
    setUploading(false);
    files.refresh();
  };

  const createFile = async () => {
    const path = cleanDrivePath(newName ?? "");
    if (path === null) return;
    const result = await writeFile({
      environmentId,
      input: { scope, path, contents: "", createOnly: true },
    });
    if (result._tag !== "Success") return;
    setNewName(null);
    files.refresh();
    openFile(result.value.path);
  };

  const onDrop = (event: DragEvent) => {
    event.preventDefault();
    setDragging(false);
    if (event.dataTransfer.files.length > 0) void upload([...event.dataTransfer.files]);
  };

  const renderRow = (file: DriveFile) => {
    const folder = fileFolder(file.path);
    const selected = search.file === file.path;
    return (
      <button
        key={file.path}
        type="button"
        onClick={() => openFile(selected ? undefined : file.path)}
        className={cn(
          "grid h-11 w-full min-w-0 items-center gap-4 rounded-md px-2 text-left text-ui outline-hidden hover:bg-accent focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset",
          selected && "bg-accent",
        )}
        style={FILE_COLUMNS}
      >
        <span className="flex min-w-0 items-center gap-2.5">
          <DriveFileIcon path={file.path} className="size-4 shrink-0 text-muted-foreground" />
          <span className="truncate font-medium text-foreground">{fileName(file.path)}</span>
          {folder ? <span className="truncate text-xs text-muted-foreground">{folder}</span> : null}
        </span>
        <span className="text-right text-xs text-muted-foreground tabular-nums">
          {formatBytes(file.byteLength)}
        </span>
        <span className="text-xs text-muted-foreground">
          <DriveAge timestamp={file.updatedAt} />
        </span>
      </button>
    );
  };

  return (
    <CapyPageShell>
      <CapyPageHeader
        crumbs={[
          {
            id: "drive",
            label: gt`Drive`,
            onClick: () => void navigate({ to: "/drive", search: { env: undefined } }),
          },
        ]}
        title={row?.label ?? scope}
        actions={
          <>
            <CapyIconButton
              label={gt`Search files`}
              icon={SearchIcon}
              active={searchOpen}
              onClick={() => setSearchOpen((value) => !value)}
            />
            <CapyRefreshButton
              label={gt`Refresh`}
              refreshing={files.isPending}
              onRefresh={files.refresh}
            />
            <CapyIconButton
              label={gt`New file`}
              icon={FilePlusIcon}
              onClick={() => setNewName((value) => (value === null ? "" : null))}
            />
            <CapyIconButton
              label={uploading ? gt`Uploading` : gt`Upload files`}
              icon={UploadIcon}
              onClick={() => uploadRef.current?.click()}
            />
            <input
              ref={uploadRef}
              type="file"
              multiple
              hidden
              onChange={(event) => {
                const picked = [...(event.currentTarget.files ?? [])];
                event.currentTarget.value = "";
                if (picked.length > 0) void upload(picked);
              }}
            />
          </>
        }
      />
      <div className="flex min-h-0 flex-1">
        <div
          className={cn(
            "flex min-h-0 min-w-0 flex-col overflow-y-auto px-4 pt-3 pb-6",
            search.file ? "w-2/5 shrink-0 border-r border-border" : "flex-1",
            dragging && "bg-accent/40",
          )}
          onDragOver={(event) => {
            if (!event.dataTransfer.types.includes("Files")) return;
            event.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={onDrop}
        >
          {scopePath ? (
            <div className="mb-3 flex min-h-9 items-center gap-2 rounded-md bg-capy-section px-3 text-xs text-muted-foreground">
              <span className="min-w-0 flex-1 truncate">
                {gt`Agents can read and write this drive at ${{ path: scopePath }}`}
              </span>
              <button
                type="button"
                onClick={() => copyToClipboard(scopePath, undefined)}
                className="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 font-medium hover:bg-accent hover:text-foreground"
              >
                <CopyIcon aria-hidden className="size-3" />
                {isCopied ? gt`Copied` : gt`Copy path`}
              </button>
            </div>
          ) : null}
          {searchOpen ? (
            <div className="mb-2 flex h-8 items-center gap-2 rounded-md border border-border bg-card px-3 focus-within:ring-1 focus-within:ring-ring focus-within:ring-inset">
              <SearchIcon aria-hidden className="size-3.5 text-muted-foreground" />
              <input
                autoFocus
                value={text}
                onChange={(event) => setText(event.currentTarget.value)}
                placeholder={gt`Search files`}
                className="min-w-0 flex-1 bg-transparent text-ui outline-none"
              />
            </div>
          ) : null}
          {newName !== null ? (
            <form
              className="mb-2 flex items-center gap-1.5"
              onSubmit={(event) => {
                event.preventDefault();
                void createFile();
              }}
            >
              <input
                autoFocus
                value={newName}
                onChange={(event) => setNewName(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") setNewName(null);
                }}
                placeholder={gt`File name, like notes.md`}
                className="h-7 min-w-0 flex-1 rounded-md border border-border bg-card px-2.5 text-ui outline-none focus:ring-1 focus:ring-ring focus:ring-inset"
              />
              <CapyTextButton
                disabled={cleanDrivePath(newName) === null}
                onClick={() => void createFile()}
              >
                {gt({ context: "button that creates a new file" })`Create`}
              </CapyTextButton>
              <CapyIconButton label={gt`Cancel`} icon={XIcon} onClick={() => setNewName(null)} />
            </form>
          ) : null}
          <div className={DRIVE_TABLE_HEAD_CLASS} style={FILE_COLUMNS}>
            <span>{gt({ context: "drive table column" })`Name`}</span>
            <span className="text-right">{gt({ context: "drive table column" })`Size`}</span>
            <span>{gt({ context: "drive table column" })`Updated`}</span>
          </div>
          <div className="flex h-8 items-center gap-2 rounded-md bg-capy-section px-2 text-ui font-medium">
            <span className="text-foreground">
              {gt({ context: "drive group header: the files in this drive" })`Files`}
            </span>
            <span className="text-muted-foreground tabular-nums">{visible.length}</span>
          </div>
          {files.error && files.data === null ? (
            <CapyEmpty>{files.error}</CapyEmpty>
          ) : visible.length === 0 ? (
            <CapyEmpty>
              {needle
                ? gt`No files match`
                : files.data === null
                  ? gt`Loading files`
                  : gt`No files yet. Upload some, drop them here, or ask a thread to save files to this drive.`}
            </CapyEmpty>
          ) : (
            <div className="flex flex-col py-1">{visible.map(renderRow)}</div>
          )}
          {files.data?.truncated ? (
            <p className="px-2 pt-2 text-xs text-muted-foreground">
              {gt`Showing the first ${{ count: visible.length }} files.`}
            </p>
          ) : null}
        </div>
        {search.file ? (
          <DriveFilePreview
            key={search.file}
            environmentId={environmentId}
            scope={scope}
            scopePath={scopePath}
            path={search.file}
            onClose={() => openFile(undefined)}
            onChanged={files.refresh}
          />
        ) : null}
      </div>
    </CapyPageShell>
  );
}
