import { useAtom, useAtomValue } from "@effect/atom-react";
import type { CodeViewItem } from "@pierre/diffs";
import { useNavigate } from "@tanstack/react-router";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  isProjectWriteFileConflict,
  type ReviewDiffFileStat,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages } from "gt-react";
import { BotIcon, XIcon } from "lucide-react";
import { startTransition, useRef, useState } from "react";
import { readComposerDraftPrompt, useComposerDraftStore } from "~/composerDraftStore";
import { getRenderablePatch, resolveDiffThemeName } from "~/lib/diffRendering";
import { PREFERRED_HIGHLIGHTER } from "~/lib/syntaxHighlighting";
import { cn } from "~/lib/utils";
import { projectEnvironment } from "~/state/projects";
import { useEnvironmentQuery } from "~/state/query";
import { reviewEnvironment } from "~/state/review";
import { revisionedQuery } from "~/state/revisionedQuery";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { StyledDiffCodeView } from "../diffs/StyledDiffCodeView";
import { TV_FIELD, TV_GLASS, TV_MUTED, TvButton, TvModal } from "./TvControls";
import { tvFileName, tvWorkbenchKey, type TvCheckoutTarget } from "./TvWorkbenchExplorer";
import { tvWorkbenchDrafts } from "./tvWorkbenchDrafts";

const MODES = [
  { id: "code", label: msg("Code", { $context: "TV workbench view" }) },
  { id: "unified", label: msg("Diff", { $context: "TV workbench view" }) },
  { id: "split", label: msg("Split Diff", { $context: "TV workbench view" }) },
  { id: "edit", label: msg("Quick edit") },
] as const;
export type TvEditorMode = (typeof MODES)[number]["id"];
const PREVIEW_MAX_LINES = 400;
const PREVIEW_MAX_CHARS = 32 * 1024;

function previewPage(contents: string, offset: number) {
  const chunk = contents.slice(offset, offset + PREVIEW_MAX_CHARS);
  let end = chunk.length;
  let lineStart = 0;
  for (let line = 0; line < PREVIEW_MAX_LINES; line++) {
    const newline = chunk.indexOf("\n", lineStart);
    if (newline === -1) break;
    lineStart = newline + 1;
    if (line === PREVIEW_MAX_LINES - 1) end = lineStart;
  }
  return { text: chunk.slice(0, end), next: offset + end };
}

function TvPagedPreview({ contents }: { contents: string }) {
  const [offsets, setOffsets] = useState([0]);
  const { text, next } = previewPage(contents, offsets.at(-1) ?? 0);
  return (
    <>
      <p role="status" className={`px-3 py-2 text-tv-small ${TV_MUTED}`}>
        <T>Large preview shown in plain text, one page at a time.</T>
      </p>
      <pre key={next} className="min-h-0 flex-1 overflow-auto p-3 text-tv-small">
        {text}
      </pre>
      <div className="flex shrink-0 gap-2 p-2">
        {offsets.length > 1 ? (
          <TvButton compact onClick={() => startTransition(() => setOffsets(offsets.slice(0, -1)))}>
            <T>Previous preview page</T>
          </TvButton>
        ) : null}
        {next < contents.length ? (
          <TvButton compact onClick={() => startTransition(() => setOffsets([...offsets, next]))}>
            <T>Show more of the preview</T>
          </TvButton>
        ) : null}
      </div>
    </>
  );
}

export function TvWorkbenchEditor({
  target,
  thread,
  revision,
  tabs,
  active,
  mode,
  changed,
  change,
  onActivate,
  onClose,
  onMode,
  onSaved,
}: {
  target: TvCheckoutTarget;
  thread: ScopedThreadRef;
  revision: string | null;
  tabs: readonly string[];
  active: string | null;
  mode: TvEditorMode;
  changed: boolean;
  change: ReviewDiffFileStat | undefined;
  onActivate: (path: string) => void;
  onClose: (path: string) => void;
  onMode: (mode: TvEditorMode) => void;
  onSaved: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const { environmentId, cwd } = target;
  const canWrite = useAtomValue(projectEnvironment.writeFile.permissionAtom(environmentId));
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const write = useAtomCommand(projectEnvironment.writeFile, { reportFailure: false });
  const [drafts, setDrafts] = useAtom(tvWorkbenchDrafts(tvWorkbenchKey(target)));
  const [closePending, setClosePending] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ path: string; message: string } | null>(null);
  const preview = useRef<HTMLDivElement>(null);
  const edit = useRef<HTMLTextAreaElement>(null);
  const shownMode =
    !changed && (mode === "split" || mode === "unified")
      ? "code"
      : !canWrite && mode === "edit"
        ? "code"
        : mode;
  const isDiff = shownMode === "split" || shownMode === "unified";
  const read = useEnvironmentQuery(
    active !== null && !isDiff
      ? revisionedQuery(
          projectEnvironment.readFile({
            environmentId,
            input: { cwd, relativePath: active, includeSha256: true },
          }),
          revision,
        )
      : null,
    m,
  );
  const diff = useEnvironmentQuery(
    active !== null && isDiff
      ? revisionedQuery(
          reviewEnvironment.diffPreview({
            environmentId,
            input: {
              cwd,
              sourceKind: "working-tree",
              file: {
                path: active,
                previousPath: change?.previousPath ?? null,
                sourceKind: "working-tree",
                ...(change?.changeType ? { changeType: change.changeType } : {}),
              },
            },
          }),
          revision,
        )
      : null,
    m,
  );
  const source = diff.data?.sources.find((entry) => entry.kind === "working-tree");
  const file = read.data;
  const contents = isDiff ? source?.diff : file?.contents;
  const large = contents !== undefined && previewPage(contents, 0).next < contents.length;
  const patch = getRenderablePatch(
    large ? undefined : source?.diff,
    `tv:${environmentId}:${cwd}`,
    { compactPartialHunkOffsets: true },
    m,
  );
  const draft = active === null || !Object.hasOwn(drafts, active) ? undefined : drafts[active];
  const saving = draft?.status === "saving";
  const conflict =
    draft !== undefined &&
    (draft.status === "conflict" ||
      (read.data?.sha256 !== undefined && draft.baseSha256 !== read.data.sha256));
  const deleted = change?.changeType === "deleted";
  const pending = isDiff ? diff.isPending : read.isPending;
  const error =
    (isDiff ? diff.error : read.error) ?? (failure?.path === active ? failure?.message : undefined);
  const items: CodeViewItem<never>[] =
    patch?.kind === "files"
      ? patch.files.map((file, index) => ({
          id: file.cacheKey ?? `${file.name}:${index}`,
          type: "diff",
          fileDiff: file,
        }))
      : active !== null && file && !large && shownMode === "code"
        ? [
            {
              id: active,
              version: read.dataUpdatedAt,
              type: "file",
              file: { name: active, contents: file.contents },
            },
          ]
        : [];

  function discard(path: string) {
    setDrafts((current) => {
      const next = { ...current };
      delete next[path];
      return next;
    });
  }
  function close(path: string) {
    if (Object.hasOwn(drafts, path)) setClosePending(path);
    else onClose(path);
  }
  async function save() {
    if (
      active === null ||
      !draft ||
      draft.base === draft.text ||
      !canWrite ||
      !read.data?.sha256 ||
      read.data.truncated ||
      large ||
      conflict ||
      saving ||
      deleted
    )
      return;
    setFailure(null);
    setDrafts((current) => ({ ...current, [active]: { ...draft, status: "saving" } }));
    const result = await write({
      environmentId,
      input: { cwd, relativePath: active, contents: draft.text, expectedSha256: draft.baseSha256 },
    });
    if (result._tag === "Success") {
      discard(active);
      onSaved();
    } else {
      const cause = result._tag === "Failure" ? squashAtomCommandFailure(result) : undefined;
      if (isProjectWriteFileConflict(cause)) {
        setDrafts((current) => ({ ...current, [active]: { ...draft, status: "conflict" } }));
        read.refresh();
      } else {
        setDrafts((current) => ({ ...current, [active]: draft }));
        setFailure({
          path: active,
          message: thrownErrorMessage(cause) ?? gt("Could not save the file."),
        });
      }
    }
  }
  function handoff() {
    if (active === null || !canOperate) return;
    const selection = document.getSelection();
    const selectionRoot = selection?.anchorNode?.getRootNode();
    const selectionElement =
      selectionRoot instanceof ShadowRoot ? selectionRoot.host : selection?.anchorNode;
    const editor = edit.current;
    const selected = editor
      ? editor.value.slice(editor.selectionStart, editor.selectionEnd)
      : selectionElement && preview.current?.contains(selectionElement)
        ? (selection?.toString() ?? "")
        : "";
    const request = `Please help me modify ${JSON.stringify(active)} in the checkout ${JSON.stringify(cwd)}.${selected.trim() ? `\n\nSelected context:\n${selected.slice(0, 4_000)}` : ""}`;
    const existing = readComposerDraftPrompt(thread);
    useComposerDraftStore
      .getState()
      .setPrompt(thread, existing?.trim() ? `${existing}\n\n${request}` : request);
    void navigate({ to: "/tv/$environmentId/$threadId", params: thread });
  }

  return (
    <section
      data-workbench-editor
      className={`${TV_GLASS} flex min-h-0 min-w-0 flex-col gap-1.5 p-2`}
      aria-label={gt("Code editor")}
    >
      <div
        role="group"
        aria-label={gt("Open files")}
        className="flex shrink-0 gap-1.5 overflow-x-auto p-1"
      >
        {tabs.length ? (
          tabs.map((path) => (
            <div key={path} className="flex shrink-0 items-center gap-0.5">
              <TvButton
                compact
                className="max-w-40"
                title={path}
                aria-description={Object.hasOwn(drafts, path) ? gt("Unsaved changes") : undefined}
                aria-pressed={path === active}
                onClick={() => onActivate(path)}
              >
                <span className="truncate">
                  {tvFileName(path)}
                  {Object.hasOwn(drafts, path) ? " •" : ""}
                </span>
              </TvButton>
              <TvButton
                compact
                disabled={Object.hasOwn(drafts, path) && drafts[path]?.status === "saving"}
                aria-label={gt("Close {file}", { file: tvFileName(path) })}
                onClick={() => close(path)}
              >
                <XIcon className="size-4" aria-hidden="true" />
              </TvButton>
            </div>
          ))
        ) : (
          <p className={`py-1 text-tv-small ${TV_MUTED}`}>
            <T>No files open</T>
          </p>
        )}
      </div>
      {active !== null ? (
        <>
          <code className="shrink-0 truncate px-1 text-tv-small text-(--silk-violet)">
            {active}
          </code>
          <div
            className="flex shrink-0 flex-wrap items-center gap-1 p-0.5"
            role="group"
            aria-label={gt("Editor view")}
          >
            {MODES.map(({ id, label }) => (
              <TvButton
                compact
                key={id}
                aria-pressed={shownMode === id}
                disabled={
                  id === "edit"
                    ? !canWrite || deleted || !!file?.truncated || (!isDiff && large)
                    : id !== "code" && !changed
                }
                onClick={() => onMode(id)}
              >
                {m(label)}
              </TvButton>
            ))}
            {shownMode === "edit" && !large && !file?.truncated ? (
              <TvButton
                compact
                silk
                disabled={
                  !draft ||
                  !read.data?.sha256 ||
                  read.data.truncated ||
                  pending ||
                  conflict ||
                  saving
                }
                onClick={() => void save()}
              >
                <T>Save file</T>
              </TvButton>
            ) : null}
          </div>
        </>
      ) : null}
      <div
        ref={preview}
        data-workbench-code={shownMode}
        className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-(--silk-soft-edge) bg-(--code-background)"
      >
        {error ? (
          <p role="alert" className="px-3 py-2 text-tv-small text-(--silk-rose)">
            {error}
          </p>
        ) : null}
        {conflict ? (
          <div className="flex flex-wrap items-center gap-2 px-3 py-2 text-tv-small" role="alert">
            <T>The file changed on the host. Reload it before editing.</T>
            <TvButton compact onClick={() => active && discard(active)}>
              <T>Discard draft</T>
            </TvButton>
          </div>
        ) : null}
        {source?.truncated || read.data?.truncated ? (
          <p role="status" className={`px-3 py-2 text-tv-small ${TV_MUTED}`}>
            <T>This preview is truncated by the host.</T>
          </p>
        ) : null}
        {large && contents !== undefined ? (
          <TvPagedPreview
            key={`${active}:${isDiff}:${source?.diffHash ?? read.dataUpdatedAt}`}
            contents={contents}
          />
        ) : shownMode === "edit" &&
          (draft || file?.sha256) &&
          !file?.truncated &&
          active !== null ? (
          <textarea
            ref={edit}
            className={cn(
              TV_FIELD,
              "min-h-0 flex-1 resize-none rounded-none border-0 bg-(--code-background) font-mono text-tv-small",
            )}
            aria-label={gt("Edit file contents")}
            readOnly={saving || conflict || !file?.sha256}
            spellCheck={false}
            value={draft?.text ?? file?.contents ?? ""}
            onChange={(event) => {
              const text = event.currentTarget.value;
              if (!file?.sha256) return;
              const base = draft?.base ?? file.contents;
              const baseSha256 = draft?.baseSha256 ?? file.sha256;
              if (text === base) discard(active);
              else setDrafts((current) => ({ ...current, [active]: { text, base, baseSha256 } }));
            }}
          />
        ) : shownMode === "edit" && file && !file.truncated && !file.sha256 ? (
          <p role="status" className={`m-auto p-4 text-center text-tv-small ${TV_MUTED}`}>
            <T>This host does not support safe file editing.</T>
          </p>
        ) : patch?.kind === "raw" ? (
          <pre className="min-h-0 flex-1 overflow-auto p-3 text-tv-small">{patch.text}</pre>
        ) : items.length ? (
          <StyledDiffCodeView<never>
            fixedDark
            key={`${active}:${isDiff}`}
            className="min-h-0 flex-1 overflow-auto [--background:#0e0a1c] [--code-foreground:#f5f1ff]"
            items={items}
            options={{
              theme: resolveDiffThemeName("dark"),
              themeType: "dark",
              preferredHighlighter: PREFERRED_HIGHLIGHTER,
              diffStyle: shownMode === "split" ? "split" : "unified",
              overflow: "scroll",
              disableFileHeader: true,
            }}
            unsafeCSSExtra={`
              :host { --diffs-bg: var(--code-background); background-color: var(--code-background); }
              [data-file] { transition: none; }
            `}
          />
        ) : !error ? (
          <p role="status" className={`m-auto p-4 text-center text-tv-small ${TV_MUTED}`}>
            {active === null
              ? gt("Open a file to see its code or changes.")
              : pending
                ? gt("Loading file…")
                : isDiff
                  ? gt("No patch available for this file.")
                  : gt("File contents are unavailable.")}
          </p>
        ) : null}
      </div>
      {active !== null && !canWrite ? (
        <p className={`px-1 text-tv-small ${TV_MUTED}`}>
          <T>Read only</T>
        </p>
      ) : null}
      {active !== null && canOperate ? (
        <TvButton
          compact
          className="self-end"
          onPointerDown={(event) => event.preventDefault()}
          onClick={handoff}
        >
          <BotIcon className="size-4" aria-hidden="true" /> <T>Ask the agent to edit this file</T>
        </TvButton>
      ) : null}
      {closePending !== null ? (
        <TvModal
          title={gt("Discard unsaved file edits?")}
          open
          onOpenChange={(open) => {
            if (!open) setClosePending(null);
          }}
        >
          <div className="flex justify-end gap-2 p-4">
            <TvButton onClick={() => setClosePending(null)}>
              <T>Keep editing</T>
            </TvButton>
            <TvButton
              silk
              onClick={() => {
                discard(closePending);
                onClose(closePending);
                setClosePending(null);
              }}
            >
              <T>Discard draft</T>
            </TvButton>
          </div>
        </TvModal>
      ) : null}
    </section>
  );
}
