import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  EnvironmentId,
  PROJECT_LIBRARY_PATH_MAX_CHARS,
  PROJECT_LIBRARY_SUMMARY_MAX_CHARS,
  PROJECT_LIBRARY_TITLE_MAX_CHARS,
  PROJECT_LIBRARY_URL_MAX_CHARS,
  type ProjectId,
  type ProjectLibraryItem,
  type ProjectLibraryItemKind,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  ArrowUpRightIcon,
  BookMarkedIcon,
  CheckIcon,
  ClipboardListIcon,
  ExternalLinkIcon,
  FileCodeIcon,
  FileTextIcon,
  Link2Icon,
  MessageSquareIcon,
  PinIcon,
  PlusIcon,
  RefreshCwIcon,
  ServerIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { projectContextEnvironment } from "~/state/projectContext";
import { useAtomCommand } from "~/state/use-atom-command";
import { RelativeTime } from "../RelativeTime";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";

const LIBRARY_KIND_LABELS: Readonly<Record<ProjectLibraryItemKind, string>> = {
  reference: msg("Reference"),
  file: msg("File"),
  report: msg("Report"),
  plan: msg("Plan"),
  link: msg("Link"),
};

const LIBRARY_KIND_ORDER: ReadonlyArray<ProjectLibraryItemKind> = [
  "reference",
  "file",
  "report",
  "plan",
  "link",
];

function isSafeExternalUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function LibraryKindIcon(props: { readonly kind: ProjectLibraryItemKind }) {
  switch (props.kind) {
    case "file":
      return <FileCodeIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />;
    case "report":
      return <FileTextIcon aria-hidden className="size-3.5 shrink-0 text-info-foreground" />;
    case "plan":
      return (
        <ClipboardListIcon aria-hidden className="size-3.5 shrink-0 text-success-foreground" />
      );
    case "link":
      return <Link2Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />;
    case "reference":
      return <BookMarkedIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />;
  }
}

export interface LibraryEnvironmentOption {
  readonly id: EnvironmentId;
  readonly label: string;
}

function PinLibraryItemForm(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly environments: ReadonlyArray<LibraryEnvironmentOption>;
  readonly canOperate: boolean;
  readonly onCancel: () => void;
  readonly onSaved: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [kind, setKind] = useState<ProjectLibraryItemKind>("reference");
  const [title, setTitle] = useState("");
  const [filePath, setFilePath] = useState("");
  const [url, setUrl] = useState("");
  const [summary, setSummary] = useState("");
  const [artifactEnvId, setArtifactEnvId] = useState<EnvironmentId>(props.environmentId);
  const [saving, setSaving] = useState(false);

  const addLibraryItemCommand = useAtomCommand(projectContextEnvironment.addLibraryItem, {
    reportFailure: false,
  });

  const hasTarget =
    filePath.trim().length > 0 || url.trim().length > 0 || summary.trim().length > 0;
  const canSubmit = props.canOperate && !saving && title.trim().length > 0 && hasTarget;

  const selectedEnvLabel =
    props.environments.find((env) => env.id === artifactEnvId)?.label ?? artifactEnvId;

  const handleSubmit = async () => {
    if (!canSubmit) return;
    setSaving(true);
    const result = await addLibraryItemCommand({
      environmentId: props.environmentId,
      input: {
        projectId: props.projectId,
        kind,
        title: title.trim(),
        summary: summary.trim() || null,
        filePath: filePath.trim() || null,
        url: url.trim() || null,
        environmentId: artifactEnvId,
        threadId: null,
      },
    });
    setSaving(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Pinned to project Library`,
      });
      props.onSaved();
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not pin item`,
        ...(error instanceof Error ? { description: error.message } : {}),
      });
    }
  };

  return (
    <div className="flex flex-col gap-2 rounded-xl border border-border/70 bg-card/75 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="w-28 shrink-0">
          <Select
            value={kind}
            onValueChange={(value) => {
              if (
                value === "reference" ||
                value === "file" ||
                value === "report" ||
                value === "plan" ||
                value === "link"
              ) {
                setKind(value);
              }
            }}
            disabled={saving}
          >
            <SelectTrigger size="xs">
              <SelectValue>{m(LIBRARY_KIND_LABELS[kind])}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {LIBRARY_KIND_ORDER.map((item) => (
                <SelectItem key={item} value={item}>
                  {m(LIBRARY_KIND_LABELS[item])}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
        <div className="min-w-0 flex-1">
          <Input
            aria-label={gt`Library item title`}
            size="sm"
            disabled={saving}
            maxLength={PROJECT_LIBRARY_TITLE_MAX_CHARS}
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            placeholder={gt`Title (e.g. Architecture spec)`}
          />
        </div>
      </div>

      <Input
        aria-label={gt`File path`}
        size="sm"
        disabled={saving}
        maxLength={PROJECT_LIBRARY_PATH_MAX_CHARS}
        value={filePath}
        onChange={(event) => setFilePath(event.target.value)}
        placeholder={gt`File path (workspace-relative or absolute, optional)`}
      />

      <Input
        aria-label={gt`Reference URL`}
        size="sm"
        disabled={saving}
        maxLength={PROJECT_LIBRARY_URL_MAX_CHARS}
        value={url}
        onChange={(event) => setUrl(event.target.value)}
        placeholder={gt`URL (https://..., optional)`}
      />

      {props.environments.length > 1 ? (
        <Select
          value={artifactEnvId}
          onValueChange={(value) => {
            if (value) setArtifactEnvId(EnvironmentId.make(value));
          }}
          disabled={saving}
        >
          <SelectTrigger size="xs">
            <SelectValue>
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <ServerIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
                <span className="truncate">{selectedEnvLabel}</span>
              </span>
            </SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {props.environments.map((env) => (
              <SelectItem key={env.id} value={env.id}>
                {env.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      ) : null}

      <Textarea
        aria-label={gt`Summary`}
        size="sm"
        rows={2}
        disabled={saving}
        maxLength={PROJECT_LIBRARY_SUMMARY_MAX_CHARS}
        value={summary}
        onChange={(event) => setSummary(event.target.value)}
        placeholder={gt`Optional note or description…`}
      />

      <div className="flex items-center justify-end gap-1.5">
        <Button size="xs" variant="ghost" disabled={saving} onClick={props.onCancel}>
          <XIcon aria-hidden />
          <T>Cancel</T>
        </Button>
        <Button size="xs" disabled={!canSubmit} onClick={() => void handleSubmit()}>
          {saving ? <Spinner size="xs" /> : <CheckIcon aria-hidden />}
          <T>Pin</T>
        </Button>
      </div>
    </div>
  );
}

export interface ProjectLibraryPanelProps {
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  readonly items: ReadonlyArray<ProjectLibraryItem>;
  readonly environments: ReadonlyArray<LibraryEnvironmentOption>;
  readonly isPending: boolean;
  readonly error: string | null;
  readonly canOperate: boolean;
  readonly onRefresh: () => void;
  readonly onOpenFile: (item: ProjectLibraryItem) => void;
  readonly onOpenThread: (item: ProjectLibraryItem) => void;
}

export function ProjectLibraryPanel(props: ProjectLibraryPanelProps) {
  const gt = useGT();
  const m = useMessages();
  const [filterOrigin, setFilterOrigin] = useState<"all" | "user_pinned" | "agent_registered">(
    "all",
  );
  const [showArchived, setShowArchived] = useState(false);
  const [pinning, setPinning] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const setArchivedCommand = useAtomCommand(projectContextEnvironment.setLibraryItemArchived, {
    reportFailure: false,
  });
  const removeItemCommand = useAtomCommand(projectContextEnvironment.removeLibraryItem, {
    reportFailure: false,
  });

  if (props.environmentId === null || props.projectId === null) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-center text-xs text-muted-foreground">
        <T>Select an active project environment to view the project Library.</T>
      </div>
    );
  }

  const hostEnvironmentId = props.environmentId;
  const hostProjectId = props.projectId;
  const envLabelById = new Map(props.environments.map((env) => [env.id, env.label]));
  const activeItems = props.items.filter((item) => item.archivedAt === null);
  const archivedCount = props.items.length - activeItems.length;
  const pinnedCount = activeItems.filter((item) => item.origin === "user_pinned").length;
  const deliverableCount = activeItems.length - pinnedCount;

  const visibleItems = props.items.filter(
    (item) =>
      (showArchived || item.archivedAt === null) &&
      (filterOrigin === "all" || item.origin === filterOrigin),
  );

  const handleToggleArchived = async (item: ProjectLibraryItem) => {
    if (!props.canOperate || busyId !== null) return;
    const nextArchived = item.archivedAt === null;
    setBusyId(item.id);
    const result = await setArchivedCommand({
      environmentId: hostEnvironmentId,
      input: {
        projectId: hostProjectId,
        itemId: item.id,
        archived: nextArchived,
      },
    });
    setBusyId(null);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: nextArchived ? gt`Item archived` : gt`Item restored`,
      });
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not update Library item`,
        ...(error instanceof Error ? { description: error.message } : {}),
      });
    }
  };

  const handleRemove = async (item: ProjectLibraryItem) => {
    if (!props.canOperate || busyId !== null) return;
    setBusyId(item.id);
    const result = await removeItemCommand({
      environmentId: hostEnvironmentId,
      input: {
        projectId: hostProjectId,
        itemId: item.id,
      },
    });
    setBusyId(null);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Removed from Library`,
      });
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not remove Library item`,
        ...(error instanceof Error ? { description: error.message } : {}),
      });
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/45 px-3 py-2">
        <div className="inline-flex items-center gap-0.5 rounded-md bg-input/35 p-0.5">
          <button
            type="button"
            onClick={() => setFilterOrigin("all")}
            className={cn(
              "inline-flex h-5.5 shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded-sm px-2 text-2xs font-medium transition-colors",
              filterOrigin === "all"
                ? "bg-background text-foreground shadow-xs/10 dark:bg-input/70"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <T>All</T>
            <span className="tabular-nums opacity-70">{activeItems.length}</span>
          </button>
          <button
            type="button"
            onClick={() => setFilterOrigin("user_pinned")}
            className={cn(
              "inline-flex h-5.5 shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded-sm px-2 text-2xs font-medium transition-colors",
              filterOrigin === "user_pinned"
                ? "bg-background text-foreground shadow-xs/10 dark:bg-input/70"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <T>Pinned</T>
            <span className="tabular-nums opacity-70">{pinnedCount}</span>
          </button>
          <button
            type="button"
            onClick={() => setFilterOrigin("agent_registered")}
            className={cn(
              "inline-flex h-5.5 shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded-sm px-2 text-2xs font-medium transition-colors",
              filterOrigin === "agent_registered"
                ? "bg-background text-foreground shadow-xs/10 dark:bg-input/70"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <T>Deliverables</T>
            <span className="tabular-nums opacity-70">{deliverableCount}</span>
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          {archivedCount > 0 ? (
            <button
              type="button"
              onClick={() => setShowArchived((current) => !current)}
              className="cursor-pointer text-2xs font-medium text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
            >
              {showArchived ? (
                <T>Hide archived</T>
              ) : (
                <T>
                  Archived (<Var>{archivedCount}</Var>)
                </T>
              )}
            </button>
          ) : null}
          <Button
            size="xs"
            variant="outline"
            disabled={!props.canOperate || pinning}
            onClick={() => setPinning(true)}
          >
            <PlusIcon aria-hidden />
            <T>Pin</T>
          </Button>
        </div>
      </div>

      <ScrollArea className="min-h-0 flex-1">
        <div className="flex flex-col gap-2.5 p-3">
          {props.error !== null ? (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2 text-2xs text-destructive-foreground">
              <span className="min-w-0 flex-1">{props.error}</span>
              <Button size="micro" variant="outline" onClick={props.onRefresh}>
                <RefreshCwIcon aria-hidden />
                <T>Retry</T>
              </Button>
            </div>
          ) : null}

          {pinning ? (
            <PinLibraryItemForm
              environmentId={hostEnvironmentId}
              projectId={hostProjectId}
              environments={props.environments}
              canOperate={props.canOperate}
              onCancel={() => setPinning(false)}
              onSaved={() => setPinning(false)}
            />
          ) : null}

          {props.items.length === 0 && props.isPending ? (
            <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
              <Spinner size="xs" />
              <span>{gt`Loading Library…`}</span>
            </div>
          ) : visibleItems.length === 0 ? (
            <div className="flex flex-col items-center justify-center px-4 py-10 text-center">
              <BookMarkedIcon aria-hidden className="mb-2.5 size-6 text-muted-foreground/60" />
              <p className="text-xs font-medium text-foreground">
                <T>Project Library is empty</T>
              </p>
              <p className="mt-1.5 max-w-xs text-2xs leading-relaxed text-muted-foreground">
                <T>
                  Pin reference docs and file links here, or let delegated workers register reports
                  and plans with{" "}
                  <code className="font-mono text-foreground">t3_project_library_register</code>.
                </T>
              </p>
            </div>
          ) : (
            visibleItems.map((item) => {
              const envLabel =
                item.environmentId !== null
                  ? (envLabelById.get(item.environmentId) ?? item.environmentId)
                  : null;
              const isRemoteArtifact =
                item.environmentId !== null && item.environmentId !== hostEnvironmentId;
              const safeUrl = item.url !== null && isSafeExternalUrl(item.url) ? item.url : null;

              return (
                <article
                  key={item.id}
                  data-testid="project-library-item"
                  className={cn(
                    "flex flex-col gap-2 rounded-xl border border-border/60 bg-card/70 p-3",
                    item.archivedAt !== null && "opacity-65",
                  )}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex min-w-0 flex-1 items-start gap-2">
                      <span className="mt-0.5 shrink-0">
                        <LibraryKindIcon kind={item.kind} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <h4 className="min-w-0 max-w-full truncate text-xs font-medium text-foreground">
                            {item.title}
                          </h4>
                          <Badge size="sm" variant="outline">
                            {m(LIBRARY_KIND_LABELS[item.kind])}
                          </Badge>
                          {item.origin === "user_pinned" ? (
                            <Badge size="sm" variant="secondary">
                              <PinIcon aria-hidden />
                              <T>Pinned</T>
                            </Badge>
                          ) : (
                            <Badge size="sm" variant="info">
                              <T>Deliverable</T>
                            </Badge>
                          )}
                          {isRemoteArtifact && envLabel !== null ? (
                            <Badge size="sm" variant="warning">
                              <ServerIcon aria-hidden />
                              <span className="max-w-28 truncate">{envLabel}</span>
                            </Badge>
                          ) : null}
                          {item.archivedAt !== null ? (
                            <Badge size="sm" variant="outline">
                              <T>Archived</T>
                            </Badge>
                          ) : null}
                        </div>
                        {item.summary !== null ? (
                          <p className="mt-1 whitespace-pre-wrap text-2xs leading-relaxed text-muted-foreground">
                            {item.summary}
                          </p>
                        ) : null}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-0.5">
                      <SharedTooltipTrigger
                        render={
                          <Button
                            size="icon-micro"
                            variant="ghost-muted"
                            aria-label={
                              item.archivedAt === null ? gt`Archive item` : gt`Restore item`
                            }
                            disabled={!props.canOperate || busyId !== null}
                            onClick={() => void handleToggleArchived(item)}
                          >
                            {busyId === item.id ? (
                              <Spinner size="xs" />
                            ) : item.archivedAt === null ? (
                              <ArchiveIcon aria-hidden />
                            ) : (
                              <ArchiveRestoreIcon aria-hidden />
                            )}
                          </Button>
                        }
                        label={item.archivedAt === null ? gt`Archive` : gt`Restore`}
                        side="bottom"
                      />
                      <SharedTooltipTrigger
                        render={
                          <Button
                            size="icon-micro"
                            variant="ghost-muted"
                            aria-label={gt`Remove from Library`}
                            disabled={!props.canOperate || busyId !== null}
                            onClick={() => void handleRemove(item)}
                          >
                            <Trash2Icon aria-hidden />
                          </Button>
                        }
                        label={gt`Remove`}
                        side="bottom"
                      />
                    </div>
                  </div>

                  {item.filePath !== null ? (
                    <div className="truncate rounded-md border border-border/50 bg-background/60 px-2 py-1 font-mono text-3xs text-muted-foreground">
                      {item.filePath}
                    </div>
                  ) : null}

                  {item.url !== null ? (
                    <div className="truncate rounded-md border border-border/50 bg-background/60 px-2 py-1 font-mono text-3xs text-muted-foreground">
                      {item.url}
                    </div>
                  ) : null}

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {item.filePath !== null ? (
                        <Button
                          size="micro"
                          variant="outline"
                          onClick={() => props.onOpenFile(item)}
                        >
                          <FileCodeIcon aria-hidden />
                          <T>Open file</T>
                        </Button>
                      ) : null}
                      {safeUrl !== null ? (
                        <Button
                          size="micro"
                          variant="outline"
                          onClick={() => window.open(safeUrl, "_blank", "noopener,noreferrer")}
                        >
                          <ExternalLinkIcon aria-hidden />
                          <T>Open link</T>
                        </Button>
                      ) : null}
                      {item.threadId !== null ? (
                        <Button
                          size="micro"
                          variant="ghost"
                          onClick={() => props.onOpenThread(item)}
                        >
                          {isRemoteArtifact ? (
                            <ArrowUpRightIcon aria-hidden />
                          ) : (
                            <MessageSquareIcon aria-hidden />
                          )}
                          <T>Open thread</T>
                        </Button>
                      ) : null}
                    </div>
                    <span className="text-3xs tabular-nums text-muted-foreground">
                      <RelativeTime timestamp={item.updatedAt} />
                    </span>
                  </div>
                </article>
              );
            })
          )}
        </div>
      </ScrollArea>
    </div>
  );
}
