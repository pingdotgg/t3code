import { useEffect, useId, useMemo, useState } from "react";
import {
  CheckIcon,
  CircleDotIcon,
  ExternalLinkIcon,
  FolderGit2Icon,
  GitBranchIcon,
  Link2Icon,
  Loader2Icon,
  SearchIcon,
  SparklesIcon,
  XIcon,
} from "lucide-react";

import { cn } from "../lib/utils";
import {
  sanitizeNewRefName,
  T3Dialog,
  T3DialogDescription,
  T3DialogFooter,
  T3DialogHeader,
  T3DialogPanel,
  T3DialogPopup,
  T3DialogTitle,
  trimAsciiWhitespace,
  usePaginatedBranches,
  useProjectIssues,
  type IssueListEntry,
  type PersistedWorkspaceIssueLink,
  type ProjectWorkspaceGroup,
} from "./t3Adapter";

function normalizeFsPath(p: string | null | undefined): string {
  if (!p) return "";
  return p.replace(/[\\/]+/g, "/").replace(/\/$/, "").toLowerCase();
}

function slugifyBranchSegment(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9/_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-/]+|[-/]+$/g, "")
    .slice(0, 52);
}

function deriveNamesFromIssue(issue: IssueListEntry): {
  readonly worktreeName: string;
  readonly branchName: string;
} {
  const keySlug = issue.displayKey.replace(/^#/, "").toLowerCase();
  const titleSlug = slugifyBranchSegment(issue.title);
  const combined = titleSlug ? `${keySlug}-${titleSlug}` : keySlug;
  const branchName = sanitizeNewRefName(combined) || `issue-${issue.key}`;
  const worktreeName = `${issue.displayKey} ${issue.title}`.slice(0, 64);
  return { worktreeName, branchName };
}

function trackerLabel(tracker: string): string {
  if (tracker === "gitlab") return "GitLab";
  if (tracker === "github") return "GitHub";
  if (tracker === "linear") return "Linear";
  if (tracker === "jira") return "Jira";
  return tracker;
}

export interface CreateWorktreeSubmitPayload {
  readonly name: string;
  readonly branchName: string;
  readonly baseRef: string;
  readonly linkedIssue: PersistedWorkspaceIssueLink | null;
  readonly seedPrompt: string;
}

export interface AddExistingWorktreePayload {
  readonly worktreePath: string;
  readonly branch: string;
  readonly name?: string;
}

export function CreateWorktreeDialog({
  project,
  isCreating,
  onClose,
  onSubmit,
  onAddExisting,
}: {
  project: ProjectWorkspaceGroup | null;
  isCreating: boolean;
  onClose: () => void;
  onSubmit: (payload: CreateWorktreeSubmitPayload) => Promise<boolean>;
  onAddExisting: (payload: AddExistingWorktreePayload) => Promise<boolean>;
}) {
  const open = project !== null;
  const formId = useId();
  const [mode, setMode] = useState<"create" | "existing">("create");
  const [worktreeName, setWorktreeName] = useState("");
  const [branchName, setBranchName] = useState("");
  const [branchManuallyEdited, setBranchManuallyEdited] = useState(false);
  const [baseRef, setBaseRef] = useState("");
  const [issueQuery, setIssueQuery] = useState("");
  const [selectedIssue, setSelectedIssue] = useState<IssueListEntry | null>(
    null,
  );
  const [seedFromIssue, setSeedFromIssue] = useState(true);

  // Add Existing state
  const [selectedExistingPath, setSelectedExistingPath] = useState("");
  const [selectedExistingBranch, setSelectedExistingBranch] = useState("");
  const [existingCustomName, setExistingCustomName] = useState("");
  const [isAddingExisting, setIsAddingExisting] = useState(false);

  const branchState = usePaginatedBranches({
    environmentId: project?.ref.environmentId ?? null,
    cwd: open && project ? project.projectCwd : null,
    query: "",
  });

  const defaultRef = useMemo(() => {
    const refs = branchState.refs;
    return (
      refs.find((r) => r.isDefault)?.name ??
      refs.find((r) => r.current)?.name ??
      refs[0]?.name ??
      ""
    );
  }, [branchState.refs]);

  const discoveredWorktrees = useMemo(() => {
    if (!project) return [];
    const mainNorm = normalizeFsPath(project.projectCwd);
    const existingSet = new Set(
      project.workspaces
        .map((w) => normalizeFsPath(w.worktreePath))
        .filter(Boolean),
    );
    const seen = new Set<string>();
    const list: Array<{
      readonly worktreePath: string;
      readonly branch: string;
      readonly alreadyAdded: boolean;
    }> = [];
    for (const ref of branchState.refs) {
      if (!ref.worktreePath) continue;
      const norm = normalizeFsPath(ref.worktreePath);
      if (!norm || norm === mainNorm || seen.has(norm)) continue;
      seen.add(norm);
      list.push({
        worktreePath: ref.worktreePath,
        branch: ref.name,
        alreadyAdded: existingSet.has(norm),
      });
    }
    return list;
  }, [branchState.refs, project]);

  const {
    issues,
    isPending: isLoadingIssues,
    error: issuesError,
  } = useProjectIssues(
    project?.ref.environmentId ?? null,
    project?.ref.projectId ?? null,
    issueQuery,
    open && mode === "create",
  );

  // Reset form whenever a different project modal opens.
  useEffect(() => {
    if (!open) return;
    setMode("create");
    setWorktreeName("");
    setBranchName("");
    setBranchManuallyEdited(false);
    setBaseRef("");
    setIssueQuery("");
    setSelectedIssue(null);
    setSeedFromIssue(true);
    setSelectedExistingPath("");
    setSelectedExistingBranch("");
    setExistingCustomName("");
    setIsAddingExisting(false);
  }, [open, project?.key]);

  // Pre-fill default base branch once refs load.
  useEffect(() => {
    if (open && !baseRef && defaultRef) {
      setBaseRef(defaultRef);
    }
  }, [open, baseRef, defaultRef]);

  const effectiveBranch = useMemo(() => {
    const raw = branchManuallyEdited
      ? branchName
      : slugifyBranchSegment(worktreeName);
    return sanitizeNewRefName(trimAsciiWhitespace(raw));
  }, [branchManuallyEdited, branchName, worktreeName]);

  const handleWorktreeNameChange = (value: string) => {
    setWorktreeName(value);
    if (!branchManuallyEdited) {
      setBranchName(slugifyBranchSegment(value));
    }
  };

  const handleBranchNameChange = (value: string) => {
    setBranchName(value);
    setBranchManuallyEdited(value.trim().length > 0);
  };

  const handleSelectIssue = (issue: IssueListEntry) => {
    setSelectedIssue(issue);
    const derived = deriveNamesFromIssue(issue);
    setWorktreeName(derived.worktreeName);
    setBranchName(derived.branchName);
    setBranchManuallyEdited(true);
  };

  const handleClearIssue = () => {
    setSelectedIssue(null);
  };

  const handleFormSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!project || isCreating || isAddingExisting) return;

    if (mode === "existing") {
      const pathTrimmed = selectedExistingPath.trim();
      if (!pathTrimmed) return;
      setIsAddingExisting(true);
      try {
        const ok = await onAddExisting({
          worktreePath: pathTrimmed,
          branch: selectedExistingBranch.trim(),
          ...(existingCustomName.trim()
            ? { name: existingCustomName.trim() }
            : {}),
        });
        if (ok) onClose();
      } finally {
        setIsAddingExisting(false);
      }
      return;
    }

    const linkedIssue: PersistedWorkspaceIssueLink | null = selectedIssue
      ? {
          tracker: selectedIssue.tracker,
          host: selectedIssue.host,
          scope: selectedIssue.scope,
          key: selectedIssue.key,
          displayKey: selectedIssue.displayKey,
          title: selectedIssue.title,
          url: selectedIssue.url,
        }
      : null;

    const seedPrompt =
      selectedIssue && seedFromIssue
        ? `Work on ${trackerLabel(selectedIssue.tracker)} issue ${selectedIssue.displayKey}: ${selectedIssue.title}\n${selectedIssue.url}`
        : "";

    const ok = await onSubmit({
      name: worktreeName.trim(),
      branchName: effectiveBranch,
      baseRef: baseRef.trim() || defaultRef,
      linkedIssue,
      seedPrompt,
    });
    if (ok) {
      onClose();
    }
  };

  const localRefs = useMemo(
    () => branchState.refs.filter((r) => !r.isRemote),
    [branchState.refs],
  );

  const busy = isCreating || isAddingExisting;

  return (
    <T3Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !busy) {
          onClose();
        }
      }}
    >
      <T3DialogPopup className="max-w-lg">
        <T3DialogHeader>
          <T3DialogTitle className="text-base">
            Worktree Workspace
          </T3DialogTitle>
          <T3DialogDescription>
            {project
              ? `Create a new Git worktree or attach an existing one for ${project.projectName}.`
              : "Create a new Git worktree or attach an existing one."}
          </T3DialogDescription>
        </T3DialogHeader>

        <T3DialogPanel>
          <form
            id={formId}
            onSubmit={(e) => void handleFormSubmit(e)}
            className="space-y-4"
          >
            {/* Mode switcher: Create New vs Add Existing */}
            <div className="grid grid-cols-2 gap-1 rounded-lg border border-border/70 bg-muted/40 p-1">
              <button
                type="button"
                onClick={() => setMode("create")}
                className={cn(
                  "cursor-pointer rounded-md px-2.5 py-1.5 text-xs font-medium transition",
                  mode === "create"
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                Create New
              </button>
              <button
                type="button"
                onClick={() => setMode("existing")}
                className={cn(
                  "inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition",
                  mode === "existing"
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <span>Add Existing</span>
                {discoveredWorktrees.length > 0 && (
                  <span className="rounded bg-muted px-1 py-px text-[10px] tabular-nums text-muted-foreground">
                    {discoveredWorktrees.length}
                  </span>
                )}
              </button>
            </div>

            {mode === "create" ? (
              <>
                {/* Worktree name */}
                <div className="space-y-1.5">
                  <label
                    htmlFor="ws-create-name"
                    className="block text-xs font-medium text-foreground"
                  >
                    Worktree name
                  </label>
                  <input
                    id="ws-create-name"
                    type="text"
                    autoFocus
                    value={worktreeName}
                    onChange={(e) => handleWorktreeNameChange(e.target.value)}
                    placeholder="e.g. feat-auth-refresh (optional)"
                    className="h-8 w-full rounded-md border border-border bg-background px-2.5 text-xs text-foreground placeholder:text-muted-foreground/70 focus:border-ring focus:outline-none"
                  />
                </div>

                {/* Branch name + Base branch */}
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <label
                      htmlFor="ws-create-branch"
                      className="block text-xs font-medium text-foreground"
                    >
                      Branch name
                    </label>
                    <div className="relative flex items-center">
                      <GitBranchIcon className="pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground" />
                      <input
                        id="ws-create-branch"
                        type="text"
                        value={branchName}
                        onChange={(e) => handleBranchNameChange(e.target.value)}
                        placeholder="ws/auto-generated"
                        className="h-8 w-full rounded-md border border-border bg-background pl-8 pr-2.5 font-mono text-xs text-foreground placeholder:text-muted-foreground/70 focus:border-ring focus:outline-none"
                      />
                    </div>
                    {branchName.trim().length > 0 &&
                      effectiveBranch &&
                      effectiveBranch !== branchName.trim() && (
                        <p className="text-[10px] text-muted-foreground">
                          Will create ref:{" "}
                          <span className="font-mono text-foreground">
                            {effectiveBranch}
                          </span>
                        </p>
                      )}
                  </div>

                  <div className="space-y-1.5">
                    <label
                      htmlFor="ws-create-base"
                      className="block text-xs font-medium text-foreground"
                    >
                      Base branch
                    </label>
                    <select
                      id="ws-create-base"
                      value={baseRef || defaultRef}
                      onChange={(e) => setBaseRef(e.target.value)}
                      className="h-8 w-full rounded-md border border-border bg-background px-2 text-xs text-foreground focus:border-ring focus:outline-none"
                    >
                      {localRefs.length === 0 ? (
                        <option value={defaultRef || "HEAD"}>
                          {branchState.isLoadingFirstPage
                            ? "Loading branches..."
                            : defaultRef || "HEAD"}
                        </option>
                      ) : (
                        localRefs.map((ref) => (
                          <option key={ref.name} value={ref.name}>
                            {ref.name}
                            {ref.isDefault ? " (default)" : ""}
                          </option>
                        ))
                      )}
                    </select>
                  </div>
                </div>

                {/* Optional Issue Linking / Generation (GitLab / GitHub / Linear) */}
                <div className="space-y-2 rounded-lg border border-border/70 bg-muted/25 p-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                      <Link2Icon className="size-3.5 text-muted-foreground" />
                      <span>Link or generate from issue</span>
                      <span className="text-[10px] font-normal text-muted-foreground">
                        (optional)
                      </span>
                    </div>
                    {selectedIssue && (
                      <button
                        type="button"
                        onClick={handleClearIssue}
                        className="inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-muted-foreground hover:bg-accent hover:text-foreground"
                      >
                        <XIcon className="size-3" />
                        <span>Clear</span>
                      </button>
                    )}
                  </div>

                  {selectedIssue ? (
                    <div className="space-y-2">
                      <div className="flex items-start justify-between gap-2 rounded-md border border-primary/30 bg-primary/10 px-2.5 py-2">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                            <span className="rounded bg-background/80 px-1 py-0.5 font-mono text-[10px] text-primary">
                              {selectedIssue.displayKey}
                            </span>
                            <span className="rounded bg-background/60 px-1 py-0.5 text-[10px] text-muted-foreground">
                              {trackerLabel(selectedIssue.tracker)}
                            </span>
                            <span className="truncate">
                              {selectedIssue.title}
                            </span>
                          </div>
                        </div>
                        <a
                          href={selectedIssue.url}
                          target="_blank"
                          rel="noreferrer"
                          title="Open issue in browser"
                          className="shrink-0 rounded p-1 text-muted-foreground hover:bg-background/60 hover:text-foreground"
                        >
                          <ExternalLinkIcon className="size-3" />
                        </a>
                      </div>

                      <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                        <input
                          type="checkbox"
                          checked={seedFromIssue}
                          onChange={(e) => setSeedFromIssue(e.target.checked)}
                          className="size-3.5 rounded border-border accent-primary"
                        />
                        <SparklesIcon className="size-3 text-primary" />
                        <span>
                          Pre-fill first agent prompt with this issue&apos;s
                          details
                        </span>
                      </label>
                    </div>
                  ) : (
                    <>
                      <div className="relative flex items-center">
                        <SearchIcon className="pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground" />
                        <input
                          type="text"
                          value={issueQuery}
                          onChange={(e) => setIssueQuery(e.target.value)}
                          placeholder="Search GitLab / tracker issues..."
                          className="h-7 w-full rounded-md border border-border/70 bg-background pl-8 pr-2.5 text-xs text-foreground placeholder:text-muted-foreground/70 focus:border-ring focus:outline-none"
                        />
                      </div>

                      <div className="max-h-40 overflow-y-auto rounded-md border border-border/50 bg-background/60">
                        {isLoadingIssues && issues.length === 0 ? (
                          <div className="flex items-center justify-center gap-1.5 py-4 text-xs text-muted-foreground">
                            <Loader2Icon className="size-3.5 animate-spin" />
                            <span>Loading issues...</span>
                          </div>
                        ) : issuesError ? (
                          <div className="px-3 py-3 text-center text-[11px] text-muted-foreground">
                            {issuesError}
                          </div>
                        ) : issues.length === 0 ? (
                          <div className="px-3 py-3 text-center text-[11px] text-muted-foreground">
                            {issueQuery.trim()
                              ? "No matching open issues found."
                              : "No open issues found for this project."}
                          </div>
                        ) : (
                          <div className="flex flex-col divide-y divide-border/40">
                            {issues.slice(0, 20).map((issue) => (
                              <button
                                key={`${issue.tracker}:${issue.host}:${issue.scope}:${issue.key}`}
                                type="button"
                                onClick={() => handleSelectIssue(issue)}
                                className="flex w-full cursor-pointer items-center gap-2 px-2.5 py-1.5 text-left text-xs transition hover:bg-accent"
                              >
                                <CircleDotIcon className="size-3 shrink-0 text-emerald-500" />
                                <span className="shrink-0 font-mono text-[10px] font-medium text-muted-foreground">
                                  {issue.displayKey}
                                </span>
                                <span className="min-w-0 flex-1 truncate text-foreground">
                                  {issue.title}
                                </span>
                                <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-[9px] text-muted-foreground">
                                  {trackerLabel(issue.tracker)}
                                </span>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    </>
                  )}
                </div>
              </>
            ) : (
              /* Add Existing Worktree tab */
              <div className="space-y-3">
                <div className="space-y-1.5">
                  <div className="text-xs font-medium text-foreground">
                    Detected Git worktrees
                  </div>
                  <div className="max-h-44 overflow-y-auto rounded-md border border-border/60 bg-background/60">
                    {branchState.isLoadingFirstPage &&
                    discoveredWorktrees.length === 0 ? (
                      <div className="flex items-center justify-center gap-1.5 py-4 text-xs text-muted-foreground">
                        <Loader2Icon className="size-3.5 animate-spin" />
                        <span>Scanning worktrees...</span>
                      </div>
                    ) : discoveredWorktrees.length === 0 ? (
                      <div className="px-3 py-4 text-center text-[11px] text-muted-foreground">
                        No other Git worktrees detected on disk for this repo.
                        You can enter a path manually below.
                      </div>
                    ) : (
                      <div className="flex flex-col divide-y divide-border/40">
                        {discoveredWorktrees.map((wt) => {
                          const isPicked =
                            normalizeFsPath(selectedExistingPath) ===
                            normalizeFsPath(wt.worktreePath);
                          return (
                            <button
                              key={wt.worktreePath}
                              type="button"
                              onClick={() => {
                                setSelectedExistingPath(wt.worktreePath);
                                setSelectedExistingBranch(wt.branch);
                              }}
                              className={cn(
                                "flex w-full cursor-pointer items-center gap-2 px-2.5 py-2 text-left text-xs transition hover:bg-accent",
                                isPicked && "bg-primary/12",
                              )}
                            >
                              <FolderGit2Icon className="size-3.5 shrink-0 text-emerald-500" />
                              <span className="flex min-w-0 flex-1 flex-col">
                                <span className="flex items-center gap-1.5 font-medium text-foreground">
                                  <span className="truncate">{wt.branch}</span>
                                  {wt.alreadyAdded && (
                                    <span className="rounded bg-muted px-1 py-px text-[9px] text-muted-foreground">
                                      in sidebar
                                    </span>
                                  )}
                                </span>
                                <span className="truncate font-mono text-[10px] text-muted-foreground">
                                  {wt.worktreePath}
                                </span>
                              </span>
                              {isPicked && (
                                <CheckIcon className="size-3.5 shrink-0 text-primary" />
                              )}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>

                <div className="space-y-1.5">
                  <label
                    htmlFor="ws-existing-path"
                    className="block text-xs font-medium text-foreground"
                  >
                    Worktree path
                  </label>
                  <input
                    id="ws-existing-path"
                    type="text"
                    value={selectedExistingPath}
                    onChange={(e) => setSelectedExistingPath(e.target.value)}
                    placeholder="e.g. C:\dev\my-repo-worktrees\feature-x"
                    className="h-8 w-full rounded-md border border-border bg-background px-2.5 font-mono text-xs text-foreground placeholder:text-muted-foreground/70 focus:border-ring focus:outline-none"
                  />
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <label
                      htmlFor="ws-existing-name"
                      className="block text-xs font-medium text-foreground"
                    >
                      Display name (optional)
                    </label>
                    <input
                      id="ws-existing-name"
                      type="text"
                      value={existingCustomName}
                      onChange={(e) => setExistingCustomName(e.target.value)}
                      placeholder="Defaults to branch name"
                      className="h-8 w-full rounded-md border border-border bg-background px-2.5 text-xs text-foreground placeholder:text-muted-foreground/70 focus:border-ring focus:outline-none"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label
                      htmlFor="ws-existing-branch"
                      className="block text-xs font-medium text-foreground"
                    >
                      Branch (optional)
                    </label>
                    <input
                      id="ws-existing-branch"
                      type="text"
                      value={selectedExistingBranch}
                      onChange={(e) =>
                        setSelectedExistingBranch(e.target.value)
                      }
                      placeholder="Auto-detected from worktree"
                      className="h-8 w-full rounded-md border border-border bg-background px-2.5 font-mono text-xs text-foreground placeholder:text-muted-foreground/70 focus:border-ring focus:outline-none"
                    />
                  </div>
                </div>
              </div>
            )}
          </form>
        </T3DialogPanel>

        <T3DialogFooter variant="bare">
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="inline-flex h-8 cursor-pointer items-center justify-center rounded-md border border-border bg-background px-3 text-xs font-medium text-foreground transition hover:bg-accent disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            form={formId}
            type="submit"
            disabled={
              busy || (mode === "existing" && !selectedExistingPath.trim())
            }
            className="inline-flex h-8 cursor-pointer items-center justify-center gap-1.5 rounded-md bg-primary px-3.5 text-xs font-medium text-primary-foreground transition hover:bg-primary/90 disabled:opacity-50"
          >
            {busy && <Loader2Icon className="size-3.5 animate-spin" />}
            <span>
              {mode === "existing"
                ? isAddingExisting
                  ? "Adding..."
                  : "Add Worktree"
                : isCreating
                  ? "Creating..."
                  : "Create Worktree"}
            </span>
          </button>
        </T3DialogFooter>
      </T3DialogPopup>
    </T3Dialog>
  );
}
