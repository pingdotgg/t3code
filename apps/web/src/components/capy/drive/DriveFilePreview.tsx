import type { EnvironmentId } from "@t3tools/contracts";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { useGT } from "gt-react";
import { CopyIcon, PencilIcon, Trash2Icon, XIcon } from "lucide-react";
import { useState } from "react";

import { useAssetUrlState } from "../../../assets/assetUrls";
import { requestConfirmDialog } from "../../../confirmDialog";
import { useCopyToClipboard } from "../../../hooks/useCopyToClipboard";
import { useEnvironmentQuery } from "../../../state/query";
import { useAtomCommand } from "../../../state/use-atom-command";
import ChatMarkdown from "../../ChatMarkdown";
import { CapyTextButton } from "../CapyListKit";
import { CapyEmpty, CapyIconButton } from "../CapyPage";
import { DriveAge, DriveFileIcon } from "./DriveTable";
import { fileName, isImagePath, isMarkdownPath } from "./driveFiles";
import { driveDeleteFile, driveReadFile, driveWriteFile } from "./driveState";

/** One drive file: rendered markdown, text, or an image, with edit and delete. */
export function DriveFilePreview({
  environmentId,
  scope,
  scopePath,
  path,
  onClose,
  onChanged,
}: {
  environmentId: EnvironmentId;
  scope: string;
  scopePath: string | null;
  path: string;
  onClose: () => void;
  onChanged: () => void;
}) {
  const gt = useGT();
  const file = useEnvironmentQuery(driveReadFile({ environmentId, input: { scope, path } }));
  const writeFile = useAtomCommand(driveWriteFile);
  const deleteFile = useAtomCommand(driveDeleteFile);
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const image = useAssetUrlState(
    environmentId,
    scopePath !== null && isImagePath(path)
      ? { _tag: "draft-workspace-file", cwd: scopePath, path }
      : null,
    file.data?.updatedAt ?? null,
  );
  const imageUrl = image._tag === "Success" ? image.url : null;
  const data = file.data;
  const absolutePath = scopePath === null ? path : `${scopePath}/${path}`;

  const save = async () => {
    if (draft === null) return;
    setSaving(true);
    const result = await writeFile({ environmentId, input: { scope, path, contents: draft } });
    setSaving(false);
    if (result._tag !== "Success") return;
    setDraft(null);
    file.refresh();
    onChanged();
  };

  const remove = async () => {
    const confirmed = await requestConfirmDialog(
      gt`Delete ${{ name: fileName(path) }}?
Threads that use this file will no longer find it.`,
      { variant: "destructive" },
    );
    if (confirmed !== true) return;
    const result = await deleteFile({ environmentId, input: { scope, path } });
    if (result._tag !== "Success") return;
    onChanged();
    onClose();
  };

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border pr-2 pl-4">
        <DriveFileIcon path={path} className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 truncate text-ui font-medium text-foreground">{path}</span>
        {data ? (
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
            {formatBytes(data.byteLength)} · <DriveAge timestamp={data.updatedAt} />
          </span>
        ) : null}
        <span className="flex-1" />
        {draft !== null ? (
          <>
            <CapyTextButton outlined={false} onClick={() => setDraft(null)}>
              {gt`Cancel`}
            </CapyTextButton>
            <CapyTextButton disabled={saving} onClick={() => void save()}>
              {gt`Save`}
            </CapyTextButton>
          </>
        ) : (
          <>
            {data && !data.binary && !data.truncated ? (
              <CapyIconButton
                label={gt`Edit file`}
                icon={PencilIcon}
                onClick={() => setDraft(data.contents)}
              />
            ) : null}
            <CapyIconButton
              label={isCopied ? gt`Copied` : gt`Copy path`}
              icon={CopyIcon}
              onClick={() => copyToClipboard(absolutePath, undefined)}
            />
            <CapyIconButton
              label={gt`Delete file`}
              icon={Trash2Icon}
              onClick={() => void remove()}
            />
            <CapyIconButton label={gt`Close preview`} icon={XIcon} onClick={onClose} />
          </>
        )}
      </div>
      <div className="scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
        {draft !== null ? (
          <textarea
            autoFocus
            value={draft}
            onChange={(event) => setDraft(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "s" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                void save();
              }
            }}
            spellCheck={false}
            className="size-full resize-none bg-transparent px-5 py-4 font-mono text-xs leading-relaxed text-foreground outline-none"
          />
        ) : file.error && data === null ? (
          <CapyEmpty>{file.error}</CapyEmpty>
        ) : data === null ? (
          <CapyEmpty>{gt`Loading file`}</CapyEmpty>
        ) : data.binary ? (
          imageUrl ? (
            <div className="flex min-h-full items-center justify-center p-6">
              <img
                src={imageUrl}
                alt={fileName(path)}
                className="max-h-full max-w-full rounded-md border border-border object-contain"
              />
            </div>
          ) : (
            <CapyEmpty>{gt`No preview for this file`}</CapyEmpty>
          )
        ) : isMarkdownPath(path) ? (
          <ChatMarkdown
            text={data.contents}
            cwd={scopePath ?? undefined}
            environmentId={environmentId}
            className="mx-auto max-w-3xl px-6 py-5"
          />
        ) : isImagePath(path) && imageUrl ? (
          <div className="flex min-h-full items-center justify-center p-6">
            <img
              src={imageUrl}
              alt={fileName(path)}
              className="max-h-full max-w-full rounded-md border border-border object-contain"
            />
          </div>
        ) : (
          <pre className="px-5 py-4 font-mono text-xs leading-relaxed whitespace-pre-wrap text-foreground">
            {data.contents}
          </pre>
        )}
      </div>
    </section>
  );
}
