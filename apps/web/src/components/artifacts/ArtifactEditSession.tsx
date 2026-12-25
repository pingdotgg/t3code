import type { Artifact, ArtifactVersion } from "@t3tools/contracts/artifacts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  type ArtifactEditStatus,
  createArtifactAutosave,
  isNewerArtifactVersion,
} from "@t3tools/client-runtime/state/artifactAutosave";
import { isTextArtifact } from "@t3tools/shared/artifacts";
import { filePreviewKind, officePreviewKind } from "@t3tools/shared/filePreview";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  createRef,
  lazy,
  type Ref,
  Suspense,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { useAssetUrlRefresh } from "~/assets/assetUrls";
import {
  FileSurfaceFailure,
  FileSurfaceLoading,
  FileSurfaceNotice,
} from "~/components/files/fileSurfaceChrome";
import { Button } from "~/components/ui/button";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { isSaveChord } from "~/components/workflows/WorkflowDefinitionEditor.logic";
import { isElectron } from "~/env";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { isMacPlatform, randomUUID } from "~/lib/utils";
import { registerCommands } from "~/shortcuts/dispatcher";

import type {
  ArtifactEditorHandle,
  ArtifactEditorProps,
  OfficeEditorProps,
} from "./editors/editorTypes";
import { useSaveArtifact } from "./useSaveArtifact";

const DocxArtifactEditor = lazy(() => import("./editors/DocxArtifactEditor"));
const XlsxArtifactEditor = lazy(() => import("./editors/XlsxArtifactEditor"));
const PptxArtifactEditor = lazy(() => import("./editors/PptxArtifactEditor"));
const MarkdownArtifactEditor = lazy(() => import("./editors/MarkdownArtifactEditor"));
const PageArtifactEditor = lazy(() => import("./editors/PageArtifactEditor"));
const PlainTextArtifactEditor = lazy(() => import("./editors/PlainTextArtifactEditor"));

/** The editor for a file, or null when it can only be viewed. */
export function artifactEditorKind(version: Pick<ArtifactVersion, "fileName" | "mimeType">) {
  const file = { name: version.fileName, mimeType: version.mimeType };
  const office = officePreviewKind(file);
  if (office === "docx" || office === "xlsx" || office === "pptx") return office;
  if (!isTextArtifact(version)) return null;
  const kind = filePreviewKind(file);
  return kind === "markdown" || kind === "html" ? kind : "text";
}

/** Saves everything typed so far. Null when it could not. */
export type SaveArtifactEdits = () => Promise<ArtifactVersion | null>;

interface ArtifactEditSessionProps {
  readonly environmentId: EnvironmentId;
  readonly artifact: Artifact;
  readonly saveRef: Ref<SaveArtifactEdits>;
  /** Sends a part to the chat, with the version that holds it. */
  readonly onAsk: (quote: string, version: ArtifactVersion) => void;
  readonly onClose: () => void;
}

interface Edit {
  readonly key: string;
  readonly opened: ArtifactVersion;
  /** The newest version that holds this edit. */
  readonly base: ArtifactVersion;
  readonly status: ArtifactEditStatus;
}
const openEdit = (version: ArtifactVersion): Edit => ({
  key: randomUUID(),
  opened: version,
  base: version,
  status: { step: "untouched" },
});

/** Nothing typed is waiting to be saved. */
const isSettled = ({ step }: ArtifactEditStatus) => step === "untouched" || step === "saved";

/** Edits the newest version. A newer one replaces it on screen once nothing is left to save. */
export function ArtifactEditSession(props: ArtifactEditSessionProps) {
  const { latest } = props.artifact;
  const [editId] = useState(() => randomUUID());
  const [edit, setEdit] = useState(() => openEdit(latest));
  if (isSettled(edit.status) && isNewerArtifactVersion(latest, edit.base))
    setEdit(openEdit(latest));
  return (
    <OpenEdit
      key={edit.key}
      {...props}
      editId={editId}
      edit={edit}
      onStatus={(status, base) =>
        // An edit that closed can still finish its last save.
        setEdit((current) => (current.key === edit.key ? { ...current, status, base } : current))
      }
      onReopen={(version) => setEdit(openEdit(version))}
    />
  );
}

function OpenEdit(
  props: ArtifactEditSessionProps & {
    readonly editId: string;
    readonly edit: Edit;
    readonly onStatus: (status: ArtifactEditStatus, base: ArtifactVersion) => void;
    readonly onReopen: (version: ArtifactVersion) => void;
  },
) {
  const { artifact, editId, environmentId } = props;
  const { opened, status, base } = props.edit;
  const gt = useGT();
  const messages = useMessages();
  const view = useOwnerWindow();
  const save = useSaveArtifact(environmentId);
  const [contents, setContents] = useState<ArrayBuffer | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [closing, setClosing] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const [editor] = useState(() => createRef<ArtifactEditorHandle>());
  const [autosave] = useState(() =>
    createArtifactAutosave<string | File>({
      base: opened,
      read: async () => {
        if (!editor.current) throw new Error("The editor is not ready to save.");
        const edited = await editor.current.read();
        return typeof edited === "string"
          ? edited
          : new File([edited as BlobPart], opened.fileName, { type: opened.mimeType });
      },
      save: (from, edited) =>
        save({ artifactId: artifact.id, base: from, editId, contents: edited }),
      onStatus: props.onStatus,
    }),
  );

  useImperativeHandle(props.saveRef, () => autosave.flush, [autosave]);

  const refreshUrl = useAssetUrlRefresh(environmentId, {
    _tag: "attachment",
    attachmentId: opened.attachmentId,
    fileName: opened.fileName,
    mimeType: opened.mimeType,
    disposition: "attachment",
  });
  const load = useEffectEvent(async (signal: AbortSignal) => {
    const url = await refreshUrl();
    if (url === null) throw new Error(gt`Reconnect to the environment and try again.`);
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error(gt`The file could not be loaded. Try again.`);
    return response.arrayBuffer();
  });
  const failed = (cause: unknown) => thrownErrorMessage(cause, messages) ?? gt`Please try again.`;
  const describe = useEffectEvent(failed);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- downloads the version being edited and aborts the request on cleanup
  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal).then(
      (bytes) => {
        if (!controller.signal.aborted) setContents(bytes);
      },
      (cause: unknown) => {
        if (!controller.signal.aborted) setFailure(describe(cause));
      },
    );
    return () => controller.abort();
  }, []);

  const reportUnsaved = (): void => {
    const toastId = toastManager.add(
      stackedThreadToast({
        type: "error",
        timeout: 0,
        title: gt`Your last changes to ${{ title: artifact.title }} are not saved`,
        description: gt`Reconnect, then try again.`,
        actionProps: {
          children: gt`Try again`,
          onClick: () => {
            toastManager.close(toastId);
            void autosave.flush().then((stored) => {
              if (stored === null) reportUnsaved();
            });
          },
        },
      }),
    );
  };
  const finish = useEffectEvent(() => {
    void autosave.close().then((stored) => {
      if (stored === null) reportUnsaved();
    });
  });
  // A layout effect of the parent cleans up while the editor below can still be read.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- saves the last typing when the panel tab, chat or page is left
  useLayoutEffect(() => () => finish(), []);

  const unsaved = !isSettled(status);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the browser before a reload or close drops the edit
  useEffect(() => {
    // Electron shows no question for this and would just refuse to close.
    if (!unsaved || isElectron) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    view.addEventListener("beforeunload", warn);
    return () => view.removeEventListener("beforeunload", warn);
  }, [unsaved, view]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- takes Cmd+S typed in the editor before the message box, which would put the unsent message away
  useEffect(
    () =>
      registerCommands(
        {},
        {
          capture: true,
          view,
          onKeyDown: (event) => {
            if (!isSaveChord(event, isMacPlatform(navigator.platform))) return false;
            if (!rootRef.current?.contains(event.target as Node | null)) return false;
            event.preventDefault();
            event.stopPropagation();
            void autosave.flush();
            return true;
          },
        },
      ),
    [autosave, view],
  );

  const done = async () => {
    setClosing(true);
    const stored = await autosave.flush();
    setClosing(false);
    if (stored !== null) props.onClose();
  };

  const editorProps: ArtifactEditorProps & { readonly fileName: string } = {
    handleRef: editor,
    fileName: opened.fileName,
    onChange: autosave.changed,
    onSave: () => void autosave.flush(),
    onAsk: async (quote) => {
      const stored = await autosave.flush();
      if (stored !== null) props.onAsk(quote, stored);
    },
  };
  const kind = artifactEditorKind(opened);

  return (
    <div
      ref={rootRef}
      data-artifact-editor
      className="flex min-h-0 flex-1 flex-col"
      onBlur={(event) => {
        // The next thing pressed may be the chat, a tab or another thread.
        if (!event.currentTarget.contains(event.relatedTarget)) void autosave.flush();
      }}
    >
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border/60 px-3 text-xs">
        <span className="min-w-0 flex-1 truncate text-muted-foreground">
          {status.step === "untouched" && (kind === "html" || kind === "markdown") ? (
            <T>Click any text to change it. It saves as you type.</T>
          ) : (
            <EditStatus step={status.step} version={base.version} />
          )}
        </span>
        <Button size="sm" disabled={closing} onClick={() => void done()}>
          <T context="button, stops editing">Done</T>
        </Button>
      </div>
      {status.step === "conflict" ? (
        <FileSurfaceNotice>
          <span className="flex flex-wrap items-center gap-2">
            <T>
              Version <Var>{status.newest.version}</Var> was published while you were editing.
            </T>
            <Button size="xs" variant="outline" onClick={() => void autosave.overwrite()}>
              <T>Save mine as the newest</T>
            </Button>
            <Button
              size="xs"
              variant="ghost"
              onClick={() => {
                autosave.discard();
                props.onReopen(status.newest);
              }}
            >
              <T>Discard mine and open it</T>
            </Button>
          </span>
        </FileSurfaceNotice>
      ) : null}
      {failure !== null ? (
        <FileSurfaceFailure message={failure} onRetry={() => props.onReopen(artifact.latest)} />
      ) : contents === null ? (
        <FileSurfaceLoading />
      ) : (
        <Suspense fallback={<FileSurfaceLoading />}>
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <ArtifactEditor
              {...editorProps}
              kind={kind}
              environmentId={environmentId}
              bytes={contents}
              onError={(error) => {
                autosave.discard();
                setFailure(failed(error));
              }}
            />
          </div>
        </Suspense>
      )}
    </div>
  );
}

function ArtifactEditor(
  props: OfficeEditorProps & {
    readonly kind: ReturnType<typeof artifactEditorKind>;
    readonly environmentId: EnvironmentId;
  },
) {
  const { kind, environmentId, bytes, onError, ...shared } = props;
  switch (kind) {
    case "docx":
      return <DocxArtifactEditor {...shared} bytes={bytes} onError={onError} />;
    case "xlsx":
      return <XlsxArtifactEditor {...shared} bytes={bytes} onError={onError} />;
    case "pptx":
      return <PptxArtifactEditor {...shared} bytes={bytes} onError={onError} />;
  }
  const text = new TextDecoder().decode(bytes);
  switch (kind) {
    case "markdown":
      return <MarkdownArtifactEditor {...shared} text={text} />;
    case "html":
      return <PageArtifactEditor {...shared} environmentId={environmentId} text={text} />;
    default:
      return <PlainTextArtifactEditor {...shared} text={text} />;
  }
}

function EditStatus(props: {
  readonly step: ArtifactEditStatus["step"];
  readonly version: number;
}) {
  switch (props.step) {
    case "untouched":
      return <T>Changes save as you type</T>;
    case "saving":
      return <T>Saving…</T>;
    case "saved":
      return (
        <T>
          Saved as version <Var>{props.version}</Var>
        </T>
      );
    case "conflict":
      return <T>Not saved yet</T>;
    case "failed":
      return <T>Not saved yet. Trying again…</T>;
  }
}
