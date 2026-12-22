import { useAtomValue } from "@effect/atom-react";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import type { AgentMemoryEntry, AgentMemoryKind, EnvironmentId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { PlusIcon, RotateCcwIcon } from "lucide-react";
import { useState } from "react";

import { controlPlaneEnvironment } from "../../state/controlPlane";
import { useProjects } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { formatIsoShort } from "./ControlPlaneSettings.logic";
import { failureDescription, OpenThread, QueryNotice, RefreshButton } from "./ControlPlaneShared";
import { SettingsSection } from "./settingsLayout";

export function ControlPlaneMemory({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const [composing, setComposing] = useState(false);
  const [noteScope, setNoteScope] = useState("__global__");
  const [memoryQueryInput, setMemoryQueryInput] = useState("");
  const [appliedMemoryQuery, setAppliedMemoryQuery] = useState("");
  const [memoryProjectScope, setMemoryProjectScope] = useState<string>("__global__");
  const [includeRetracted, setIncludeRetracted] = useState(false);
  const [noteTitle, setNoteTitle] = useState("");
  const [noteBody, setNoteBody] = useState("");
  const [noteKind, setNoteKind] = useState<AgentMemoryKind>("fact");
  const [savingNote, setSavingNote] = useState(false);
  const envProjects = useProjects().filter((project) => project.environmentId === environmentId);
  const selectedMemoryProject =
    memoryProjectScope === "__global__"
      ? undefined
      : envProjects.find((project) => project.id === memoryProjectScope);

  const markBusy = (id: string, active: boolean) => {
    setBusyIds((prev) => {
      const next = new Set(prev);
      if (active) next.add(id);
      else next.delete(id);
      return next;
    });
  };
  const destination = envProjects.find((project) => project.id === noteScope);
  const missingDestination = noteScope !== "__global__" && !destination;
  const missingFilter = memoryProjectScope !== "__global__" && !selectedMemoryProject;
  const filtered = Boolean(appliedMemoryQuery || selectedMemoryProject || includeRetracted);
  const query = useEnvironmentQuery(
    missingFilter
      ? null
      : controlPlaneEnvironment.memorySearch({
          environmentId,
          input: {
            query: appliedMemoryQuery,
            includeRetracted,
            limit: 50,
            ...(selectedMemoryProject ? { projectId: selectedMemoryProject.id } : {}),
          },
        }),
  );
  const canWriteMemory = useAtomValue(
    controlPlaneEnvironment.memoryNote.permissionAtom(environmentId),
  );
  const canRetractMemory = useAtomValue(
    controlPlaneEnvironment.memoryRetract.permissionAtom(environmentId),
  );
  const canRestoreMemory = useAtomValue(
    controlPlaneEnvironment.memoryRestore.permissionAtom(environmentId),
  );
  const runMemoryNote = useAtomCommand(controlPlaneEnvironment.memoryNote);
  const runMemoryRestore = useAtomCommand(controlPlaneEnvironment.memoryRestore);
  const runMemoryRetract = useAtomCommand(controlPlaneEnvironment.memoryRetract);
  const kinds = {
    fact: gt`Fact`,
    decision: gt`Decision`,
    preference: gt`Preference`,
    lesson: gt`Lesson`,
  };
  const trust = { owner: gt`Owner`, verified_test: gt`Verified by test`, untrusted: gt`Untrusted` };

  const handleAddMemoryNote = async () => {
    if (missingDestination || savingNote || !canWriteMemory) return;
    const title = noteTitle.trim();
    const body = noteBody.trim();
    if (title.length === 0 || body.length === 0) {
      toastManager.add({
        type: "error",
        title: gt`Title and body are required`,
      });
      return;
    }
    setSavingNote(true);
    const result = await runMemoryNote({
      environmentId,
      input: {
        title,
        body,
        kind: noteKind,
        trust: "owner",
        shared: true,
        ...(destination === undefined ? {} : { projectId: destination.id }),
      },
    });
    setSavingNote(false);
    if (result._tag === "Success") {
      setNoteTitle("");
      setNoteBody("");
      setComposing(false);
      setMemoryProjectScope(noteScope);
      setMemoryQueryInput("");
      setAppliedMemoryQuery("");
      query.refresh();
      toastManager.add({
        type: "success",
        title: gt`Memory note saved`,
        description: result.value.title,
      });
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not save memory note`,
        description: failureDescription(result),
      });
    }
  };

  const handleRetractMemory = async (entry: AgentMemoryEntry) => {
    markBusy(entry.entryId, true);
    const result = await runMemoryRetract({
      environmentId,
      input: { entryId: entry.entryId },
    });
    markBusy(entry.entryId, false);
    if (result._tag === "Success") {
      query.refresh();
      toastManager.add({
        type: "info",
        title: gt`Memory retracted`,
        description: entry.title,
      });
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not retract memory`,
        description: failureDescription(result),
      });
    }
  };

  const handleRestoreMemory = async (entry: AgentMemoryEntry) => {
    markBusy(entry.entryId, true);
    const result = await runMemoryRestore({
      environmentId,
      input: { entryId: entry.entryId },
    });
    markBusy(entry.entryId, false);
    if (result._tag === "Success") {
      query.refresh();
      toastManager.add({
        type: "success",
        title: gt`Memory restored`,
        description: entry.title,
      });
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not restore memory`,
        description: failureDescription(result),
      });
    }
  };

  const projectPicker = (forNote: boolean) => {
    const selected = forNote ? noteScope : memoryProjectScope;
    const globalLabel = forNote ? gt`All projects (global)` : gt`All projects`;
    return (
      <Select
        value={selected}
        disabled={savingNote}
        onValueChange={(value) => {
          if (value) (forNote ? setNoteScope : setMemoryProjectScope)(value);
        }}
      >
        <SelectTrigger size="sm" aria-label={forNote ? gt`Save to` : gt`Memory project scope`}>
          <SelectValue>
            {selected === "__global__"
              ? globalLabel
              : (envProjects.find((project) => project.id === selected)?.title ??
                gt`Project unavailable`)}
          </SelectValue>
        </SelectTrigger>
        <SelectPopup>
          <SelectItem value="__global__">{globalLabel}</SelectItem>
          {envProjects.map((project) => (
            <SelectItem key={project.id} value={project.id}>
              {project.title}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    );
  };
  return (
    <SettingsSection
      id="control-memory"
      title={gt`Memory notes`}
      headerAction={
        <div className="flex items-center gap-1">
          <RefreshButton pending={query.isPending || missingFilter} onClick={query.refresh} />
          {!composing ? (
            <Button
              size="sm"
              disabled={!canWriteMemory}
              onClick={() => {
                if (!noteTitle && !noteBody) setNoteScope(memoryProjectScope);
                setComposing(true);
              }}
            >
              <PlusIcon />
              <T>Add note</T>
            </Button>
          ) : null}
        </div>
      }
    >
      {composing ? (
        <form
          className="space-y-3 p-4"
          onSubmit={(event) => {
            event.preventDefault();
            void handleAddMemoryNote();
          }}
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium">
              <T>Save to</T>
            </span>
            <div className="min-w-0 flex-1 basis-44">{projectPicker(true)}</div>
            <div className="min-w-0 basis-36">
              <Select
                value={noteKind}
                disabled={savingNote}
                onValueChange={(value) => {
                  if (value) setNoteKind(value);
                }}
              >
                <SelectTrigger size="sm" aria-label={gt`Note type`}>
                  <SelectValue>{kinds[noteKind]}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {Object.entries(kinds).map(([key, label]) => (
                    <SelectItem key={key} value={key}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          </div>
          <Input
            size="sm"
            disabled={savingNote}
            value={noteTitle}
            onChange={(event) => setNoteTitle(event.target.value)}
            placeholder={gt`Title`}
            aria-label={gt`Memory note title`}
          />
          <Textarea
            rows={3}
            disabled={savingNote}
            value={noteBody}
            onChange={(event) => setNoteBody(event.target.value)}
            placeholder={gt`Write durable project context. Secrets and tokens are rejected automatically.`}
            aria-label={gt`Memory note body`}
          />
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={savingNote}
              onClick={() => setComposing(false)}
            >
              <T>Close</T>
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={
                !noteTitle.trim() ||
                !noteBody.trim() ||
                missingDestination ||
                savingNote ||
                !canWriteMemory
              }
            >
              <span className="hidden @min-[24rem]:inline">
                <T>Save owner note</T>
              </span>
              <span className="@min-[24rem]:hidden">
                <T>Save</T>
              </span>
            </Button>
          </div>
        </form>
      ) : null}
      <div className="space-y-3 p-4">
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            setAppliedMemoryQuery(memoryQueryInput.trim());
          }}
        >
          <div className="min-w-0 flex-1 basis-48">
            <Input
              size="sm"
              value={memoryQueryInput}
              onChange={(event) => {
                setMemoryQueryInput(event.target.value);
                if (!event.target.value.trim()) setAppliedMemoryQuery("");
              }}
              placeholder={gt`Search memory notes`}
              aria-label={gt`Search memory notes`}
            />
          </div>
          <Button type="submit" size="sm" variant="outline">
            <T>Search</T>
          </Button>
          {filtered || missingFilter || memoryQueryInput ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => {
                setMemoryQueryInput("");
                setAppliedMemoryQuery("");
                setIncludeRetracted(false);
                setMemoryProjectScope("__global__");
              }}
            >
              <T>Clear</T>
            </Button>
          ) : null}
        </form>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 basis-56">{projectPicker(false)}</div>
          <label className="flex items-center gap-2 text-sm">
            <Switch
              checked={includeRetracted}
              onCheckedChange={setIncludeRetracted}
              aria-label={gt`Show retracted`}
            />
            <T>Show retracted</T>
          </label>
        </div>
        {selectedMemoryProject ? (
          <p className="text-xs text-muted-foreground">
            <T>Includes global notes.</T>
          </p>
        ) : null}
        {appliedMemoryQuery ? (
          <p className="text-xs wrap-anywhere text-muted-foreground">
            <T>Active filters</T> · {appliedMemoryQuery}
          </p>
        ) : null}
      </div>
      {missingFilter ? (
        <p className="p-4 text-sm" role="alert">
          <T>Project unavailable</T>
        </p>
      ) : (
        <QueryNotice query={query} label={gt`Memory`} />
      )}
      {query.data?.entries.length === 0 && !query.isPending ? (
        <p role="status" className="p-4 text-sm text-muted-foreground">
          {filtered
            ? gt`No memory entries found`
            : gt`Save decisions, facts and preferences for future runs.`}
        </p>
      ) : null}
      {query.data?.entries.map((entry) => {
        const retracted = entry.retractedAt !== null;
        const project =
          entry.projectId === null
            ? gt`All projects (global)`
            : (envProjects.find((project) => project.id === entry.projectId)?.title ??
              entry.projectId);
        return (
          <div key={entry.entryId} className="space-y-2 p-4 text-sm wrap-anywhere">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="min-w-0 flex-1 basis-40 font-medium">{entry.title}</h3>
              {retracted ? (
                <Badge variant="secondary" size="sm">
                  <T>Retracted</T>
                </Badge>
              ) : null}
              <Button
                size="sm"
                variant="outline"
                disabled={
                  query.isPending ||
                  busyIds.has(entry.entryId) ||
                  (retracted ? !canRestoreMemory : !canRetractMemory)
                }
                onClick={() =>
                  void (retracted ? handleRestoreMemory(entry) : handleRetractMemory(entry))
                }
              >
                {retracted ? (
                  <>
                    <RotateCcwIcon />
                    <T>Restore</T>
                  </>
                ) : (
                  <T>Retract</T>
                )}
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              {[
                project,
                kinds[entry.kind],
                trust[entry.trust],
                formatIsoShort(entry.createdAt),
              ].join(" · ")}
            </p>
            <p className="max-h-48 overflow-auto whitespace-pre-wrap">{entry.body}</p>
            {entry.sourceThreadId ? (
              <OpenThread environmentId={environmentId} threadId={entry.sourceThreadId} />
            ) : null}
          </div>
        );
      })}
      {query.data?.entries.length === 50 ? (
        <p className="p-4 text-xs text-muted-foreground">
          <T>Showing up to 50 results.</T>
        </p>
      ) : null}
    </SettingsSection>
  );
}
