import { DateTimePicker } from "@expo/ui/community/datetime-picker";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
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
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { Linking, Platform, ScrollView, View } from "react-native";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { SelectionRow } from "../../components/ui/SelectionRow";
import { Sheet } from "../../components/ui/Sheet";
import { uuidv4 } from "../../lib/uuid";
import { useProjects, useThreadShells } from "../../state/entities";
import { pluginEnvironment } from "../../state/plugins";
import {
  createNewTaskDraft,
  setComposerDraftText,
  waitForComposerDraftsLoaded,
} from "../../state/use-composer-drafts";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOpenLinkedThread } from "../threads/useOpenLinkedThread";
import { SettingsSection } from "./components/SettingsSection";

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
  const threads = useThreadShells();
  const [scopeId, setScopeId] = useState<string | null>(null);
  const scopeOptions =
    collection.scope === "project"
      ? projects.filter((project) => project.environmentId === environmentId && !project.isScratch)
      : threads.filter((thread) => thread.environmentId === environmentId);
  const selected = scopeOptions.find(({ id }) => id === scopeId);
  let scope: PluginCollectionScope | undefined;
  if (collection.scope === "environment") scope = { kind: "environment" };
  if (collection.scope === "project") {
    const project = projects.find(
      ({ id, environmentId: host }) => id === selected?.id && host === environmentId,
    );
    if (project) scope = { kind: "project", projectId: project.id };
  }
  if (collection.scope === "thread") {
    const thread = threads.find(
      ({ id, environmentId: host }) => id === selected?.id && host === environmentId,
    );
    if (thread) scope = { kind: "thread", threadId: thread.id };
  }
  const scopeLabel = collection.scope === "project" ? gt("Project") : gt("Thread");
  return (
    <SettingsSection title={collection.name}>
      {collection.scope !== "environment" && (
        <CollectionPicker
          label={scopeLabel}
          options={scopeOptions.map(({ id, title }) => ({ id, title }))}
          value={scopeId}
          onSelect={setScopeId}
        />
      )}
      {scope && (
        <CollectionEntries
          key={scopeId ?? environmentId}
          environmentId={environmentId}
          collection={collection}
          target={{ pluginId, collectionId: collection.id, scope }}
        />
      )}
      {!scope && scopeOptions.length === 0 && (
        <Text className="px-4 py-3 text-sm text-foreground-muted">
          {gt("No projects or threads are available for this collection.")}
        </Text>
      )}
    </SettingsSection>
  );
}

function CollectionPicker({
  label,
  options,
  value,
  onSelect,
  disabled = false,
}: {
  label: string;
  options: ReadonlyArray<{ id: string; title: string }>;
  value: string | null;
  onSelect: (value: string) => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const selected = options.find(({ id }) => id === value);
  return (
    <>
      <ListActionRow
        label={label}
        description={selected?.title}
        disabled={disabled || options.length === 0}
        onPress={() => setOpen(true)}
      />
      {open && (
        <Sheet title={label} onClose={() => setOpen(false)}>
          <ScrollView
            contentInsetAdjustmentBehavior="automatic"
            contentContainerClassName="px-4 pb-8"
          >
            {options.map(({ id, title }, index) => (
              <SelectionRow
                key={id}
                title={title}
                selected={id === value}
                isFirst={index === 0}
                isLast={index === options.length - 1}
                onPress={() => {
                  onSelect(id);
                  setOpen(false);
                }}
              />
            ))}
          </ScrollView>
        </Sheet>
      )}
    </>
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
  const openThread = useOpenLinkedThread();
  const selectDetail = useSelectWorkspaceDetail();
  const threads = useThreadShells();
  const projectId = target.scope.kind === "project" ? target.scope.projectId : undefined;
  const matchingThreads = threads.filter(
    (thread) =>
      thread.environmentId === environmentId &&
      (projectId === undefined || projectId === thread.projectId),
  );
  const atom = pluginEnvironment.collectionSubscribe({ environmentId, input: target });
  const query = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);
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
  const [selectedDate, setSelectedDate] = useState<Date | null>(null);
  const [pickingDate, setPickingDate] = useState<Date | null>(null);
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

  if (query._tag === "Failure") {
    return <ListActionRow label={gt("Retry loading entries")} onPress={refresh} />;
  }
  if (query._tag !== "Success") {
    return (
      <Text className="px-4 py-3 text-sm text-foreground-muted">{gt("Loading entries…")}</Text>
    );
  }
  if (query.value.inbox) {
    return (
      <InboxEntries
        environmentId={environmentId}
        entries={query.value.inbox}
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
  const selectedDay = selectedDate
    ? [
        String(selectedDate.getFullYear()).padStart(4, "0"),
        String(selectedDate.getMonth() + 1).padStart(2, "0"),
        String(selectedDate.getDate()).padStart(2, "0"),
      ].join("-")
    : "";
  const documents =
    selectedDay && dayField
      ? query.value.documents.filter(({ values }) => values[dayField] === selectedDay)
      : query.value.documents;
  const groups = collectionGroups(collection, documents);
  const groupField = collection.fields.find(({ id }) => id === collection.groupBy);
  return (
    <View className="gap-3 px-4 py-3">
      {query.value.viewers && (
        <Text accessibilityLiveRegion="polite" className="text-sm text-foreground">
          {gt("Viewing this project: {names}", { names: query.value.viewers.join(", ") })}
        </Text>
      )}
      {query.value.qa && <CapturedTests entries={query.value.qa} />}
      {dayField && (
        <View className="gap-2">
          <View className="flex-row flex-wrap gap-2">
            <Button
              size="compact"
              label={selectedDate ? selectedDate.toLocaleDateString() : gt("Filter by date")}
              accessibilityLabel={gt("Filter by date")}
              onPress={() => setPickingDate(pickingDate ? null : (selectedDate ?? new Date()))}
            />
            {selectedDate && (
              <Button
                size="compact"
                label={gt("Show all dates")}
                onPress={() => {
                  setSelectedDate(null);
                  setPickingDate(null);
                }}
              />
            )}
          </View>
          {pickingDate && (
            <DateTimePicker
              mode="date"
              display={Platform.OS === "ios" ? "inline" : "default"}
              value={pickingDate}
              onDismiss={() => setPickingDate(null)}
              onValueChange={(_, selected) => {
                setSelectedDate(selected);
                setPickingDate(null);
              }}
            />
          )}
        </View>
      )}
      {canWrite && !draft && (
        <Button
          label={gt("Add entry")}
          size="compact"
          disabled={pending}
          onPress={() => {
            setError(null);
            setDraft({
              id: uuidv4(),
              revision: null,
              values: dayField && selectedDay ? { [dayField]: selectedDay } : {},
            });
          }}
        />
      )}
      {draft && canWrite && (
        <View className="gap-3">
          {collection.fields.map((field) => {
            const value = draft.values[field.id] ?? "";
            const update = (next: string) =>
              setDraft({ ...draft, values: { ...draft.values, [field.id]: next } });
            if (field.kind === "select" || field.kind === "thread") {
              const options =
                field.kind === "select"
                  ? field.options.map((option) => ({ id: option, title: option }))
                  : matchingThreads.map(({ id, title }) => ({ id: String(id), title }));
              if (!field.required) options.unshift({ id: "", title: gt("None") });
              return (
                <CollectionPicker
                  key={field.id}
                  label={field.label}
                  options={options}
                  value={value || null}
                  onSelect={update}
                  disabled={pending}
                />
              );
            }
            return (
              <View key={field.id} className="gap-1">
                <Text className="text-sm font-t3-medium text-foreground">{field.label}</Text>
                <AppTextInput
                  accessibilityLabel={field.label}
                  className="min-h-11 rounded-xl bg-card px-3 py-2 text-base text-foreground"
                  editable={!pending}
                  multiline={field.kind === "multiline"}
                  numberOfLines={field.kind === "multiline" ? 3 : 1}
                  autoCapitalize={field.kind === "url" ? "none" : "sentences"}
                  keyboardType={field.kind === "url" ? "url" : "default"}
                  placeholder={field.kind === "date" ? gt("YYYY-MM-DD") : undefined}
                  value={value}
                  onChangeText={update}
                  maxLength={2048}
                />
              </View>
            );
          })}
          <View className="flex-row flex-wrap gap-2">
            <Button
              label={gt("Save")}
              tone="primary"
              size="compact"
              loading={pending}
              disabled={collection.fields.some(
                (field) => field.required && !draft.values[field.id]?.trim(),
              )}
              onPress={() => void run({ kind: "save", ...draft })}
            />
            <Button
              label={gt("Cancel")}
              size="compact"
              disabled={pending}
              onPress={() => {
                setDraft(null);
                setError(null);
              }}
            />
          </View>
        </View>
      )}
      {error && (
        <Text accessibilityLiveRegion="polite" className="text-sm text-danger-foreground">
          {error}
        </Text>
      )}
      {documents.length === 0 && (
        <Text className="text-sm text-foreground-muted">{gt("No entries yet.")}</Text>
      )}
      {groups
        .filter(({ documents }) => documents.length > 0)
        .map(({ label, documents: entries }) => (
          <View key={label ?? ""} className="gap-2">
            {label && <Text className="text-sm font-t3-medium text-foreground-muted">{label}</Text>}
            {entries.map((entry) => (
              <View
                key={entry.id}
                className="gap-2 rounded-xl border border-border-subtle px-3 py-3"
              >
                {collection.fields.map(({ id, kind, label: fieldLabel }) => {
                  const value = entry.values[id];
                  if (!value || id === collection.groupBy) return null;
                  if (kind === "thread") {
                    const related = matchingThreads.find(({ id }) => id === value);
                    return (
                      <ListActionRow
                        key={id}
                        label={related?.title ?? fieldLabel}
                        onPress={() =>
                          openThread({
                            environmentId,
                            threadId: related?.id ?? ThreadId.make(value),
                          })
                        }
                      />
                    );
                  }
                  if (kind === "url" && /^https?:\/\//i.test(value)) {
                    return (
                      <ListActionRow
                        key={id}
                        label={fieldLabel}
                        onPress={() => {
                          void Linking.openURL(value).catch(() =>
                            setError(gt("Could not open the link.")),
                          );
                        }}
                      />
                    );
                  }
                  return (
                    <View key={id}>
                      {id !== collection.fields[0]?.id && (
                        <Text className="text-xs text-foreground-muted">{fieldLabel}</Text>
                      )}
                      <Text selectable className="text-base text-foreground">
                        {value}
                      </Text>
                    </View>
                  );
                })}
                {canWrite &&
                  projectId &&
                  collection.draftPromptField &&
                  entry.values[collection.draftPromptField] && (
                    <Button
                      label={gt("Start conversation")}
                      size="compact"
                      onPress={async () => {
                        const field = collection.draftPromptField;
                        if (!field) return;
                        const prompt = entry.values[field] ?? "";
                        const title =
                          entry.values[collection.fields[0]?.id ?? ""] ?? collection.name;
                        try {
                          await waitForComposerDraftsLoaded();
                          const draftId = createNewTaskDraft({ environmentId, projectId });
                          setComposerDraftText(draftId, prompt);
                          selectDetail({
                            name: "Thread",
                            params: {
                              draft: {
                                draftId,
                                environmentId,
                                projectId,
                                title,
                              },
                            },
                          });
                        } catch {
                          setError(gt("Could not open a new conversation."));
                        }
                      }}
                    />
                  )}
                {entry.author && (
                  <Text className="text-xs text-foreground-muted">{entry.author}</Text>
                )}
                {canWrite && entry.editable !== false && groupField?.kind === "select" && (
                  <CollectionPicker
                    label={groupField.label}
                    options={groupField.options.map((option) => ({ id: option, title: option }))}
                    value={entry.values[groupField.id] ?? null}
                    disabled={pending || draft !== null}
                    onSelect={(value) => {
                      if (value === entry.values[groupField.id]) return;
                      void run({
                        kind: "save",
                        id: entry.id,
                        revision: entry.revision,
                        values: { ...entry.values, [groupField.id]: value },
                      });
                    }}
                  />
                )}
                {canWrite && entry.editable !== false && (
                  <View className="flex-row flex-wrap gap-2">
                    <Button
                      label={gt("Edit")}
                      size="compact"
                      disabled={pending || draft !== null}
                      onPress={() => {
                        setError(null);
                        setDraft(entry);
                      }}
                    />
                    <Button
                      label={gt("Delete")}
                      size="compact"
                      disabled={pending || draft !== null}
                      onPress={() =>
                        Dialog.alert(gt("Delete this entry?"), undefined, [
                          { text: gt("Cancel"), style: "cancel" },
                          {
                            text: gt("Delete"),
                            style: "destructive",
                            onPress: () =>
                              void run({ kind: "delete", id: entry.id, revision: entry.revision }),
                          },
                        ])
                      }
                    />
                  </View>
                )}
              </View>
            ))}
          </View>
        ))}
    </View>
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
  const openThread = useOpenLinkedThread();
  const [showArchived, setShowArchived] = useState(false);
  const visible = entries.filter(({ status }) => (status === "Archived") === showArchived);
  return (
    <View className="gap-3 px-4 py-3">
      <Button
        size="compact"
        label={showArchived ? gt("Show inbox") : gt("Show archived")}
        onPress={() => setShowArchived(!showArchived)}
      />
      {error && (
        <Text accessibilityLiveRegion="polite" className="text-sm text-danger-foreground">
          {error}
        </Text>
      )}
      {visible.length === 0 && (
        <Text className="text-sm text-foreground-muted">{gt("No results here.")}</Text>
      )}
      {visible.map((entry) => (
        <View className="gap-2 rounded-xl border border-border-subtle px-3 py-3" key={entry.runId}>
          <ListActionRow
            label={entry.title}
            description={
              entry.outcome === "completed"
                ? gt("Completed")
                : entry.outcome === "failed"
                  ? gt("Failed")
                  : gt("Interrupted")
            }
            onPress={() => openThread({ environmentId, threadId: entry.threadId })}
          />
          {entry.status === "Unread" && (
            <Text className="text-xs text-foreground-muted">{gt("Unread")}</Text>
          )}
          {entry.summary && (
            <Text selectable className="text-base text-foreground">
              {entry.summary}
            </Text>
          )}
          {onStatusChange && (
            <View className="flex-row flex-wrap gap-2">
              {!showArchived && (
                <Button
                  size="compact"
                  disabled={pending}
                  label={entry.status === "Unread" ? gt("Mark as read") : gt("Mark as unread")}
                  onPress={() =>
                    onStatusChange(entry, entry.status === "Unread" ? "Read" : "Unread")
                  }
                />
              )}
              <Button
                size="compact"
                disabled={pending}
                label={showArchived ? gt("Move to inbox") : gt("Archive")}
                onPress={() => onStatusChange(entry, showArchived ? "Read" : "Archived")}
              />
            </View>
          )}
        </View>
      ))}
    </View>
  );
}

function CapturedTests({ entries }: { entries: readonly PluginQaEvidence[] }) {
  const gt = useGT();
  const [expanded, setExpanded] = useState<string | null>(null);
  if (entries.length === 0) return null;
  return (
    <View className="gap-2">
      <Text className="text-sm font-t3-medium text-foreground">{gt("Captured test runs")}</Text>
      {entries.map((entry) => (
        <View key={entry.itemId} className="gap-2">
          <ListActionRow
            label={entry.command}
            description={
              entry.outcome === "passed"
                ? gt("Passed")
                : entry.outcome === "failed"
                  ? gt("Failed")
                  : gt("Outcome unavailable")
            }
            onPress={() => setExpanded(expanded === entry.itemId ? null : entry.itemId)}
          />
          {entry.output && expanded === entry.itemId && (
            <Text selectable className="px-3 text-xs text-foreground">
              {entry.output}
            </Text>
          )}
        </View>
      ))}
    </View>
  );
}
