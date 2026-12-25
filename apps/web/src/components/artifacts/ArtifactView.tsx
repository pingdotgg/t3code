import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type Artifact,
  ARTIFACT_TITLE_MAX_CHARS,
  type ArtifactId,
  type ArtifactVersion,
} from "@t3tools/contracts/artifacts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { artifactKind } from "@t3tools/shared/artifacts";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  ArrowLeftIcon,
  EllipsisIcon,
  HistoryIcon,
  MessageSquarePlusIcon,
  MessagesSquareIcon,
  PencilIcon,
  TextCursorInputIcon,
  Trash2Icon,
  UploadIcon,
} from "lucide-react";
import { type ReactNode, useRef, useState } from "react";

import { AttachmentFilePreview } from "~/components/files/AttachmentFilePreview";
import { FileSurfaceLoading, FileSurfaceNotice } from "~/components/files/fileSurfaceChrome";
import { RelativeTime } from "~/components/RelativeTime";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "~/components/ui/alert-dialog";
import { Button } from "~/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "~/components/ui/empty";
import { Input } from "~/components/ui/input";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "~/components/ui/menu";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { artifactEnvironment } from "~/state/artifacts";
import { useAtomCommand } from "~/state/use-atom-command";

import {
  ArtifactEditSession,
  artifactEditorKind,
  type SaveArtifactEdits,
} from "./ArtifactEditSession";
import { ArtifactSelectionToolbar } from "./ArtifactSelectionToolbar";
import { ARTIFACT_KIND_ICONS } from "./artifactPresentation";
import { ArtifactShareButton } from "./ArtifactShareButton";
import { useArtifactAccess } from "./artifactSupport";
import { quoteArtifact } from "./askForChange";
import { useSaveArtifact } from "./useSaveArtifact";

interface ArtifactViewProps {
  readonly environmentId: EnvironmentId;
  readonly artifactId: ArtifactId;
  /** The chat a change is asked in, or null when the one that made it is gone. */
  readonly threadRef: ScopedThreadRef | null;
  readonly onBack: () => void;
  /** Runs after a passage was put in the chat's message box, to bring that chat into view. */
  readonly onAsked?: (() => void) | undefined;
  readonly onOpenThread?: (() => void) | undefined;
}

/** One artifact: its newest or an older version, with everything you can do to it. */
export function ArtifactView(props: ArtifactViewProps) {
  const result = useAtomValue(
    artifactEnvironment.artifact({
      environmentId: props.environmentId,
      input: { artifactId: props.artifactId },
    }),
  );
  // A failed read keeps the last answer, which is right offline but not once it was deleted.
  const failure = Option.getOrNull(AsyncResult.error(result));
  const deleted = failure !== null && "reason" in failure && failure.reason === "not_found";
  const artifact = deleted ? null : AsyncResult.getOrElse(result, () => null);
  if (artifact === null) {
    return AsyncResult.isFailure(result) && !result.waiting ? (
      <MissingArtifact onBack={props.onBack} />
    ) : (
      <FileSurfaceLoading />
    );
  }
  return <LoadedArtifact {...props} artifact={artifact} />;
}

function MissingArtifact(props: { readonly onBack: () => void }) {
  return (
    <Empty size="compact">
      <EmptyHeader>
        <EmptyTitle>
          <T>This artifact isn't here</T>
        </EmptyTitle>
        <EmptyDescription>
          <T>It was deleted, or its machine is offline.</T>
        </EmptyDescription>
      </EmptyHeader>
      <Button size="sm" variant="outline" onClick={props.onBack}>
        <T>Back to artifacts</T>
      </Button>
    </Empty>
  );
}

function LoadedArtifact(props: ArtifactViewProps & { readonly artifact: Artifact }) {
  const { artifact, environmentId, threadRef } = props;
  const gt = useGT();
  const { canEdit, canShare } = useArtifactAccess(environmentId);
  // Null follows the newest version, so a revision replaces what is on screen.
  const [chosen, setChosen] = useState<number | null>(null);
  const [editing, setEditing] = useState(false);
  const [actionsTarget, setActionsTarget] = useState<HTMLElement | null>(null);
  const [body, setBody] = useState<HTMLElement | null>(null);
  const saveRef = useRef<SaveArtifactEdits>(null);
  const older = artifact.versions.find((version) => version.version === chosen) ?? null;
  const shown =
    older === null || older.version === artifact.latest.version ? artifact.latest : older;
  const isNewest = shown.version === artifact.latest.version;

  const ask = (quote: string, version: ArtifactVersion) => {
    if (threadRef === null) return;
    quoteArtifact(threadRef, artifact, version, quote);
    props.onAsked?.();
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ArtifactHeader
        {...props}
        shown={shown}
        canEdit={canEdit}
        canShare={canShare}
        editing={editing}
        saveEdits={async () => saveRef.current === null || (await saveRef.current()) !== null}
        // The file viewer puts its own actions here: source, copy and download.
        actions={
          <div ref={setActionsTarget} hidden={editing} className="flex shrink-0 items-center" />
        }
        onEdit={() => {
          setChosen(null);
          setEditing(true);
        }}
        onChoose={(version) => {
          setEditing(false);
          setChosen(version === artifact.latest.version ? null : version);
        }}
        onAsk={threadRef === null ? undefined : () => ask(artifact.title, shown)}
      />
      {editing ? (
        <ArtifactEditSession
          environmentId={environmentId}
          artifact={artifact}
          saveRef={saveRef}
          onAsk={ask}
          onClose={() => setEditing(false)}
        />
      ) : (
        <>
          {isNewest ? null : (
            <OlderVersionNotice
              environmentId={environmentId}
              artifact={artifact}
              shown={shown}
              canEdit={canEdit}
              onNewest={() => setChosen(null)}
            />
          )}
          <div ref={setBody} className="flex min-h-0 flex-1 flex-col">
            <AttachmentFilePreview
              key={shown.attachmentId}
              name={shown.fileName}
              mimeType={shown.mimeType}
              sizeBytes={shown.sizeBytes}
              asset={{ environmentId, attachmentId: shown.attachmentId }}
              origin={gt`Artifact`}
              actionsTarget={actionsTarget}
            />
          </div>
          {threadRef === null ? null : (
            <ArtifactSelectionToolbar container={body} onAsk={(quote) => ask(quote, shown)} />
          )}
        </>
      )}
    </div>
  );
}

function OlderVersionNotice(props: {
  readonly environmentId: EnvironmentId;
  readonly artifact: Artifact;
  readonly shown: ArtifactVersion;
  readonly canEdit: boolean;
  readonly onNewest: () => void;
}) {
  const gt = useGT();
  const restore = useAtomCommand(artifactEnvironment.restore, { reportFailure: false });
  const reportFailure = useReportFailure();
  const [restoring, setRestoring] = useState(false);
  return (
    <FileSurfaceNotice>
      <span className="flex flex-wrap items-center gap-2">
        <T>
          This is version <Var>{props.shown.version}</Var> of{" "}
          <Var>{props.artifact.latest.version}</Var>.
        </T>
        {props.canEdit ? (
          <Button
            size="xs"
            variant="outline"
            disabled={restoring}
            onClick={async () => {
              setRestoring(true);
              const result = await restore({
                environmentId: props.environmentId,
                input: { artifactId: props.artifact.id, version: props.shown.version },
              });
              setRestoring(false);
              if (reportFailure(result, gt`Could not restore this version`)) props.onNewest();
            }}
          >
            <T context="button, makes an old version the newest again">Restore</T>
          </Button>
        ) : null}
        <Button size="xs" variant="ghost" onClick={props.onNewest}>
          <T>Back to the newest</T>
        </Button>
      </span>
    </FileSurfaceNotice>
  );
}

/** Shows a failed command as a toast. True when it succeeded. */
function useReportFailure() {
  const messages = useMessages();
  return (result: AtomCommandResult<unknown, unknown>, title: string) => {
    if (result._tag === "Success") return true;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description: thrownErrorMessage(squashAtomCommandFailure(result), messages) ?? "",
      }),
    );
    return false;
  };
}

function ArtifactHeader(
  props: ArtifactViewProps & {
    readonly artifact: Artifact;
    readonly shown: ArtifactVersion;
    readonly canEdit: boolean;
    readonly canShare: boolean;
    readonly editing: boolean;
    /** False when something typed could not be saved. */
    readonly saveEdits: () => Promise<boolean>;
    readonly actions: ReactNode;
    readonly onEdit: () => void;
    readonly onChoose: (version: number) => void;
    readonly onAsk: (() => void) | undefined;
  },
) {
  const { artifact, environmentId, shown } = props;
  const gt = useGT();
  const reportFailure = useReportFailure();
  const rename = useAtomCommand(artifactEnvironment.rename, { reportFailure: false });
  const remove = useAtomCommand(artifactEnvironment.remove, { reportFailure: false });
  const save = useSaveArtifact(environmentId);
  const messages = useMessages();
  const uploadRef = useRef<HTMLInputElement>(null);
  const [renaming, setRenaming] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const Icon = ARTIFACT_KIND_ICONS[artifactKind(shown)];
  const extension = /\.[^.]+$/.exec(artifact.latest.fileName)?.[0] ?? "";

  const saveTitle = async (value: string) => {
    setRenaming(false);
    const title = value.trim().slice(0, ARTIFACT_TITLE_MAX_CHARS).trim();
    if (title === "" || title === artifact.title) return;
    reportFailure(
      await rename({ environmentId, input: { artifactId: artifact.id, title } }),
      gt`Could not rename the artifact`,
    );
  };

  const upload = async (file: File) => {
    const result = await save({
      artifactId: artifact.id,
      base: artifact.latest,
      contents: file,
    });
    if (result.status === "saved") return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Could not add this version`,
        description:
          result.status === "conflict"
            ? gt`A newer version was just published. Look at it, then try again.`
            : (thrownErrorMessage(result.error, messages) ?? gt`Please try again.`),
      }),
    );
  };

  return (
    <div className="flex h-10 shrink-0 items-center gap-1 border-b border-border/60 px-1.5">
      <SharedTooltipTrigger
        render={
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={gt`Back to artifacts`}
            onClick={props.onBack}
          />
        }
        label={gt`Back to artifacts`}
      >
        <ArrowLeftIcon />
      </SharedTooltipTrigger>
      <Icon aria-hidden className="mx-0.5 size-4 shrink-0 text-muted-foreground" />
      {renaming ? (
        <Input
          autoFocus
          size="sm"
          defaultValue={artifact.title}
          maxLength={ARTIFACT_TITLE_MAX_CHARS}
          aria-label={gt`Artifact name`}
          className="min-w-0 flex-1"
          onBlur={(event) => void saveTitle(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Enter") event.currentTarget.blur();
            if (event.key === "Escape") setRenaming(false);
          }}
        />
      ) : (
        <h2 className="min-w-0 flex-1 truncate text-sm font-medium" dir="auto">
          {artifact.title}
        </h2>
      )}
      <Menu>
        <MenuTrigger
          render={<Button size="sm" variant="ghost-muted" aria-label={gt`Version history`} />}
        >
          <HistoryIcon aria-hidden />
          <T context="an artifact's version number, kept short">
            v<Var>{shown.version}</Var>
          </T>
        </MenuTrigger>
        <MenuPopup align="end" className="max-h-80 w-72">
          <MenuRadioGroup
            value={shown.version}
            onValueChange={(version) => props.onChoose(Number(version))}
          >
            {artifact.versions.map((version) => (
              <MenuRadioItem key={version.version} value={version.version} closeOnClick>
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="flex items-baseline gap-2 text-sm">
                    <T>
                      Version <Var>{version.version}</Var>
                    </T>
                    <span className="text-xs text-muted-foreground">
                      <RelativeTime timestamp={version.createdAt} />
                    </span>
                  </span>
                  <span className="truncate text-xs text-muted-foreground">
                    {version.note ??
                      (version.author === "user" ? (
                        <T context="who made this version of an artifact">Edited by you</T>
                      ) : (
                        <T context="who made this version of an artifact">Made by an agent</T>
                      ))}
                  </span>
                </span>
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuPopup>
      </Menu>
      {props.actions}
      {props.canShare ? (
        <ArtifactShareButton
          environmentId={environmentId}
          artifact={artifact}
          saveEdits={props.saveEdits}
        />
      ) : null}
      {props.canEdit && !props.editing && artifactEditorKind(artifact.latest) !== null ? (
        <Button size="sm" variant="ghost" onClick={props.onEdit}>
          <PencilIcon aria-hidden />
          <T context="button, starts editing">Edit</T>
        </Button>
      ) : null}
      <Menu>
        <MenuTrigger
          render={<Button size="icon-sm" variant="ghost" aria-label={gt`More actions`} />}
        >
          <EllipsisIcon />
        </MenuTrigger>
        <MenuPopup align="end">
          {props.onAsk ? (
            <MenuItem onClick={props.onAsk}>
              <MessageSquarePlusIcon aria-hidden />
              <T>Ask for a change</T>
            </MenuItem>
          ) : null}
          {props.onOpenThread ? (
            <MenuItem onClick={props.onOpenThread}>
              <MessagesSquareIcon aria-hidden />
              <T>Open the chat</T>
            </MenuItem>
          ) : null}
          {props.canEdit ? (
            <>
              <MenuItem onClick={() => setRenaming(true)}>
                <TextCursorInputIcon aria-hidden />
                <T>Rename</T>
              </MenuItem>
              <MenuItem onClick={() => uploadRef.current?.click()}>
                <UploadIcon aria-hidden />
                <T>Upload a new version</T>
              </MenuItem>
              <MenuSeparator />
              <MenuItem variant="destructive" onClick={() => setConfirmRemove(true)}>
                <Trash2Icon aria-hidden />
                <T>Delete</T>
              </MenuItem>
            </>
          ) : null}
        </MenuPopup>
      </Menu>
      <input
        ref={uploadRef}
        type="file"
        hidden
        accept={extension}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) void upload(file);
        }}
      />
      <AlertDialog open={confirmRemove} onOpenChange={setConfirmRemove}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>
                Delete <Var>{artifact.title}</Var>?
              </T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>Every version is deleted. This can't be undone.</T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <AlertDialogAction
              render={<Button variant="destructive" />}
              onClick={async () => {
                const result = await remove({ environmentId, input: { artifactId: artifact.id } });
                if (reportFailure(result, gt`Could not delete the artifact`)) props.onBack();
              }}
            >
              <T>Delete</T>
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
}
