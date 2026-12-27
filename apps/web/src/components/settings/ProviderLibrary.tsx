import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import {
  createProviderLibrary,
  memoryDetail,
  memoryGroups,
} from "@t3tools/client-runtime/aiMemory";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  providers,
  providerNames,
  sessionDetail,
  sessionGroups,
  type SessionFilter,
} from "@t3tools/client-runtime/sessionImport";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react";
import { ArrowLeftIcon, FileTextIcon, PencilIcon, RefreshCwIcon, Trash2Icon } from "lucide-react";
import { useContext, useState, useSyncExternalStore } from "react";
import { resolveThreadOpenRoute } from "../../lib/sideChatPane";
import { readThreadShell } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { buildThreadRouteParams } from "../../threadRoutes";
import ChatMarkdown from "../ChatMarkdown";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";

export function ProviderLibrary({
  environmentId,
  mode,
}: {
  environmentId: EnvironmentId;
  mode: "sessions" | "memory";
}) {
  const m = useMessages();
  const gt = useGT();
  const navigate = useNavigate();
  const registry = useContext(RegistryContext);
  const [library] = useState(() =>
    createProviderLibrary(registry, environmentId, serverEnvironment, mode, m),
  );
  const state = useSyncExternalStore(library.subscribe, library.getSnapshot);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<SessionFilter>("all");
  const [selected, setSelected] = useState<ProjectId | null>(null);
  const [confirm, setConfirm] = useState(false);
  const canImport = useAtomValue(
    serverEnvironment.sessionImportImport.permissionAtom(environmentId),
  );
  const canWrite = useAtomValue(serverEnvironment.aiMemoryWrite.permissionAtom(environmentId));
  const canDelete = useAtomValue(serverEnvironment.aiMemoryDelete.permissionAtom(environmentId));
  const { document: doc, draft, busy, error, projects } = state;
  const sessions = mode === "sessions";
  const groups = sessionGroups(state.sessions, filter, search);
  const memory = memoryGroups(state.entries, search);
  const openThread = (threadId: ThreadId) => {
    const ref = scopeThreadRef(environmentId, threadId);
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(resolveThreadOpenRoute(ref, readThreadShell(ref), false)),
    });
  };
  return (
    <div data-broadcast-private className="mx-3 space-y-4 text-sm sm:mx-4">
      {error && (
        <p role="alert" className="text-destructive-foreground">
          {error}
        </p>
      )}
      {doc ? (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="ghost"
              disabled={busy || draft !== null}
              onClick={library.close}
            >
              <ArrowLeftIcon />
              {gt`All files`}
            </Button>
            <div className="flex-1" />
            {draft !== null ? (
              <>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => library.edit(null)}
                >{gt`Cancel`}</Button>
                <Button
                  size="sm"
                  disabled={busy || draft === doc.content}
                  onClick={() => void library.save()}
                >{gt`Save`}</Button>
              </>
            ) : doc.entry.editable ? (
              <>
                {canDelete && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => setConfirm(true)}
                  >
                    <Trash2Icon />
                    {gt`Delete`}
                  </Button>
                )}
                {canWrite && (
                  <Button size="sm" disabled={busy} onClick={() => library.edit(doc.content)}>
                    <PencilIcon />
                    {gt`Edit`}
                  </Button>
                )}
              </>
            ) : (
              <Badge variant="secondary">{gt`Read only`}</Badge>
            )}
          </div>
          <div className="space-y-3 border-t border-border/60 pt-3">
            <div className="flex items-center gap-2">
              <Badge variant="info">{m(providerNames[doc.entry.source])}</Badge>
              <strong>{doc.entry.title}</strong>
            </div>
            <p className="font-mono text-xs wrap-anywhere text-muted-foreground">
              {doc.entry.filePath}
            </p>
            {draft !== null ? (
              <Textarea
                aria-label={gt`Memory content`}
                rows={12}
                value={draft}
                disabled={busy}
                onChange={(e) => library.edit(e.target.value)}
              />
            ) : (
              <div className="border-t pt-3">
                <ChatMarkdown
                  text={doc.content}
                  cwd={undefined}
                  environmentId={environmentId}
                  parseRawHtml={false}
                />
              </div>
            )}
          </div>
          <Dialog open={confirm} onOpenChange={setConfirm}>
            <DialogPopup>
              <DialogHeader>
                <DialogTitle>{gt`Delete memory file?`}</DialogTitle>
                <DialogDescription>{gt`This permanently deletes ${{ path: doc.entry.filePath }} from this host.`}</DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button variant="outline" onClick={() => setConfirm(false)}>{gt`Cancel`}</Button>
                <Button
                  variant="destructive"
                  onClick={() => {
                    setConfirm(false);
                    void library.remove(doc);
                  }}
                >{gt`Delete file`}</Button>
              </DialogFooter>
            </DialogPopup>
          </Dialog>
        </div>
      ) : (
        <>
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1">
              <Input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={
                  sessions
                    ? gt`Search sessions, models or folders`
                    : gt`Search memory files and previews`
                }
              />
            </div>
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void library.refresh()}
            >
              <RefreshCwIcon />
              {gt`Refresh`}
            </Button>
          </div>
          {sessions && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex gap-1">
                {providers.map((p) => (
                  <Button
                    key={p}
                    size="xs-pill"
                    variant={filter === p ? "secondary" : "ghost"}
                    aria-pressed={filter === p}
                    onClick={() => setFilter(p)}
                  >
                    {p === "all" ? gt`All` : providerNames[p]}
                  </Button>
                ))}
              </div>
              <div className="max-w-full">
                <Select<string>
                  value={selected ?? ""}
                  onValueChange={(v) => setSelected(projects.find((p) => p.id === v)?.id ?? null)}
                >
                  <SelectTrigger size="sm" aria-label={gt`Destination project`}>
                    <SelectValue>
                      {projects.find((p) => p.id === selected)?.title ??
                        gt`Match project by folder`}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="">{gt`Match project by folder`}</SelectItem>
                    {projects.map((p) => (
                      <SelectItem key={p.id} value={p.id}>
                        {p.title}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            </div>
          )}
          {busy && <p role="status" className="text-muted-foreground">{gt`Loading…`}</p>}
          {!busy && !error && !groups.length && !memory.length && (
            <p className="text-muted-foreground">
              {sessions
                ? gt`No matching sessions on this host.`
                : gt`No matching memory files on this host.`}
            </p>
          )}
          {groups.map(({ provider, sessions: rows }) => (
            <section key={provider} className="space-y-2">
              <h3 className="flex items-center gap-2 font-medium">
                <Badge
                  variant={
                    provider === "claude" ? "warning" : provider === "codex" ? "info" : "success"
                  }
                >
                  {providerNames[provider]}
                </Badge>
                <span className="text-xs text-muted-foreground">{rows.length}</span>
              </h3>
              <div className="divide-y divide-border/50 border-t border-border/60">
                {rows.map((s) => (
                  <div key={s.id} className="flex items-center gap-3 p-3">
                    <div className="min-w-0 flex-1 space-y-1">
                      <p className="truncate font-medium">{s.title}</p>
                      <p className="truncate text-xs text-muted-foreground">{s.previewText}</p>
                      <p className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                        <span className="truncate font-mono">{s.cwd}</span>
                        <span>{sessionDetail(s, m)}</span>
                      </p>
                    </div>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy || (!canImport && !s.alreadyImportedThreadId)}
                      onClick={() => void library.importSession(s, selected, openThread)}
                    >
                      {s.alreadyImportedThreadId ? gt`Open` : gt`Import`}
                    </Button>
                  </div>
                ))}
              </div>
            </section>
          ))}
          {memory.map(({ scope, files }) => (
            <section className="space-y-2" key={scope}>
              <h3 className="font-medium">
                {scope === "project" ? gt`Project memory` : gt`Global memory`}
              </h3>
              <div className="divide-y divide-border/50 border-t border-border/60">
                {files.map((e) => (
                  <button
                    type="button"
                    className="flex w-full items-start gap-3 rounded-lg p-3 text-start hover:bg-muted/50"
                    disabled={busy}
                    key={e.id}
                    onClick={() => void library.open(e)}
                  >
                    <FileTextIcon className="mt-1 size-4 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1 space-y-1">
                      <span className="flex flex-wrap items-center gap-2">
                        <strong className="font-medium">{e.title}</strong>
                        <Badge variant="info">{m(providerNames[e.source])}</Badge>
                        {!e.editable && <Badge variant="secondary">{gt`Read only`}</Badge>}
                        <span className="ms-auto text-xs text-muted-foreground">
                          {memoryDetail(e)}
                        </span>
                      </span>
                      <span className="block truncate font-mono text-xs text-muted-foreground">
                        {e.filePath}
                      </span>
                      <span className="block truncate text-xs text-muted-foreground">
                        {e.preview}
                      </span>
                    </span>
                  </button>
                ))}
              </div>
            </section>
          ))}
        </>
      )}
    </div>
  );
}
