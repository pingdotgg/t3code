import { useKinOwnerLevel } from "./useKinOwnerLevel";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  KIN_RETRY,
  KIN_CHECK_CONNECTION,
  kinFailureText,
} from "@t3tools/client-runtime/kin/kinAnswers";
import { FileDiff } from "@pierre/diffs/react";
import { useAtomValue } from "@effect/atom-react";
import {
  KIN_DOCS,
  KIN_DOC_HOMES,
  KIN_DOC_KIND_LABELS,
  kinDocKindOf,
  kinDocUnfiled,
  kinDocCanEdit,
  kinDocCopyText,
  kinDocDeletedLine,
  kinDocEditInput,
  kinDocEditOpen,
  kinDocEditOutcome,
  type KinDocEditOpened,
  kinDocDiffSummary,
  kinDocSameWords,
  kinDocPdfInput,
  kinDocRestoreOutcome,
  kinDocVersionView,
} from "@t3tools/client-runtime/kin/kinDocs";
import type { KinNotificationDestination } from "@t3tools/client-runtime/kin/kinNotificationDestination";
import { KIN_TASK_RECORD } from "@t3tools/client-runtime/kin/kinTaskRecord";
import { KIN_DOC_CHANGES } from "@t3tools/client-runtime/kin/kinDocChanges";
import { kinDocLookedUpTo, kinDocSinceLooked } from "@t3tools/client-runtime/kin/kinSinceLooked";
import { KIN_DOC_COMPANY, KIN_DOC_SHARE } from "@t3tools/client-runtime/kin/kinWork";
import { kinWorkReadState } from "@t3tools/client-runtime/kin/kinWorkForms";
import type { KinDocDetail, KinRecordKey, KinWidgetId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { ArrowLeftIcon, FolderInputIcon, XIcon } from "lucide-react";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";

import { DiffWorkerPoolProvider } from "../components/DiffWorkerPoolProvider";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
} from "../components/WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { DIFF_VIEW_UNSAFE_CSS } from "../components/diffs/StyledDiffCodeView";
import { Alert, AlertAction, AlertDescription } from "../components/ui/alert";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../components/ui/alert-dialog";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import {
  Sheet,
  SheetDescription,
  SheetHeader,
  SheetPopup,
  SheetTitle,
} from "../components/ui/sheet";
import { Skeleton } from "../components/ui/skeleton";
import { Textarea } from "../components/ui/textarea";
import { toastManager } from "../components/ui/toast";
import { hasDesktopWindowChrome } from "./kinDesktopWindow";
import { useRenderedAppearance } from "../hooks/useTheme";
import {
  getRenderablePatch,
  resolveDiffThemeName,
  resolveFileDiffPath,
} from "../lib/diffRendering";
import { PREFERRED_HIGHLIGHTER } from "../lib/syntaxHighlighting";
import { randomUUID } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useAtomCommand } from "../state/use-atom-command";
import { KinDocChangesView } from "./KinDocChangesView";
import { KinDocFileDialog } from "./KinDocFileDialog";
import { KinDocReader } from "./KinDocReader";
import { KinDocReadersRow } from "./KinDocReadersRow";
import { openDestination } from "./KinNotifications";
import { KinLinkedGroups } from "./KinWorkItemSheet";
import { KinWatchLine } from "./KinWatchLine";
import { useKinPageVisible } from "./KinSinceLookedLine";
import { KinWorkShareRow } from "./KinWorkShareRow";
import { KinWorkNotice, KinLoadFailed } from "./KinWorkParts";
import { kinClient } from "./kinClient";
import { useNowMinuteMs } from "./useKinClock";
import { useKinDoc, useKinDocAsk, useKinDocHistory } from "./useKinDocs";
import { useKinDocDelete } from "./useKinDocDelete";
import { toastKinDone, toastKinUndo } from "./kinUndoToast";
import { kinHostConnected } from "./useKinHost";
import {
  useKinPinnedDocLook,
  useKinRecordLooked,
  type KinWorkDirectory,
  type KinWorkTarget,
} from "./useKinWork";

/** Which doc is open and how: read, or compared with another version, with its history beside. */
export interface KinDocWhere {
  readonly doc: KinRecordKey;
  readonly version?: number;
  /** The long draft card it was opened from: its reader may read that version without Docs. */
  readonly card?: KinWidgetId;
  readonly section?: string;
  /** The two versions compared; `from` is the one before `to` when absent. */
  readonly changes?: { readonly to: number; readonly from?: number };
  readonly history?: boolean;
}

type Restoring = { readonly version: number; readonly latest: number } | null;

export function KinDocPage(
  props: KinWorkTarget & {
    readonly where: KinDocWhere;
    readonly directory: KinWorkDirectory;
    readonly onGo: (where: KinDocWhere | null) => void;
    /** The address of this doc, or one section of it, for Copy link. */
    readonly linkTo: (section: string | null) => string;
    /** The place the doc was opened from, which Back returns to. */
    readonly placeTitle: string;
    /** Beside its place's list, under that place's header, rather than the whole page. */
    readonly inPane: boolean;
    /** A task or money entry linked to the doc, on its panel over the place. */
    readonly onOpenKey: (key: KinRecordKey) => void;
    readonly onOpenClient: (key: KinRecordKey) => void;
    readonly onOpenProject: (key: KinRecordKey) => void;
  },
) {
  const { placeTitle, inPane } = props;
  const { where, onGo } = props;
  const { environmentId, orgId } = props;
  const { names } = props.directory;
  const key = where.doc;
  const comparing = where.changes;
  // Compared versions are read at `to`, so the page names the doc as it was then.
  const { state, refresh } = useKinDoc(
    props,
    key,
    comparing?.to ?? where.version ?? null,
    comparing === undefined ? (where.card ?? null) : null,
  );
  const doc = state._tag === "ready" ? state.value : null;
  const canRestore = useAtomValue(kinClient.docRestore.permissionAtom(environmentId));
  const canRender = useAtomValue(kinClient.docRender.permissionAtom(environmentId));
  const render = useAtomCommand(kinClient.docRender, { reportFailure: false });
  const canPdf = doc !== null && canRender && kinDocPdfInput(orgId, doc, "pdf") !== null;
  const exportPdf = async () => {
    const pdfInput = doc === null ? null : kinDocPdfInput(orgId, doc, randomUUID());
    if (pdfInput === null) return;
    const toast = toastManager.add({ type: "loading", title: KIN_DOCS.exportingPdf });
    const result = await render({ environmentId, input: pdfInput });
    toastManager.close(toast);
    const made = AsyncResult.isSuccess(result) ? result.value.documents[0] : undefined;
    if (made === undefined)
      return setProblem(
        kinFailureText(
          AsyncResult.isFailure(result) ? squashAtomCommandFailure(result) : null,
          KIN_DOCS.exportPdfFailed,
        ),
      );
    onGo({ doc: made.key });
  };
  const restore = useAtomCommand(kinClient.docRestore, { reportFailure: false });
  const ownerLevel = useKinOwnerLevel(environmentId);
  const navigate = useNavigate();
  const ask = useKinDocAsk(props, doc, names.me, ownerLevel);
  const [actions, setActions] = useState<HTMLElement | null>(null);
  const [restoring, setRestoring] = useState<Restoring>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  /** The version that was latest before a restore, which restoring again undoes. */
  const [undo, setUndo] = useState<number | null>(null);
  const [filing, setFiling] = useState(false);
  // Taken when the editor opens; the doc may refresh underneath without touching the draft.
  const [editing, setEditing] = useState<KinDocEditOpened | null>(null);
  const canFile = useAtomValue(kinClient.docFile.permissionAtom(environmentId));
  const deleting = useKinDocDelete(props);
  const nowMs = useNowMinuteMs();
  const pageVisible = useKinPageVisible();
  const isLatestView =
    comparing === undefined && where.version === undefined && where.card === undefined;
  const pinnedLook = useKinPinnedDocLook(props, doc, isLatestView);
  const lookedUpTo = doc === null ? null : kinDocLookedUpTo(doc, { isLatest: isLatestView });
  useKinRecordLooked(
    props,
    doc === null || lookedUpTo === null ? null : { recordId: doc.recordId, upTo: lookedUpTo },
    pageVisible && isLatestView,
  );
  const sinceLooked =
    doc === null || !isLatestView
      ? null
      : kinDocSinceLooked(
          doc,
          pinnedLook?.lookedAt,
          pinnedLook?.sinceLooked,
          names,
          new Date(nowMs),
        );
  const mayDelete = doc !== null && deleting.allowed && doc.deletable === true;

  const run = async (target: NonNullable<Restoring>, undoing: boolean) => {
    if (!kinHostConnected(environmentId)) {
      setProblem(KIN_DOCS.restoreOffline);
      setRestoring(null);
      return;
    }
    setBusy(true);
    setProblem(null);
    const outcome = kinDocRestoreOutcome(
      await restore({ environmentId, input: { orgId, key, ...target } }),
    );
    setBusy(false);
    setRestoring(null);
    if (outcome._tag === "refused") {
      setProblem(outcome.text);
      if (outcome.moved) refresh();
      return;
    }
    setUndo(undoing ? null : target.latest);
    refresh();
    onGo({ doc: key });
  };

  const openLinked = (to: KinNotificationDestination) => {
    if (to._tag !== "record") return void openDestination(navigate, props, to);
    if (to.kind === "doc") return onGo({ doc: to.key });
    if (to.kind === "client") return props.onOpenClient(to.key);
    if (to.kind === "project") return props.onOpenProject(to.key);
    props.onOpenKey(to.key);
  };

  const copyLink = (section: string | null) => {
    void navigator.clipboard.writeText(props.linkTo(section)).then(
      () => toastManager.add({ type: "success", title: KIN_DOCS.copied }),
      () => setProblem("Couldn't copy the link."),
    );
  };
  const copyText = (markdown: string) => {
    void navigator.clipboard.writeText(kinDocCopyText(markdown)).then(
      () => toastManager.add({ type: "success", title: KIN_DOCS.textCopied }),
      () => setProblem("Couldn't copy the text."),
    );
  };

  return (
    <>
      <WorkspacePageHeader electron={hasDesktopWindowChrome && !inPane} titlebarInset={!inPane}>
        {inPane && comparing === undefined ? null : (
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={comparing === undefined ? `Back to ${placeTitle}` : "Back to the doc"}
            className={inPane ? undefined : "md:hidden"}
            onClick={() => onGo(comparing === undefined ? null : { doc: key })}
          >
            <ArrowLeftIcon />
          </Button>
        )}
        <WorkspaceBreadcrumb ariaLabel={KIN_DOCS.title}>
          {inPane ? null : (
            <>
              <WorkspaceBreadcrumbItem className="max-md:hidden">
                <Button size="xs" variant="ghost" onClick={() => onGo(null)}>
                  {placeTitle}
                </Button>
              </WorkspaceBreadcrumbItem>
              <WorkspaceBreadcrumbSeparator className="max-md:hidden" />
            </>
          )}
          {comparing === undefined ? (
            <WorkspaceBreadcrumbItem current>
              <span className="truncate">{doc?.title ?? key}</span>
            </WorkspaceBreadcrumbItem>
          ) : (
            <>
              <WorkspaceBreadcrumbItem className="max-md:hidden">
                <Button size="xs" variant="ghost" onClick={() => onGo({ doc: key })}>
                  <span className="max-w-48 truncate">{doc?.title ?? key}</span>
                </Button>
              </WorkspaceBreadcrumbItem>
              <WorkspaceBreadcrumbSeparator className="max-md:hidden" />
              <WorkspaceBreadcrumbItem current>
                <span className="truncate">Changes</span>
              </WorkspaceBreadcrumbItem>
            </>
          )}
        </WorkspaceBreadcrumb>
        <div ref={setActions} className="ms-auto flex items-center gap-1" />
        {inPane ? (
          <Button size="icon-sm" variant="ghost" aria-label="Close doc" onClick={() => onGo(null)}>
            <XIcon />
          </Button>
        ) : null}
      </WorkspacePageHeader>
      {problem === null && undo === null ? null : (
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-2 px-6 pt-3">
          {problem === null ? null : (
            <Alert variant="error">
              <AlertDescription>{problem}</AlertDescription>
              <AlertAction>
                <Button size="xs" variant="outline" onClick={() => setProblem(null)}>
                  Dismiss
                </Button>
              </AlertAction>
            </Alert>
          )}
          {undo === null || doc === null ? null : (
            <Alert variant="success">
              <AlertDescription>{KIN_DOCS.restored(doc.latest.version)}</AlertDescription>
              <AlertAction>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void run({ version: undo, latest: doc.latest.version }, true)}
                >
                  Undo
                </Button>
                <Button size="xs" variant="ghost" onClick={() => setUndo(null)}>
                  Dismiss
                </Button>
              </AlertAction>
            </Alert>
          )}
        </div>
      )}
      {doc === null || comparing !== undefined || !doc.archived ? null : (
        <div className="mx-auto w-full max-w-3xl px-6 pt-3">
          <Alert variant="warning">
            <AlertDescription>
              {doc.deleted === undefined
                ? KIN_DOCS.deletedBanner
                : `${kinDocDeletedLine(doc.deleted, names, new Date(nowMs))}. ${KIN_DOCS.deletedBanner}`}
            </AlertDescription>
            {mayDelete ? (
              <AlertAction>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={deleting.busy !== null}
                  aria-busy={deleting.busy !== null}
                  onClick={() =>
                    void deleting.restore(doc.key).then((why) => {
                      toastKinDone(KIN_DOCS.restoredDoc(doc.title), why);
                      if (why === null) refresh();
                    })
                  }
                >
                  {deleting.busy === null ? KIN_DOCS.restoreDoc : KIN_DOCS.restoringDoc}
                </Button>
              </AlertAction>
            ) : null}
          </Alert>
        </div>
      )}
      {doc === null || comparing !== undefined ? null : (
        <KinDocFiling doc={doc} canFile={canFile} onFile={() => setFiling(true)} />
      )}
      {doc === null || comparing !== undefined ? null : (
        <KinWatchLine
          environmentId={environmentId}
          orgId={orgId}
          recordKey={doc.key}
          className="mx-auto w-full max-w-3xl px-6 pt-3"
        />
      )}
      {doc === null ||
      comparing !== undefined ||
      doc.archived ||
      doc.sensitiveInherited === true ? null : doc.readers !== undefined ? (
        <div className="mx-auto w-full max-w-3xl px-6 pt-3">
          <KinDocReadersRow
            environmentId={environmentId}
            orgId={orgId}
            doc={doc}
            names={names}
            disabled={busy}
            onSettled={refresh}
          />
        </div>
      ) : doc.sensitive ? null : (
        <div className="mx-auto w-full max-w-3xl px-6 pt-3">
          {doc.company === true ? (
            <div className="flex flex-col gap-0.5">
              <p className="text-sm font-medium text-foreground">{KIN_DOC_COMPANY.label}</p>
              <p className="text-xs text-muted-foreground">{KIN_DOC_COMPANY.note}</p>
            </div>
          ) : (
            <KinWorkShareRow
              environmentId={environmentId}
              orgId={orgId}
              itemKey={doc.key}
              shared={doc.shared === true}
              disabled={busy}
              copy={KIN_DOC_SHARE}
              onSettled={refresh}
            />
          )}
        </div>
      )}
      {editing === null ? null : (
        <KinDocSectionEditor
          {...props}
          docTitle={doc?.title ?? editing.key}
          opened={editing}
          onClose={() => setEditing(null)}
          onSaved={(version) => {
            setEditing(null);
            toastManager.add({ type: "success", title: KIN_DOCS.saved(version) });
            refresh();
          }}
        />
      )}
      {filing && doc !== null ? (
        <KinDocFileDialog {...props} doc={doc} onClose={() => setFiling(false)} />
      ) : null}
      {state._tag === "refused" ? (
        <KinWorkNotice {...KIN_DOCS.unavailable} />
      ) : state._tag === "gone" || state._tag === "private" ? (
        <KinWorkNotice
          {...(state._tag === "private" ? KIN_DOCS.privateNow(state.by) : KIN_DOCS.gone)}
          action={
            <Button size="sm" variant="outline" onClick={() => onGo(null)}>
              Back to {placeTitle}
            </Button>
          }
        />
      ) : state._tag === "failed" ? (
        <KinWorkNotice
          {...KIN_DOCS.failed}
          action={
            <Button size="sm" variant="outline" onClick={refresh}>
              Retry
            </Button>
          }
        />
      ) : doc === null ? (
        <div
          className="mx-auto flex w-full max-w-3xl flex-col gap-3 px-6 pt-8"
          role="status"
          aria-label="Loading doc"
        >
          <Skeleton className="h-7 w-2/5" />
          <Skeleton className="h-3.5 w-3/5" />
          <Skeleton className="mt-4 h-3.5 w-full" />
          <Skeleton className="h-3.5 w-11/12" />
          <Skeleton className="h-3.5 w-4/5" />
        </div>
      ) : comparing !== undefined ? (
        <KinDocChanges
          {...props}
          doc={doc}
          comparing={comparing}
          onRestore={
            canRestore ? (version) => setRestoring({ version, latest: doc.latest.version }) : null
          }
        />
      ) : (
        <KinDocReader
          {...props}
          // A fresh reader per version, so one version's headings never serve another's.
          key={doc.version.version}
          doc={doc}
          section={where.section ?? null}
          actions={actions}
          onPoint={ask}
          suggests={!ownerLevel}
          onCopyLink={copyLink}
          onCopyText={copyText}
          onEdit={kinDocCanEdit(doc) ? (section) => setEditing(kinDocEditOpen(doc, section)) : null}
          onSeeChanges={(to) => onGo({ doc: key, changes: { to } })}
          sinceLooked={sinceLooked}
          onOpenSinceLooked={() => {
            if (sinceLooked?.opens.kind === "diff") {
              onGo({
                doc: key,
                changes: { to: sinceLooked.opens.to, from: sinceLooked.opens.from },
              });
            }
          }}
          onOpenLatest={() => onGo({ doc: key })}
          onHistory={() => onGo({ ...where, history: true })}
          onExportPdf={canPdf ? () => void exportPdf() : null}
          onRestore={
            canRestore ? (version) => setRestoring({ version, latest: doc.latest.version }) : null
          }
          onDelete={
            mayDelete && !doc.archived && deleting.busy === null
              ? () => {
                  setProblem(null);
                  void deleting.remove(doc.key).then((why) => {
                    if (why !== null) return setProblem(why);
                    onGo(null);
                    toastKinUndo({
                      title: KIN_DOCS.deletedNotice(doc.title),
                      timeout: 10_000,
                      undo: () => deleting.restore(doc.key),
                      undone: KIN_DOCS.restoredDoc(doc.title),
                    });
                  });
                }
              : null
          }
          linked={
            <KinLinkedGroups
              item={doc}
              title={KIN_TASK_RECORD.linked}
              // The filing row above the doc names its client and project already.
              parentsShown
              onOpen={openLinked}
            />
          }
        />
      )}
      {where.history === true && doc !== null ? (
        <KinDocHistory
          {...props}
          doc={doc}
          onClose={() => onGo({ ...where, history: false })}
          onOpen={(version) =>
            onGo(version === doc.latest.version ? { doc: key } : { doc: key, version })
          }
          onCompare={(changes) => onGo({ doc: key, changes })}
          onRestore={
            canRestore ? (version) => setRestoring({ version, latest: doc.latest.version }) : null
          }
        />
      ) : null}
      <AlertDialog
        open={restoring !== null}
        onOpenChange={(open) => {
          if (!open && !busy) setRestoring(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>Restore version {restoring?.version}?</AlertDialogTitle>
            <AlertDialogDescription>
              {KIN_DOCS.restoreDetail(restoring?.version)}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
            <Button
              disabled={busy}
              aria-busy={busy}
              onClick={() => {
                if (restoring !== null) void run(restoring, false);
              }}
            >
              {busy ? KIN_DOCS.restoring : "Restore"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}

/** What differs between two versions, in the app's own diff view, and the way back. */
/** What kind of doc this is and where it is filed, with the way to change either. */
function KinDocFiling(props: {
  readonly doc: KinDocDetail;
  readonly canFile: boolean;
  readonly onFile: () => void;
}) {
  const { doc } = props;
  const kind = kinDocKindOf(doc);
  const unfiled = kinDocUnfiled(doc);
  const home =
    doc.company === true
      ? KIN_DOC_HOMES.company
      : [doc.party?.title, doc.project?.title].filter(Boolean).join(" · ");
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-wrap items-center gap-1.5 px-6 pt-3">
      <Badge size="sm" variant="outline">
        {KIN_DOC_KIND_LABELS[kind].one}
      </Badge>
      {unfiled ? (
        <Badge size="sm" variant="warning">
          {KIN_DOC_HOMES.unfiled}
        </Badge>
      ) : (
        <span className="truncate text-xs text-muted-foreground">{home}</span>
      )}
      {props.canFile ? (
        <Button size="xs" variant="ghost" onClick={props.onFile}>
          <FolderInputIcon />
          {unfiled ? KIN_DOC_HOMES.file : "Change"}
        </Button>
      ) : null}
    </div>
  );
}

function KinDocChanges(
  props: KinWorkTarget & {
    readonly doc: KinDocDetail;
    readonly comparing: NonNullable<KinDocWhere["changes"]>;
    readonly directory: KinWorkDirectory;
    readonly onRestore: ((version: number) => void) | null;
  },
) {
  const { doc, comparing } = props;
  const { names } = props.directory;
  const now = new Date(useNowMinuteMs());
  const theme = useRenderedAppearance();
  const atom = kinClient.docDiff({
    environmentId: props.environmentId,
    input: {
      orgId: props.orgId,
      key: doc.key,
      to: comparing.to,
      ...(comparing.from === undefined ? {} : { from: comparing.from }),
    },
  });
  const state = kinWorkReadState(useAtomValue(atom));
  const [source, setSource] = useState(false);
  if (comparing.to === 1 && comparing.from === undefined)
    return <KinWorkNotice {...KIN_DOCS.firstVersion} />;
  if (state._tag === "loading")
    return (
      <div
        className="mx-auto flex w-full max-w-3xl flex-col gap-3 px-6 pt-8"
        role="status"
        aria-label="Loading changes"
      >
        <Skeleton className="h-4 w-2/5" />
        <Skeleton className="h-40 w-full" />
      </div>
    );
  if (state._tag !== "ready")
    return (
      <KinWorkNotice
        title={KIN_DOCS.changesFailed}
        detail={KIN_CHECK_CONNECTION}
        action={
          <Button size="sm" variant="outline" onClick={() => appAtomRegistry.refresh(atom)}>
            Retry
          </Button>
        }
      />
    );
  const diff = state.value;
  const to = kinDocVersionView(diff.to, doc.latest.version, names, now);
  const patch = getRenderablePatch(diff.patch, `kin-doc:${doc.key}:${theme}`);
  return (
    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain scrollbar-gutter-both">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 px-6 pt-6 pb-24">
        <header className="flex flex-col gap-1">
          <div className="flex items-start gap-3">
            <h1 className="min-w-0 flex-1 text-lg font-semibold text-foreground">
              Version {diff.from.version} to {diff.to.version}
            </h1>
            {patch === null ? null : (
              <Button size="xs" variant="outline" onClick={() => setSource(!source)}>
                {source ? KIN_DOC_CHANGES.showDocument : KIN_DOC_CHANGES.showSource}
              </Button>
            )}
          </div>
          <p className="text-sm text-muted-foreground">
            {to.line.lead}
            {to.asked === null ? null : ` · ${to.asked}`}
          </p>
          {to.line.summary === null ? null : (
            <p className="text-sm text-foreground">“{to.line.summary}”</p>
          )}
        </header>
        {patch === null ? (
          <KinWorkNotice {...kinDocSameWords(diff)} />
        ) : !source ? (
          <KinDocChangesView
            environmentId={props.environmentId}
            orgId={props.orgId}
            docKey={doc.key}
            from={diff.from.version}
            to={diff.to.version}
          />
        ) : patch.kind === "raw" ? (
          <pre className="overflow-x-auto rounded-md bg-muted/40 p-3 text-xs">{patch.text}</pre>
        ) : (
          <div className="overflow-hidden rounded-lg border border-border">
            <DiffWorkerPoolProvider>
              {patch.files.map((file) => (
                <FileDiff
                  key={resolveFileDiffPath(file)}
                  fileDiff={file}
                  options={{
                    collapsed: false,
                    diffStyle: "unified",
                    overflow: "wrap",
                    disableFileHeader: true,
                    theme: resolveDiffThemeName(theme),
                    themeType: theme,
                    preferredHighlighter: PREFERRED_HIGHLIGHTER,
                    unsafeCSS: DIFF_VIEW_UNSAFE_CSS,
                  }}
                />
              ))}
            </DiffWorkerPoolProvider>
          </div>
        )}
        <p className="text-xs text-muted-foreground">
          {kinDocDiffSummary(diff, doc.outline.length)}
        </p>
        {props.onRestore === null || diff.from.version === doc.latest.version ? null : (
          <div>
            <Button variant="outline" onClick={() => props.onRestore?.(diff.from.version)}>
              Restore version {diff.from.version}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}

/** Every version, newest first: who made it, when and why, and the way to open, compare or restore it. */
function KinDocHistory(
  props: KinWorkTarget & {
    readonly doc: KinDocDetail;
    readonly directory: KinWorkDirectory;
    readonly onClose: () => void;
    readonly onOpen: (version: number) => void;
    readonly onCompare: (changes: NonNullable<KinDocWhere["changes"]>) => void;
    readonly onRestore: ((version: number) => void) | null;
  },
) {
  const { doc } = props;
  const { names } = props.directory;
  const now = new Date(useNowMinuteMs());
  const latest = doc.latest.version;
  const { state, list } = useKinDocHistory(props, doc.key, doc.seq);
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <SheetPopup side="right">
        <SheetHeader>
          <SheetTitle>{KIN_DOCS.history}</SheetTitle>
          <SheetDescription>{doc.title}</SheetDescription>
        </SheetHeader>
        <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto px-6 pb-6">
          {state.loading ? (
            <div className="flex flex-col gap-2" role="status" aria-label="Loading history">
              <Skeleton className="h-4 w-4/5" />
              <Skeleton className="h-3.5 w-3/5" />
              <Skeleton className="h-3.5 w-2/5" />
            </div>
          ) : state.failed !== null ? (
            <KinLoadFailed
              what={KIN_DOCS.historyFailed}
              cause={state.failed}
              onRetry={list.refresh}
            />
          ) : (
            <ol className="flex flex-col">
              {state.records.map((held) => {
                const view = kinDocVersionView(held, latest, names, now);
                return (
                  <li
                    key={view.version}
                    aria-label={view.accessibilityLabel}
                    className="flex flex-col gap-1.5 border-b border-border/60 py-3"
                  >
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-medium text-foreground">{view.label}</span>
                      {view.current ? (
                        <Badge size="sm" variant="outline">
                          Current
                        </Badge>
                      ) : null}
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {view.line.lead}
                      {view.asked === null ? null : ` · ${view.asked}`}
                    </p>
                    {view.line.summary === null ? null : (
                      <p className="text-sm text-foreground">{view.line.summary}</p>
                    )}
                    <div className="flex flex-wrap gap-1.5 pt-0.5">
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() => props.onOpen(view.version)}
                      >
                        Open
                      </Button>
                      {view.previous === null ? null : (
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() => props.onCompare({ to: view.version })}
                        >
                          {KIN_DOCS.changes}
                        </Button>
                      )}
                      {view.current ? null : (
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => props.onCompare({ from: view.version, to: latest })}
                        >
                          {KIN_DOCS.compare}
                        </Button>
                      )}
                      {view.current || props.onRestore === null ? null : (
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => props.onRestore?.(view.version)}
                        >
                          Restore
                        </Button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ol>
          )}
          {!state.more ? null : (
            <div className="flex items-center gap-3 pt-3">
              <Button
                size="xs"
                variant="outline"
                disabled={state.loadingMore}
                aria-busy={state.loadingMore}
                onClick={() => void list.loadMore()}
              >
                {state.moreFailed ? KIN_RETRY : KIN_DOCS.earlierVersions}
              </Button>
            </div>
          )}
        </div>
      </SheetPopup>
    </Sheet>
  );
}

/** One section changed by hand; a refusal keeps what was typed, and nothing else closes it. */
function KinDocSectionEditor(
  props: KinWorkTarget & {
    readonly docTitle: string;
    /** What the editor opened on (`kinDocEditOpen`): the save names it, never the doc as it reads now. */
    readonly opened: KinDocEditOpened;
    readonly onClose: () => void;
    readonly onSaved: (version: number) => void;
  },
) {
  const { environmentId, orgId, opened } = props;
  const send = useAtomCommand(kinClient.docEditSection, { reportFailure: false });
  const [text, setText] = useState(opened.was);
  const [requestId] = useState(randomUUID);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const changed = text !== opened.was;
  const save = async () => {
    if (busy || !changed) return;
    if (!kinHostConnected(environmentId)) return setProblem(KIN_DOCS.editOffline);
    const input = kinDocEditInput(orgId, opened, text, requestId);
    setBusy(true);
    setProblem(null);
    const outcome = kinDocEditOutcome(await send({ environmentId, input }));
    setBusy(false);
    if (outcome._tag === "refused") return setProblem(outcome.text);
    props.onSaved(outcome.doc.version.version);
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        // Typed words go only by Cancel, never by a stray click outside.
        if (!open && !busy && !changed) props.onClose();
      }}
    >
      <DialogPopup className="max-w-2xl">
        <form
          className="contents"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <DialogHeader>
            <DialogTitle>{KIN_DOCS.editing(opened.title)}</DialogTitle>
            <DialogDescription>{props.docTitle}</DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-3">
              <Textarea
                aria-label={KIN_DOCS.editing(opened.title)}
                rows={14}
                value={text}
                disabled={busy}
                autoFocus
                onChange={(event) => setText(event.target.value)}
              />
              {problem === null ? null : (
                <Alert variant="error">
                  <AlertDescription>{problem}</AlertDescription>
                </Alert>
              )}
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={props.onClose}>
              {KIN_DOCS.cancel}
            </Button>
            <Button type="submit" disabled={busy || !changed} aria-busy={busy}>
              {busy ? KIN_DOCS.saving : KIN_DOCS.save}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
