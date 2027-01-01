import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BunnySnapshot, BunnyWorkingStateKind } from "@t3tools/contracts/bunny";
import { T, useGT } from "gt-react";
import { PlusIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import {
  collectBunnyModelOptions,
  EMPTY_PROVIDERS_ATOM,
  selectionKey,
  useBunnyCommands,
} from "./bunnyHooks";

type SettingsTab = "models" | "memory";

export function BunnySettingsDialog(props: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly snapshot: BunnySnapshot | null;
  readonly projects: ReadonlyArray<{ readonly id: ProjectId; readonly title: string }>;
  readonly onInitialized?: (mainThreadId: ThreadId) => void;
}) {
  const gt = useGT();
  const commands = useBunnyCommands();
  const providers =
    useAtomValue(
      serverEnvironment.providersValueAtom(props.environmentId) ?? EMPTY_PROVIDERS_ATOM,
    ) ?? [];
  const modelOptions = collectBunnyModelOptions(providers);

  const [tab, setTab] = useState<SettingsTab>("models");
  const [selectedProjectId, setSelectedProjectId] = useState<ProjectId | "">(
    props.snapshot?.defaultProjectId ?? props.projects[0]?.id ?? "",
  );
  const [chiefKey, setChiefKey] = useState<string>(
    selectionKey(props.snapshot?.routing.chiefModel) || (modelOptions[0]?.key ?? ""),
  );
  const [workerKey, setWorkerKey] = useState<string>(
    selectionKey(props.snapshot?.routing.workerModel) ||
      (modelOptions[1]?.key ?? modelOptions[0]?.key ?? ""),
  );
  const [newKind, setNewKind] = useState<BunnyWorkingStateKind>("constraint");
  const [newContent, setNewContent] = useState("");
  const [saving, setSaving] = useState(false);

  const activeMemory = (props.snapshot?.workingState ?? []).filter(
    (entry) => entry.status === "active",
  );

  const effectiveProjectId =
    selectedProjectId || props.snapshot?.defaultProjectId || props.projects[0]?.id || "";
  const effectiveChiefKey =
    chiefKey || selectionKey(props.snapshot?.routing.chiefModel) || (modelOptions[0]?.key ?? "");
  const effectiveWorkerKey =
    workerKey ||
    selectionKey(props.snapshot?.routing.workerModel) ||
    (modelOptions[1]?.key ?? modelOptions[0]?.key ?? "");

  const handleSaveModels = async () => {
    const chief =
      modelOptions.find((option) => option.key === effectiveChiefKey)?.selection ?? null;
    const worker =
      modelOptions.find((option) => option.key === effectiveWorkerKey)?.selection ?? chief;
    setSaving(true);
    try {
      if (props.snapshot?.initialized) {
        await commands.updateRouting({
          environmentId: props.environmentId,
          input: {
            chiefModel: chief,
            workerModel: worker,
            enforceAsymmetricRouting: true,
            maxConcurrentWorkers: props.snapshot.routing.maxConcurrentWorkers,
          },
        });
        props.onOpenChange(false);
      } else if (effectiveProjectId) {
        const result = await commands.initialize({
          environmentId: props.environmentId,
          input: {
            projectId: effectiveProjectId,
            chiefModel: chief,
            workerModel: worker,
            enforceAsymmetricRouting: true,
            maxConcurrentWorkers: 20,
          },
        });
        props.onOpenChange(false);
        if (result._tag === "Success" && result.value.mainThreadId !== null) {
          props.onInitialized?.(result.value.mainThreadId);
        }
      }
    } finally {
      setSaving(false);
    }
  };

  const handleAddMemory = async () => {
    const content = newContent.trim();
    if (!content) return;
    setSaving(true);
    try {
      await commands.upsertWorkingState({
        environmentId: props.environmentId,
        input: { kind: newKind, spaceId: null, content },
      });
      setNewContent("");
    } finally {
      setSaving(false);
    }
  };

  const renderKindLabel = (kind: BunnyWorkingStateKind) => {
    if (kind === "correction") return gt`Correction`;
    if (kind === "open_question") return gt`Open question`;
    return gt`Rule`;
  };

  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>Bunny settings</T>
          </DialogTitle>
          <DialogDescription>
            <T>Choose models for Bunny and manage persistent rules remembered across tasks.</T>
          </DialogDescription>
          <div className="mt-2 inline-flex w-fit items-center gap-1 rounded-full bg-muted p-0.5">
            <button
              type="button"
              onClick={() => setTab("models")}
              className={cn(
                "rounded-full px-3 py-1 text-xs font-medium transition-colors",
                tab === "models"
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <T>Models</T>
            </button>
            <button
              type="button"
              onClick={() => setTab("memory")}
              className={cn(
                "rounded-full px-3 py-1 text-xs font-medium transition-colors",
                tab === "memory"
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <T>Memory</T>
            </button>
          </div>
        </DialogHeader>

        <DialogPanel>
          {tab === "models" ? (
            <div className="space-y-4 text-sm">
              {!props.snapshot?.initialized ? (
                <label className="block space-y-1.5">
                  <span className="text-xs font-medium text-foreground">
                    <T>Default project</T>
                  </span>
                  <select
                    className="h-9 w-full rounded-lg border border-border bg-background px-2.5 text-sm outline-none focus:ring-1 focus:ring-inset focus:ring-ring"
                    value={effectiveProjectId}
                    onChange={(event) => setSelectedProjectId(event.target.value as ProjectId)}
                  >
                    {props.projects.map((project) => (
                      <option key={project.id} value={project.id}>
                        {project.title}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}

              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-foreground">
                  <T>Bunny assistant model</T>
                </span>
                <p className="text-xs text-muted-foreground">
                  <T>Bunny uses this model to chat with you, arrange tasks, and track progress.</T>
                </p>
                <select
                  className="h-9 w-full rounded-lg border border-border bg-background px-2.5 text-sm outline-none focus:ring-1 focus:ring-inset focus:ring-ring"
                  value={effectiveChiefKey}
                  onChange={(event) => setChiefKey(event.target.value)}
                >
                  {modelOptions.map((option) => (
                    <option key={option.key} value={option.key}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-foreground">
                  <T>Task model</T>
                </span>
                <p className="text-xs text-muted-foreground">
                  <T>New tasks dispatched by Bunny run on this model by default.</T>
                </p>
                <select
                  className="h-9 w-full rounded-lg border border-border bg-background px-2.5 text-sm outline-none focus:ring-1 focus:ring-inset focus:ring-ring"
                  value={effectiveWorkerKey}
                  onChange={(event) => setWorkerKey(event.target.value)}
                >
                  {modelOptions.map((option) => (
                    <option key={option.key} value={option.key}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          ) : (
            <div className="space-y-3">
              <p className="text-xs text-muted-foreground">
                <T>Persistent rules and corrections automatically carried into every task.</T>
              </p>

              <div className="flex items-center gap-1.5">
                <select
                  className="h-8 rounded-lg border border-border bg-background px-2 text-xs outline-none focus:ring-1 focus:ring-inset focus:ring-ring"
                  value={newKind}
                  onChange={(event) => setNewKind(event.target.value as BunnyWorkingStateKind)}
                >
                  <option value="constraint">{gt`Rule`}</option>
                  <option value="correction">{gt`Correction`}</option>
                  <option value="open_question">{gt`Open question`}</option>
                </select>
                <input
                  type="text"
                  value={newContent}
                  onChange={(event) => setNewContent(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && newContent.trim()) {
                      event.preventDefault();
                      void handleAddMemory();
                    }
                  }}
                  placeholder={gt`Add a preference or constraint...`}
                  className="h-8 min-w-0 flex-1 rounded-lg border border-border bg-background px-2.5 text-xs outline-none focus:ring-1 focus:ring-inset focus:ring-ring"
                />
                <Button
                  size="sm"
                  disabled={saving || !props.snapshot?.initialized || !newContent.trim()}
                  onClick={() => void handleAddMemory()}
                >
                  <PlusIcon />
                  <T>Add</T>
                </Button>
              </div>

              {activeMemory.length === 0 ? (
                <div className="rounded-xl border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
                  <T>No memories yet.</T>
                </div>
              ) : (
                <div className="space-y-1.5">
                  {activeMemory.map((entry) => (
                    <div
                      key={entry.id}
                      className="flex items-start justify-between gap-2 rounded-xl bg-muted/40 px-3 py-2 text-xs"
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <span className="inline-block rounded bg-background px-1.5 py-0.5 text-3xs font-medium text-muted-foreground">
                          {renderKindLabel(entry.kind)}
                        </span>
                        <p className="text-foreground" dir="auto">
                          {entry.content}
                        </p>
                      </div>
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        aria-label={gt`Remove memory`}
                        onClick={() => {
                          void commands.resolveWorkingState({
                            environmentId: props.environmentId,
                            input: { id: entry.id },
                          });
                        }}
                      >
                        <Trash2Icon className="size-3.5" />
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </DialogPanel>

        <DialogFooter>
          <Button variant="ghost" size="sm" onClick={() => props.onOpenChange(false)}>
            <T>Close</T>
          </Button>
          {tab === "models" ? (
            <Button
              size="sm"
              disabled={
                saving ||
                modelOptions.length === 0 ||
                (!props.snapshot?.initialized && !effectiveProjectId)
              }
              onClick={() => void handleSaveModels()}
            >
              {props.snapshot?.initialized ? <T>Save</T> : <T>Open Bunny</T>}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
