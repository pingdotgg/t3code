import { useAtomValue } from "@effect/atom-react";
import { normalizeLineBreaks, type FileContents } from "@pierre/diffs";
import { Editor, type EditorFactory, type EditorOptions, type Marker } from "@pierre/diffs/edit";
import { EditProvider, File, Virtualizer } from "@pierre/diffs/react";
import {
  type EnvironmentId,
  type WorkflowDefinitionProblem,
  type WorkflowSummary,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  atomCommandFailureMessage,
} from "@t3tools/client-runtime/state/runtime";
import { useBlocker } from "@tanstack/react-router";
import { getMessages, T, useGT, Var, part as gtPart, plural } from "gt-react";
import { ChevronRightIcon, CopyIcon, FileCode2Icon, FolderIcon, PlusIcon } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";

import { requestConfirmDialog } from "../../confirmDialog";
import { useTheme } from "../../hooks/useTheme";
import { useDiffThemeName } from "../../lib/diffRendering";
import { PREFERRED_HIGHLIGHTER } from "../../lib/syntaxHighlighting";
import { cn, isMacPlatform } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { DiffWorkerPoolProvider } from "../DiffWorkerPoolProvider";
import { useEditableAfterHighlight } from "../files/useEditableAfterHighlight";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import {
  type DiskChange,
  diskChange,
  groupWorkflowDefinitionFiles,
  isSaveChord,
  staleAfterSave,
} from "./WorkflowDefinitionEditor.logic";
import { WorkflowsEmpty } from "./WorkflowsEmpty";

type DefinitionEditor = Editor<"file", undefined, undefined>;
const createEditor: EditorFactory<undefined, undefined> = (editorType, options, editStateKey) =>
  new Editor(editorType, options, editStateKey);

const fileOf = (path: string, contents: string, revision: number): FileContents => ({
  name: path,
  contents,
  cacheKey: `workflow-definition:${path}:${revision}:${contents.length}`,
});

/** A problem that names a line, as a squiggle under that line. */
const markersOf = (problems: ReadonlyArray<WorkflowDefinitionProblem>): Array<Marker> =>
  problems.flatMap((problem) =>
    problem.line === undefined
      ? []
      : [
          {
            start: { line: problem.line - 1, character: 0 },
            end: { line: problem.line - 1, character: Number.MAX_SAFE_INTEGER },
            severity: "error" as const,
            message: problem.message,
            source: "workflows",
          },
        ],
  );

function ProblemList({
  title,
  problems,
}: {
  readonly title: string;
  readonly problems: ReadonlyArray<WorkflowDefinitionProblem>;
}) {
  return (
    <div role="alert" className="shrink-0 border-b bg-destructive/4 px-4 py-2 text-xs">
      <p className="font-medium text-destructive-foreground">{title}</p>
      <ul className="mt-1 max-h-32 space-y-1 overflow-auto text-muted-foreground">
        {problems.map((problem) => (
          <li key={`${problem.line}:${problem.message}`} className="whitespace-pre-wrap">
            {problem.line === undefined ? null : (
              <span className="font-mono text-foreground">
                <T>
                  Line <Var>{problem.line}</Var>:
                </T>{" "}
              </span>
            )}
            {problem.message}
          </li>
        ))}
      </ul>
    </div>
  );
}

function findWorkflowDeclarationLine(source: string, workflowName: string): number | null {
  const escaped = workflowName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`\\bworkflow\\s*\\(\\s*["'\`]${escaped}["'\`]`);
  const match = pattern.exec(source);
  if (match === null) return null;
  let line = 1;
  for (let i = 0; i < match.index; i++) {
    if (source.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function Surface({
  environmentId,
  name,
  path,
  source,
  revision,
  onDisk,
  draft,
  offline,
  targetLine = null,
  onDelete,
  onClose,
  actions,
}: {
  readonly environmentId: EnvironmentId;
  readonly name: string;
  readonly path: string;
  readonly source: string;
  readonly revision: number;
  /** Why the file on disk is not what runs, when it is not. */
  readonly onDisk: ReadonlyArray<WorkflowDefinitionProblem>;
  /** What a file that is not on disk yet starts as. */
  readonly draft?: string;
  /** The environment is away: the draft stays, and nothing is sent until it is back. */
  readonly offline: boolean;
  /** Optional 1-based line number to scroll into view (e.g. from clicking a workflow). */
  readonly targetLine?: number | null | undefined;
  /** Take the file away, saying whether it went. Absent where that cannot be done. */
  readonly onDelete?: (() => Promise<boolean>) | undefined;
  /** Leave the file for the list. */
  readonly onClose: () => void;
  /** Where in the page's header the file's status and its actions go. */
  readonly actions: HTMLElement | null;
}) {
  const { resolvedTheme } = useTheme();
  const diffThemeName = useDiffThemeName(resolvedTheme);
  const gt = useGT();
  const canSave = useAtomValue(
    serverEnvironment.saveWorkflowDefinition.permissionAtom(environmentId),
  );
  const save = useAtomCommand(serverEnvironment.saveWorkflowDefinition, {
    label: "workflow definition save",
  });
  // What the draft started from. The file on disk moving past it is someone else's edit.
  const [baseline, setBaseline] = useState(source);
  // The file as this editor last took note of it, so only a real change on disk is acted on: after
  // a save, `source` is still the old text until the server's answer is read again.
  const [seen, setSeen] = useState(source);
  // The disk text that changed under the person's edits, until they settle it.
  const [staleAt, setStaleAt] = useState<DiskChange | null>(null);
  const stale = staleAt !== null;
  const [shown, setShown] = useState(() => fileOf(path, draft ?? source, revision));
  const [edited, setEdited] = useState<string | null>(draft ?? null);
  const [problems, setProblems] = useState<ReadonlyArray<WorkflowDefinitionProblem>>([]);
  // The last save wrote the file, so its problems are why it does not run, not why it was refused.
  const [written, setWritten] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  // The text a save in flight is writing, so its own echo from disk is told from a real change.
  const [savingText, setSavingText] = useState<string | null>(null);
  const saving = savingText !== null;
  const [savedOnce, setSavedOnce] = useState(false);
  const [deleting, setDeleting] = useState(false);
  // Set once the file is deleted, so leaving it does not ask about a draft of a file that is gone.
  const released = useRef(false);
  // A delete answered after the user moved on (this editor is keyed by file) must not close what is open now.
  const mounted = useRef(true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a pending delete reply has to know whether this editor is still the one on screen
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [seenRevision, setSeenRevision] = useState(revision);
  const editorRef = useRef<DefinitionEditor | null>(null);
  const scrollerHostRef = useRef<HTMLDivElement | null>(null);
  // The editor can emit uniform line endings when Undo restores text from a mixed-ending file.
  const normalizedBaseline = normalizeLineBreaks(baseline);
  const matchesBaseline = (text: string) => normalizeLineBreaks(text) === normalizedBaseline;
  const dirty = edited !== null && !matchesBaseline(edited);
  const adopt = () => {
    setBaseline(source);
    setShown(fileOf(path, source, revision));
    setEdited(null);
    setProblems([]);
    setFailure(null);
    setSavedOnce(false);
    setStaleAt(null);
  };
  if (source !== seen) {
    setSeen(source);
    // With nothing of the person's own in the editor, it follows the file.
    const change = diskChange({ source, baseline, dirty, saving: savingText });
    if (change === "stale") setStaleAt({ source });
    else if (change === "settle") setStaleAt(null);
    else if (change === "follow") adopt();
  }
  // Why a saved file did not run is old news once the server loads it cleanly.
  if (revision !== seenRevision) {
    setSeenRevision(revision);
    if (written && onDisk.length === 0) setProblems([]);
  }
  const { ready: editable, onPostRender } = useEditableAfterHighlight(shown);

  const saveNow = async () => {
    if (!dirty || saving || deleting || offline || !canSave || edited === null) return;
    // Saving over a change on disk that was already shown is a choice. One that lands while this
    // save is out is not, and stays shown.
    const overwrote = staleAt;
    setSavingText(edited);
    setFailure(null);
    const result = await save({ environmentId, input: { name, source: edited } });
    setSavingText(null);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        setFailure(atomCommandFailureMessage(result, await getMessages()));
      }
      return;
    }
    setProblems(result.value.problems);
    setWritten(result.value.changed);
    if (!result.value.changed) return;
    setBaseline(edited);
    setStaleAt((now) => staleAfterSave(now, overwrote));
    setSavedOnce(true);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing) return;
    if (!isSaveChord(event, isMacPlatform(navigator.platform))) return;
    event.preventDefault();
    if (!event.repeat) void saveNow();
  };
  const deleteNow = async () => {
    if (onDelete === undefined || deleting || saving) return;
    // Busy from the dialog on, so a save cannot slip in while it asks.
    setDeleting(true);
    const gone = await onDelete();
    setDeleting(false);
    if (!gone || !mounted.current) return;
    released.current = true;
    onClose();
  };
  // Leaving with an unsaved draft, by a link in the app or by closing the tab, asks first.
  useBlocker({
    shouldBlockFn: async () =>
      dirty &&
      !released.current &&
      !(await (requestConfirmDialog(gt`Leave without saving? Your changes to this file are lost.`, {
        variant: "destructive",
      }) ?? Promise.resolve(false))),
    enableBeforeUnload: () => dirty && !released.current,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the editor draws markers itself and takes them only through its own method
  useEffect(() => {
    editorRef.current?.setMarkers(markersOf(problems));
  }, [problems]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the rendered code viewport to the requested workflow declaration line
  useEffect(() => {
    if (targetLine === null || targetLine <= 1 || !editable) return;
    const host = scrollerHostRef.current;
    if (host === null) return;
    const lineCount = Math.max(1, source.split("\n").length);
    const scroller = host.querySelector<HTMLElement>(".overflow-auto");
    if (scroller === null) return;
    const ratio = Math.max(0, Math.min(1, (targetLine - 3) / lineCount));
    scroller.scrollTo({ top: Math.round(scroller.scrollHeight * ratio), behavior: "smooth" });
  }, [targetLine, editable, source]);

  const editorOptions: EditorOptions<"file", undefined, undefined> = {
    onAttach: (editor) => {
      editorRef.current = editor;
      editor.setMarkers(markersOf(problems));
    },
    onComplete: () => {
      editorRef.current = null;
    },
  };
  const status = offline
    ? gt`Not connected`
    : saving
      ? gt`Checking…`
      : dirty
        ? gt`Unsaved changes`
        : savedOnce && problems.length === 0 && onDisk.length === 0 && failure === null
          ? gt`Saved and running`
          : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col" onKeyDown={onKeyDown}>
      {actions === null
        ? null
        : createPortal(
            <>
              <span className="shrink-0 text-xs text-muted-foreground" role="status">
                {canSave || offline ? status : gt`Read-only`}
              </span>
              {canSave && onDelete !== undefined ? (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={saving || deleting || offline}
                  onClick={() => void deleteNow()}
                >
                  <T context="verb, delete the workflow file">Delete</T>
                </Button>
              ) : null}
              {canSave ? (
                <Button
                  size="sm"
                  variant={dirty ? "default" : "outline"}
                  disabled={!dirty || saving || deleting || offline}
                  onClick={() => void saveNow()}
                >
                  <T context="verb, save the workflow file">Save</T>
                </Button>
              ) : null}
            </>,
            actions,
          )}
      {stale ? (
        <div role="status" className="flex shrink-0 items-center gap-3 border-b px-4 py-2 text-xs">
          <span className="min-w-0 flex-1 text-muted-foreground">
            <T>The file changed on disk while you were editing. Saving replaces that change.</T>
          </span>
          <Button size="xs" variant="outline" disabled={saving} onClick={adopt}>
            <T>Load the file and drop my changes</T>
          </Button>
        </div>
      ) : null}
      {onDisk.length > 0 && problems.length === 0 ? (
        <ProblemList
          title={gt`The file on disk does not load. The last version that did keeps running.`}
          problems={onDisk}
        />
      ) : null}
      {problems.length > 0 ? (
        <ProblemList
          title={
            written
              ? gt`Saved, but it does not run yet.`
              : gt`Not saved. Nothing changed on the server.`
          }
          problems={problems}
        />
      ) : null}
      {failure === null ? null : (
        <ProblemList title={gt`Could not save`} problems={[{ message: failure }]} />
      )}
      <div ref={scrollerHostRef} className="flex min-h-0 flex-1 flex-col">
        <EditProvider createEditor={createEditor}>
          <Virtualizer
            className="min-h-0 flex-1 overflow-auto"
            config={{ overscrollSize: 600, intersectionObserverMargin: 1200 }}
          >
            <File
              file={shown}
              // A draft stays editable while the permission is briefly unknown, so it is not lost.
              edit={editable && (canSave || dirty)}
              editorOptions={editorOptions}
              onEditChange={({ file }) => {
                // Undoing every edit over a change on disk leaves nothing of the person's own, so
                // the editor takes up the file as it is now.
                if (stale && !saving && matchesBaseline(file.contents)) adopt();
                else setEdited(file.contents);
              }}
              options={{
                disableFileHeader: true,
                overflow: "scroll",
                theme: diffThemeName,
                preferredHighlighter: PREFERRED_HIGHLIGHTER,
                themeType: resolvedTheme,
                onPostRender: (_container, instance, phase) => onPostRender(instance.file, phase),
              }}
              className="min-h-full"
            />
          </Virtualizer>
        </EditProvider>
      </div>
    </div>
  );
}

function ReadonlySurface({
  path,
  source,
  revision,
  actions,
}: {
  readonly path: string;
  readonly source: string;
  readonly revision: number;
  readonly actions: HTMLElement | null;
}) {
  const { resolvedTheme } = useTheme();
  const diffThemeName = useDiffThemeName(resolvedTheme);
  const shown = fileOf(path, source, revision);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {actions === null
        ? null
        : createPortal(
            <span className="text-xs text-muted-foreground">
              <T context="workflow subfolder file preview status">Read-only</T>
            </span>,
            actions,
          )}
      <Virtualizer
        className="min-h-0 flex-1 overflow-auto"
        config={{ overscrollSize: 600, intersectionObserverMargin: 1200 }}
      >
        <File
          file={shown}
          options={{
            disableFileHeader: true,
            overflow: "scroll",
            theme: diffThemeName,
            preferredHighlighter: PREFERRED_HIGHLIGHTER,
            themeType: resolvedTheme,
          }}
          className="min-h-full"
        />
      </Virtualizer>
    </div>
  );
}

const NEW_FILE = `const { workflow, step, agent, ask, stop } = T3;

workflow(
  "my-workflow",
  { version: 1, payload: Schema.Struct({}) },
  Effect.fn(function* () {
    // yield* agent("first", { project: "/path/to/project", brief: "What to do." });
  }),
);
`;

/**
 * The files that define this server's workflows: the list of them, or `file` in an editor. A
 * `file` the folder does not have yet is a new one, which exists once it is saved.
 */
export default function WorkflowDefinitionEditor({
  environmentId,
  file,
  targetWorkflow = null,
  away,
  onOpen,
  actions,
}: {
  readonly environmentId: EnvironmentId;
  readonly file: string | null;
  readonly targetWorkflow?: string | null | undefined;
  /** The environment's name while it is not connected. */
  readonly away: string | null;
  readonly onOpen: (file: string | null, workflowName?: string) => void;
  readonly actions: HTMLElement | null;
}) {
  const query = useEnvironmentQuery(
    serverEnvironment.workflowDefinition({ environmentId, input: {} }),
  );
  const liveRuns = useAtomValue(serverEnvironment.workflowsLive({ environmentId, input: {} }));
  const snapshotWorkflows = liveRuns._tag === "Success" ? liveRuns.value.workflows : [];
  const snapshotRuns = liveRuns._tag === "Success" ? liveRuns.value.runs : [];
  const registeredByName = new Map<string, WorkflowSummary>(
    snapshotWorkflows.map((workflow) => [workflow.name, workflow]),
  );
  const [focusedWorkflow, setFocusedWorkflow] = useState<string | null>(targetWorkflow);
  const canChange = useAtomValue(
    serverEnvironment.saveWorkflowDefinition.permissionAtom(environmentId),
  );
  const remove = useAtomCommand(serverEnvironment.deleteWorkflowDefinition, {
    label: "workflow definition delete",
  });
  const gt = useGT();
  const [naming, setNaming] = useState<string | null>(null);
  const [openFolders, setOpenFolders] = useState<ReadonlySet<string>>(() => new Set());
  const toggleFolder = (folder: string) =>
    setOpenFolders((current) => {
      const next = new Set(current);
      if (next.has(folder)) next.delete(folder);
      else next.add(folder);
      return next;
    });
  // What the last delete said, on the page it belongs to: the file, or the list once it is gone.
  const [refusal, setRefusal] = useState<{
    readonly at: string | null;
    readonly problems: ReadonlyArray<WorkflowDefinitionProblem>;
    readonly deleted: boolean;
  } | null>(null);
  // Data already read stays on screen through a failed refresh or a dropped connection.
  if (!query.data) {
    if (away !== null) {
      return (
        <WorkflowsEmpty
          title={gt`${{ name: away }} is not connected`}
          description={gt`Its workflows show again when it reconnects. Pick another environment to see its runs.`}
        />
      );
    }
    if (query.error) {
      return (
        <WorkflowsEmpty title={gt`Could not read the workflow files`} description={query.error} />
      );
    }
    return (
      <p className="p-6 text-sm text-muted-foreground" role="status">
        <T>Loading the workflow files…</T>
      </p>
    );
  }
  const { directory, single, files, problems, revision } = query.data;
  const open = (next: string | null, workflowName?: string) => {
    setRefusal(null);
    setFocusedWorkflow(workflowName ?? null);
    onOpen(next, workflowName);
  };
  const begin = () => {
    const wanted = (naming ?? "").trim();
    if (wanted === "") return;
    setNaming(null);
    open(/\.(ts|mts|js|mjs)$/.test(wanted) ? wanted : `${wanted}.ts`);
  };
  const removeFile = async (target: string) => {
    const confirmed = await (requestConfirmDialog(
      gt`Delete ${{ file: target }}? The workflows it defines can no longer be started.`,
      { variant: "destructive" },
    ) ?? Promise.resolve(false));
    if (!confirmed) return false;
    const result = await remove({ environmentId, input: { name: target } });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        setRefusal({
          at: target,
          problems: [{ message: atomCommandFailureMessage(result, await getMessages()) }],
          deleted: false,
        });
      }
      return false;
    }
    const { changed } = result.value;
    setRefusal(
      result.value.problems.length === 0
        ? null
        : { at: changed ? null : target, problems: result.value.problems, deleted: changed },
    );
    return changed;
  };
  const refused = refusal !== null && refusal.at === file ? refusal : null;
  const between = (
    <>
      {away === null ? null : (
        <div role="status" className="shrink-0 border-b px-4 py-2 text-xs text-muted-foreground">
          {gt`${{ name: away }} is not connected. What you write here stays, and saves once it is back.`}
        </div>
      )}
      {query.error === null || away !== null ? null : (
        <ProblemList
          title={gt`Could not read the workflow files`}
          problems={[{ message: query.error }]}
        />
      )}
      {problems.length === 0 && refused === null ? null : (
        <ProblemList
          title={
            refused !== null
              ? refused.deleted
                ? gt`Deleted, but what runs has not caught up yet.`
                : gt`Not deleted. Nothing changed on the server.`
              : gt`These files do not fit together. What ran before keeps running.`
          }
          problems={refused !== null ? refused.problems : problems}
        />
      )}
    </>
  );

  const describeWorkflowTag = (
    tag: string,
  ): { readonly name: string; readonly triggers: string | null } => {
    const name = tag.replace(/@\d+$/, "");
    const summary = registeredByName.get(name);
    const triggers =
      summary !== undefined && summary.triggers.length > 0 ? summary.triggers.join(", ") : null;
    return { name, triggers };
  };

  if (file !== null) {
    const shown = files.find((candidate) => candidate.name === file) ?? null;
    const shownWorkflows = (shown?.workflows ?? []).map(describeWorkflowTag);
    const activeJumpWorkflow = focusedWorkflow ?? targetWorkflow;
    const jumpLine =
      shown !== null && activeJumpWorkflow !== null
        ? findWorkflowDeclarationLine(shown.source, activeJumpWorkflow)
        : null;
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {between}
        {shownWorkflows.length === 0 ? null : (
          <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border/60 bg-card/25 px-4 py-1.5 text-xs">
            {shownWorkflows.map((item) => {
              const active = activeJumpWorkflow === item.name;
              return (
                <button
                  key={item.name}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setFocusedWorkflow(item.name)}
                  className={cn(
                    "inline-flex cursor-pointer items-center gap-1.5 rounded-md px-2 py-0.5 transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none",
                    active
                      ? "bg-accent font-medium text-foreground"
                      : "text-muted-foreground hover:bg-accent/55 hover:text-foreground",
                  )}
                >
                  <span className="font-mono">{item.name}</span>
                  {item.triggers === null ? null : (
                    <span className="text-muted-foreground">{item.triggers}</span>
                  )}
                </button>
              );
            })}
          </div>
        )}
        <DiffWorkerPoolProvider>
          {shown?.readonly === true ? (
            <ReadonlySurface
              key={file}
              path={`${directory}/${file}`}
              source={shown.source}
              revision={revision}
              actions={actions}
            />
          ) : (
            <Surface
              key={file}
              environmentId={environmentId}
              name={file}
              path={`${directory}/${file}`}
              source={shown?.source ?? ""}
              revision={revision}
              onDisk={shown?.problems ?? []}
              targetLine={jumpLine}
              {...(shown === null ? { draft: NEW_FILE } : {})}
              offline={away !== null}
              onDelete={single || shown === null ? undefined : () => removeFile(file)}
              onClose={() => onOpen(null)}
              actions={actions}
            />
          )}
        </DiffWorkerPoolProvider>
      </div>
    );
  }

  const { topLevel, folders } = groupWorkflowDefinitionFiles(files);
  // Build a workflow-first registry joined with defining files and live run counts.
  const fileByWorkflow = new Map<
    string,
    { readonly fileName: string; readonly hasProblems: boolean; readonly line: number | null }
  >();
  for (const candidate of topLevel) {
    for (const tag of candidate.workflows) {
      const name = tag.replace(/@\d+$/, "");
      if (!fileByWorkflow.has(name)) {
        fileByWorkflow.set(name, {
          fileName: candidate.name,
          hasProblems: candidate.problems.length > 0,
          line: findWorkflowDeclarationLine(candidate.source, name),
        });
      }
    }
  }
  const activeCountByWorkflow = new Map<string, number>();
  for (const runItem of snapshotRuns) {
    if (runItem.endedAt === null) {
      activeCountByWorkflow.set(
        runItem.workflow,
        (activeCountByWorkflow.get(runItem.workflow) ?? 0) + 1,
      );
    }
  }
  const registeredRows = snapshotWorkflows.map((summary) => {
    const loc = fileByWorkflow.get(summary.name);
    return {
      summary,
      fileName: loc?.fileName ?? null,
      line: loc?.line ?? null,
      hasProblems: loc?.hasProblems ?? false,
      activeCount: activeCountByWorkflow.get(summary.name) ?? 0,
    };
  });
  const unindexedFiles = topLevel.filter(
    (candidate) => candidate.workflows.length === 0 || candidate.problems.length > 0,
  );
  const folderRow = (group: (typeof folders)[number]) => {
    const expanded = openFolders.has(group.folder);
    return (
      <li key={`folder:${group.folder}`}>
        <button
          type="button"
          aria-expanded={expanded}
          className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-2 text-start text-sm hover:bg-accent/50 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          onClick={() => toggleFolder(group.folder)}
        >
          <ChevronRightIcon
            aria-hidden
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground transition-transform",
              expanded && "rotate-90",
            )}
          />
          <FolderIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate font-mono text-sm">
            {group.folder === "" ? "." : `${group.folder}/`}
          </span>
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
            {gt`${plural(
              { count: group.files.length },
              {
                one: gtPart`${{ count: group.files.length }} file`,
                other: gtPart`${{ count: group.files.length }} files`,
              },
            )}`}
          </span>
        </button>
        {expanded ? (
          <ul className="mb-2 space-y-0.5 pl-6">
            {group.files.map(({ file: sub, basename }) => (
              <li key={sub.name}>
                <button
                  type="button"
                  className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-start hover:bg-accent/50 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  onClick={() => open(sub.name)}
                >
                  <FileCode2Icon
                    aria-hidden
                    className="size-3.5 shrink-0 text-muted-foreground/70"
                  />
                  <span className="min-w-0 flex-1 truncate font-mono text-xs">{basename}</span>
                </button>
              </li>
            ))}
          </ul>
        ) : null}
      </li>
    );
  };

  const formatWorkflowList = (tags: ReadonlyArray<string>) => {
    if (tags.length === 0) return gt`Defines no workflows`;
    const entries = tags.map((tag) => {
      const info = describeWorkflowTag(tag);
      const summary = registeredByName.get(info.name);
      return summary !== undefined && summary.triggers.length > 0
        ? `${info.name} (${info.triggers})`
        : info.name;
    });
    const shown = entries.slice(0, 3);
    const extra = entries.length - shown.length;
    return extra > 0 ? `${shown.join(", ")} +${extra}` : shown.join(", ");
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {between}
      <div className="scrollbar-gutter-both min-h-0 flex-1 overflow-auto">
        <div className="w-full max-w-[920px] space-y-5 px-6 pt-6 pb-10">
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-xl leading-7 font-semibold">
              <T context="workflow definition files">Definitions</T>
            </h2>
            {single || !canChange ? null : naming === null ? (
              <Button size="compact" variant="ghost" onClick={() => setNaming("")}>
                <PlusIcon />
                <T>New file</T>
              </Button>
            ) : (
              <form
                className="flex shrink-0 items-center gap-1"
                onSubmit={(event) => {
                  event.preventDefault();
                  begin();
                }}
              >
                <Input
                  autoFocus
                  size="sm"
                  aria-label={gt`File name`}
                  placeholder="release.ts"
                  value={naming}
                  onChange={(event) => setNaming(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") setNaming(null);
                  }}
                />
                <Button size="sm" type="submit" variant="outline">
                  <T context="verb, create the workflow file">Create</T>
                </Button>
              </form>
            )}
          </div>
          {files.length === 0 ? (
            <p className="py-8 text-center text-sm text-muted-foreground">
              <T>
                No workflows yet. Make the first file here, or ask an agent to write one in that
                folder.
              </T>
            </p>
          ) : (
            <div className="space-y-6">
              {registeredRows.length > 0 ? (
                <section aria-label={gt`Registered workflows`}>
                  <h3 className="mb-2 text-xs font-medium text-muted-foreground">
                    <T>Registered workflows</T>
                  </h3>
                  <ul className="-mx-2 divide-y divide-border/60">
                    {registeredRows.map((entry) => (
                      <li key={`${entry.summary.name}@${entry.summary.version}`}>
                        <button
                          type="button"
                          disabled={entry.fileName === null}
                          className="flex w-full cursor-pointer items-center gap-3 rounded-md px-2 py-2.5 text-start hover:bg-accent/50 disabled:cursor-default disabled:hover:bg-transparent focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                          onClick={() =>
                            entry.fileName !== null && open(entry.fileName, entry.summary.name)
                          }
                        >
                          <span className="min-w-0 flex-1">
                            <span className="flex items-baseline gap-2">
                              <span className="truncate font-mono text-sm font-medium text-foreground">
                                {entry.summary.name}
                              </span>
                              <span className="shrink-0 font-mono text-xs text-muted-foreground">
                                {`v${entry.summary.version}`}
                              </span>
                              {entry.summary.triggers.length > 0 ? (
                                <span className="truncate rounded-sm bg-muted/60 px-1.5 py-0.5 text-2xs text-muted-foreground">
                                  {entry.summary.triggers.join(", ")}
                                </span>
                              ) : null}
                            </span>
                            {entry.fileName === null ? null : (
                              <span className="mt-0.5 block truncate font-mono text-xs text-muted-foreground">
                                {entry.line !== null
                                  ? `${entry.fileName}:${entry.line}`
                                  : entry.fileName}
                              </span>
                            )}
                          </span>
                          {entry.hasProblems ? (
                            <span className="shrink-0 text-xs font-medium text-destructive-foreground">
                              <T>Saved; last working version active</T>
                            </span>
                          ) : entry.activeCount > 0 ? (
                            <span className="shrink-0 text-xs font-medium text-info-foreground tabular-nums">
                              {gt`${{ count: entry.activeCount }} active`}
                            </span>
                          ) : null}
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              ) : null}
              {registeredRows.length === 0 || unindexedFiles.length > 0 ? (
                <section aria-label={gt`Files`}>
                  {registeredRows.length > 0 ? (
                    <h3 className="mb-2 text-xs font-medium text-muted-foreground">
                      <T>Other files</T>
                    </h3>
                  ) : null}
                  <ul className="-mx-2 divide-y divide-border/60">
                    {(registeredRows.length === 0 ? topLevel : unindexedFiles).map((candidate) => (
                      <li key={candidate.name}>
                        <button
                          type="button"
                          className="flex w-full cursor-pointer items-center gap-3 rounded-md px-2 py-2.5 text-start hover:bg-accent/50 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                          onClick={() => open(candidate.name)}
                        >
                          <span className="min-w-0 flex-1">
                            <span className="block truncate font-mono text-sm">
                              {candidate.name}
                            </span>
                            <span className="block truncate text-xs text-muted-foreground">
                              {formatWorkflowList(candidate.workflows)}
                            </span>
                          </span>
                          {candidate.problems.length > 0 ? (
                            <span className="shrink-0 text-xs font-medium text-destructive-foreground">
                              {candidate.workflows.length > 0 ? (
                                <T>Saved; last working version active</T>
                              ) : (
                                <T>Does not load</T>
                              )}
                            </span>
                          ) : null}
                        </button>
                      </li>
                    ))}
                    {registeredRows.length === 0 ? folders.map(folderRow) : null}
                  </ul>
                </section>
              ) : null}
            </div>
          )}
          <div className="flex items-center gap-1.5 pt-2 text-xs text-muted-foreground/75">
            <span className="min-w-0 truncate font-mono">{directory}</span>
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Copy path`}
              onClick={() => void navigator.clipboard.writeText(directory)}
            >
              <CopyIcon />
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
