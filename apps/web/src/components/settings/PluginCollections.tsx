import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { collectionGroups } from "@t3tools/client-runtime/state/plugins";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  ThreadId,
  type EnvironmentId,
  type PluginCollection,
  type PluginCollectionDocument,
  type PluginCollectionMutation,
  type PluginCollectionScope,
  type PluginCollectionTarget,
  type PluginId,
  type PluginInboxEntry,
  type PluginInboxStatus,
  type PluginQaEvidence,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useRef, useState } from "react";

import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { requestConfirmDialog } from "../../confirmDialog";
import { randomUUID } from "../../lib/utils";
import { pluginEnvironment } from "../../rpc/plugins";
import { useProjects, useThreadShells } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button, InlineButton } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { SettingsSection } from "./settingsLayout";

export function PluginCollections({
  environmentId,
  pluginId,
  collection,
}: {
  environmentId: EnvironmentId;
  pluginId: PluginId;
  collection: PluginCollection;
}) {
  const gt = useGT();
  const projects = useProjects();
  const threads = useThreadShells(collection.scope === "thread");
  const [scopeId, setScopeId] = useState<string | null>(null);
  const entities = (collection.scope === "project" ? projects : threads).filter(
    (entity) =>
      entity.environmentId === environmentId && !("isScratch" in entity && entity.isScratch),
  );
  const selected = entities.find(({ id }) => id === scopeId);
  let scope: PluginCollectionScope | undefined;
  if (collection.scope === "environment") scope = { kind: "environment" };
  if (selected && collection.scope === "project") {
    const project = projects.find(
      ({ id, environmentId: host }) => id === selected.id && host === environmentId,
    );
    if (project) scope = { kind: "project", projectId: project.id };
  }
  if (selected && collection.scope === "thread") {
    const thread = threads.find(
      ({ id, environmentId: host }) => id === selected.id && host === environmentId,
    );
    if (thread) scope = { kind: "thread", threadId: thread.id };
  }

  const selectLabel = collection.scope === "project" ? gt("Project") : gt("Thread");
  return (
    <SettingsSection title={collection.name}>
      <div className="space-y-3 p-4">
        {collection.scope !== "environment" && (
          <Select<string>
            value={scopeId}
            onValueChange={setScopeId}
            items={entities.map(({ id, title }) => ({ value: id, label: title }))}
          >
            <SelectTrigger aria-label={selectLabel}>
              <SelectValue placeholder={selectLabel} />
            </SelectTrigger>
            <SelectPopup>
              {entities.map(({ id, title }) => (
                <SelectItem key={id} value={id}>
                  {title}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        )}
        {scope && (
          <CollectionEntries
            key={scopeId ?? environmentId}
            environmentId={environmentId}
            collection={collection}
            target={{ pluginId, collectionId: collection.id, scope }}
          />
        )}
        {!scope && entities.length === 0 && (
          <p className="text-body text-muted-foreground">
            <T>No projects or threads are available for this collection.</T>
          </p>
        )}
      </div>
    </SettingsSection>
  );
}

function CollectionEntries({
  environmentId,
  collection,
  target,
}: {
  environmentId: EnvironmentId;
  collection: PluginCollection;
  target: PluginCollectionTarget;
}) {
  const gt = useGT();
  const openDraft = useNewThreadHandler();
  const threads = useThreadShells(collection.fields.some(({ kind }) => kind === "thread"));
  const projectId = target.scope.kind === "project" ? target.scope.projectId : undefined;
  const matchingThreads = threads.filter(
    (thread) =>
      thread.environmentId === environmentId &&
      (projectId === undefined || projectId === thread.projectId),
  );
  const query = useEnvironmentQuery(
    pluginEnvironment.collectionSubscribe({ environmentId, input: target }),
    useMessages(),
  );
  const canWrite = useAtomValue(pluginEnvironment.collectionMutate.permissionAtom(environmentId));
  const mutate = useAtomCommand(pluginEnvironment.collectionMutate, { reportFailure: false });
  const [draft, setDraft] = useState<{
    id: string;
    revision: number | null;
    values: PluginCollectionDocument["values"];
  } | null>(null);
  const pendingRef = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedDay, setSelectedDay] = useState("");
  async function run(command: PluginCollectionMutation["command"]) {
    if (!canWrite || pendingRef.current) return;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    const result = await mutate({ environmentId, input: { ...target, command } }).catch(
      (cause: unknown) => {
        setError(cause instanceof Error ? cause.message : gt("Could not update the entry."));
        return null;
      },
    );
    pendingRef.current = false;
    setPending(false);
    if (result === null) return;
    if (result._tag === "Success") {
      setDraft(null);
    } else {
      const cause = squashAtomCommandFailure(result);
      setError(cause instanceof Error ? cause.message : gt("Could not update the entry."));
    }
  }

  if (query.error) {
    return (
      <div className="space-y-2">
        <p role="alert">{query.error}</p>
        <Button size="xs" variant="secondary" onClick={query.refresh}>
          <T>Retry</T>
        </Button>
      </div>
    );
  }
  if (!query.data)
    return (
      <p role="status">
        <T>Loading entries…</T>
      </p>
    );

  if (query.data.inbox) {
    return (
      <InboxEntries
        environmentId={environmentId}
        entries={query.data.inbox}
        pending={pending}
        error={error}
        onStatusChange={
          canWrite
            ? (entry, status) =>
                void run({
                  kind: "inbox-status",
                  threadId: entry.threadId,
                  runId: entry.runId,
                  status,
                })
            : undefined
        }
      />
    );
  }

  const dayField = collection.orderBy;
  const documents =
    selectedDay && dayField
      ? query.data.documents.filter(({ values }) => values[dayField] === selectedDay)
      : query.data.documents;
  const groups = collectionGroups(collection, documents);
  const groupField = collection.fields.find(({ id }) => id === collection.groupBy);
  return (
    <div className="space-y-3">
      {query.data.viewers && (
        <p className="text-body" role="status">
          {gt("Viewing this project: {names}", { names: query.data.viewers.join(", ") })}
        </p>
      )}
      {query.data.qa && <CapturedTests entries={query.data.qa} />}
      {dayField && (
        <div className="flex items-center gap-2">
          <Input
            type="date"
            aria-label={gt("Filter by date")}
            nativeInput
            value={selectedDay}
            onChange={(event) => setSelectedDay(event.target.value)}
          />
          {selectedDay && (
            <Button size="xs" variant="secondary" onClick={() => setSelectedDay("")}>
              <T>Show all dates</T>
            </Button>
          )}
        </div>
      )}
      {canWrite && !draft && (
        <Button
          size="xs"
          variant="secondary"
          disabled={pending}
          onClick={() => {
            setError(null);
            setDraft({
              id: randomUUID(),
              revision: null,
              values: dayField && selectedDay ? { [dayField]: selectedDay } : {},
            });
          }}
        >
          <T>Add entry</T>
        </Button>
      )}
      {draft && canWrite && (
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            void run({ kind: "save", ...draft });
          }}
        >
          {collection.fields.map((field) => {
            const value = draft.values[field.id] ?? "";
            const options =
              field.kind === "thread"
                ? matchingThreads.map(({ id, title }) => ({ value: String(id), label: title }))
                : field.kind === "select"
                  ? field.options.map((option) => ({ value: option, label: option }))
                  : [];
            if (!field.required && (field.kind === "thread" || field.kind === "select")) {
              options.unshift({ value: "", label: gt("None") });
            }
            const update = (next: string) =>
              setDraft({ ...draft, values: { ...draft.values, [field.id]: next } });
            return (
              <div className="space-y-1" key={field.id}>
                <div className="text-label">{field.label}</div>
                {field.kind === "multiline" ? (
                  <Textarea
                    aria-label={field.label}
                    value={value}
                    onChange={(event) => update(event.target.value)}
                    required={field.required}
                    disabled={pending}
                    maxLength={2048}
                  />
                ) : field.kind === "select" || field.kind === "thread" ? (
                  <Select<string>
                    value={value || null}
                    onValueChange={(option) => update(option ?? "")}
                    disabled={pending}
                    items={options}
                  >
                    <SelectTrigger aria-label={field.label}>
                      <SelectValue placeholder={field.label} />
                    </SelectTrigger>
                    <SelectPopup>
                      {options.map(({ value, label }) => (
                        <SelectItem key={value} value={value}>
                          {label}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                ) : (
                  <Input
                    type={field.kind}
                    aria-label={field.label}
                    value={value}
                    onValueChange={update}
                    required={field.required}
                    disabled={pending}
                    maxLength={2048}
                  />
                )}
              </div>
            );
          })}
          <div className="flex flex-wrap gap-2">
            <Button
              size="xs"
              type="submit"
              disabled={
                pending ||
                collection.fields.some((field) => field.required && !draft.values[field.id]?.trim())
              }
            >
              <T>Save</T>
            </Button>
            <Button
              size="xs"
              variant="secondary"
              type="button"
              disabled={pending}
              onClick={() => {
                setDraft(null);
                setError(null);
              }}
            >
              <T>Cancel</T>
            </Button>
          </div>
        </form>
      )}
      {error && (
        <p role="alert" className="text-error-foreground">
          {error}
        </p>
      )}
      {documents.length === 0 && (
        <p className="text-body text-muted-foreground">
          <T>No entries yet.</T>
        </p>
      )}
      {documents.length > 0 && (
        <div
          className={collection.groupBy ? "grid gap-3 md:grid-cols-2 xl:grid-cols-3" : "grid gap-3"}
        >
          {groups.map(({ label, documents: entries }) => (
            <section key={label ?? ""} className="min-w-0 space-y-2">
              {label && (
                <h3 className="flex items-baseline gap-2 text-label">
                  {label}
                  <span className="text-meta text-muted-foreground">{entries.length}</span>
                </h3>
              )}
              {entries.map((entry) => (
                <div key={entry.id} className="space-y-2 surface-well rounded-card p-3">
                  {collection.fields.map(({ id, kind, label: fieldLabel }) => {
                    const value = entry.values[id];
                    if (!value || id === collection.groupBy) return null;
                    if (kind === "thread") {
                      const related = matchingThreads.find(({ id }) => id === value);
                      return (
                        <Link
                          key={id}
                          to="/$environmentId/$threadId"
                          params={buildThreadRouteParams(
                            scopeThreadRef(environmentId, related?.id ?? ThreadId.make(value)),
                          )}
                          className="block text-label underline underline-offset-2"
                        >
                          {related?.title ?? fieldLabel}
                        </Link>
                      );
                    }
                    if (kind === "url" && /^https?:\/\//i.test(value)) {
                      return (
                        <InlineButton
                          key={id}
                          render={<a href={value} target="_blank" rel="noopener noreferrer" />}
                        >
                          {fieldLabel}
                        </InlineButton>
                      );
                    }
                    return (
                      <div key={id} className="whitespace-pre-wrap wrap-anywhere text-body">
                        {id === collection.fields[0]?.id ? (
                          <strong>{value}</strong>
                        ) : (
                          <>
                            <span className="text-label">{fieldLabel}</span>
                            <div>{value}</div>
                          </>
                        )}
                      </div>
                    );
                  })}
                  {canWrite &&
                    projectId &&
                    collection.draftPromptField &&
                    entry.values[collection.draftPromptField] && (
                      <Button
                        size="xs"
                        variant="secondary"
                        onClick={async () => {
                          const field = collection.draftPromptField;
                          if (!field) return;
                          try {
                            const opened = await openDraft(
                              scopeProjectRef(environmentId, projectId),
                              { prompt: entry.values[field] ?? "" },
                            );
                            if (!opened) setError(gt("Could not open a new conversation."));
                          } catch {
                            setError(gt("Could not open a new conversation."));
                          }
                        }}
                      >
                        <T>Start conversation</T>
                      </Button>
                    )}
                  {entry.author && (
                    <p className="text-meta text-muted-foreground">{entry.author}</p>
                  )}
                  {canWrite && entry.editable !== false && groupField?.kind === "select" && (
                    <Select<string>
                      value={entry.values[groupField.id] ?? null}
                      disabled={pending || draft !== null}
                      items={groupField.options.map((option) => ({ value: option, label: option }))}
                      onValueChange={(value) => {
                        if (value === null || value === entry.values[groupField.id]) return;
                        void run({
                          kind: "save",
                          id: entry.id,
                          revision: entry.revision,
                          values: { ...entry.values, [groupField.id]: value },
                        });
                      }}
                    >
                      <SelectTrigger size="xs" aria-label={groupField.label}>
                        <SelectValue placeholder={groupField.label} />
                      </SelectTrigger>
                      <SelectPopup>
                        {groupField.options.map((option) => (
                          <SelectItem key={option} value={option}>
                            {option}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  )}
                  {canWrite && entry.editable !== false && (
                    <div className="flex flex-wrap gap-2">
                      <Button
                        size="xs"
                        variant="secondary"
                        disabled={pending || draft !== null}
                        onClick={() => {
                          setError(null);
                          setDraft(entry);
                        }}
                      >
                        <T>Edit</T>
                      </Button>
                      <Button
                        size="xs"
                        variant="secondary"
                        disabled={pending || draft !== null}
                        onClick={async () => {
                          if (
                            await requestConfirmDialog(gt("Delete this entry?"), {
                              variant: "destructive",
                            })
                          ) {
                            await run({ kind: "delete", id: entry.id, revision: entry.revision });
                          }
                        }}
                      >
                        <T>Delete</T>
                      </Button>
                    </div>
                  )}
                </div>
              ))}
            </section>
          ))}
        </div>
      )}
    </div>
  );
}

function InboxEntries({
  environmentId,
  entries,
  pending,
  error,
  onStatusChange,
}: {
  environmentId: EnvironmentId;
  entries: readonly PluginInboxEntry[];
  pending: boolean;
  error: string | null;
  onStatusChange: ((entry: PluginInboxEntry, status: PluginInboxStatus) => void) | undefined;
}) {
  const gt = useGT();
  const [showArchived, setShowArchived] = useState(false);
  const visible = entries.filter(({ status }) => (status === "Archived") === showArchived);
  return (
    <div className="space-y-3">
      <Button size="xs" variant="secondary" onClick={() => setShowArchived(!showArchived)}>
        {showArchived ? <T>Show inbox</T> : <T>Show archived</T>}
      </Button>
      {error && (
        <p role="alert" className="text-error-foreground">
          {error}
        </p>
      )}
      {visible.length === 0 && (
        <p className="text-body text-muted-foreground">
          <T>No results here.</T>
        </p>
      )}
      {visible.map((entry) => (
        <article className="space-y-2 surface-well rounded-card p-3" key={entry.runId}>
          <div className="flex flex-wrap items-baseline gap-2">
            <Link
              to="/$environmentId/$threadId"
              params={buildThreadRouteParams(scopeThreadRef(environmentId, entry.threadId))}
              className="text-label underline underline-offset-2"
            >
              {entry.title}
            </Link>
            <span className="text-meta text-muted-foreground">
              {entry.outcome === "completed"
                ? gt("Completed")
                : entry.outcome === "failed"
                  ? gt("Failed")
                  : gt("Interrupted")}
            </span>
            {entry.status === "Unread" && (
              <span className="text-meta text-muted-foreground">
                <T>Unread</T>
              </span>
            )}
          </div>
          {entry.summary && (
            <p className="whitespace-pre-wrap wrap-anywhere text-body">{entry.summary}</p>
          )}
          {onStatusChange && (
            <div className="flex flex-wrap gap-2">
              {!showArchived && (
                <Button
                  size="xs"
                  variant="secondary"
                  disabled={pending}
                  onClick={() =>
                    onStatusChange(entry, entry.status === "Unread" ? "Read" : "Unread")
                  }
                >
                  {entry.status === "Unread" ? <T>Mark as read</T> : <T>Mark as unread</T>}
                </Button>
              )}
              <Button
                size="xs"
                variant="secondary"
                disabled={pending}
                onClick={() => onStatusChange(entry, showArchived ? "Read" : "Archived")}
              >
                {showArchived ? <T>Move to inbox</T> : <T>Archive</T>}
              </Button>
            </div>
          )}
        </article>
      ))}
    </div>
  );
}

function CapturedTests({ entries }: { entries: readonly PluginQaEvidence[] }) {
  const gt = useGT();
  if (entries.length === 0) return null;
  return (
    <section className="space-y-2">
      <h3 className="text-label">
        <T>Captured test runs</T>
      </h3>
      {entries.map((entry) => (
        <details key={entry.itemId} className="surface-well rounded-card px-3 py-2">
          <summary className="cursor-pointer wrap-anywhere">
            <code className="text-body">{entry.command}</code>
            <span className="ms-2 text-meta text-muted-foreground">
              {entry.outcome === "passed"
                ? gt("Passed")
                : entry.outcome === "failed"
                  ? gt("Failed")
                  : gt("Outcome unavailable")}
            </span>
          </summary>
          {entry.output && (
            <pre className="mt-2 whitespace-pre-wrap wrap-anywhere text-meta">{entry.output}</pre>
          )}
        </details>
      ))}
    </section>
  );
}
