import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  PROJECT_INSTRUCTIONS_INJECT_MAX_CHARS,
  PROJECT_INSTRUCTIONS_MAX_CHARS,
  type EnvironmentId,
  type ProjectContextSnapshot,
  type ProjectId,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { BookTextIcon, CheckIcon, RefreshCwIcon, RotateCcwIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { projectContextEnvironment } from "~/state/projectContext";
import { useAtomCommand } from "~/state/use-atom-command";
import { RelativeTime } from "../RelativeTime";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { ScrollArea } from "../ui/scroll-area";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";

function InstructionsEditor(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly savedInstructions: string;
  readonly updatedAt: string | null;
  readonly canOperate: boolean;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState(props.savedInstructions);
  const [saving, setSaving] = useState(false);
  const setInstructionsCommand = useAtomCommand(projectContextEnvironment.setInstructions, {
    reportFailure: false,
  });

  const normalizedDraft = draft.trim();
  const normalizedSaved = props.savedInstructions.trim();
  const isDirty = normalizedDraft !== normalizedSaved;
  const overInjectBudget = normalizedDraft.length > PROJECT_INSTRUCTIONS_INJECT_MAX_CHARS;
  const overStorageLimit = draft.length > PROJECT_INSTRUCTIONS_MAX_CHARS;

  const handleSave = async () => {
    if (!props.canOperate || saving || !isDirty || overStorageLimit) return;
    setSaving(true);
    const result = await setInstructionsCommand({
      environmentId: props.environmentId,
      input: {
        projectId: props.projectId,
        instructions: draft,
      },
    });
    setSaving(false);
    if (result._tag === "Success") {
      setDraft(result.value.instructions);
      toastManager.add({
        type: "success",
        title: gt`Project instructions saved`,
      });
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not save project instructions`,
        ...(error instanceof Error ? { description: error.message } : {}),
      });
    }
  };

  return (
    <section
      data-testid="project-instructions-section"
      className="flex flex-col gap-2.5 rounded-xl border border-border/60 bg-card/65 p-3"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <BookTextIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            <h3 className="text-xs font-medium text-foreground">
              <T>Project instructions</T>
            </h3>
            {normalizedSaved.length > 0 ? (
              <Badge size="sm" variant="secondary">
                <T>Auto-injected</T>
              </Badge>
            ) : null}
          </div>
          <p className="mt-1 text-2xs leading-relaxed text-muted-foreground">
            <T>
              Automatically injected into this project&apos;s Coordinator and all delegated child
              tasks (including linked environments).
            </T>
          </p>
        </div>
      </div>

      <Textarea
        aria-label={gt`Project instructions`}
        size="sm"
        rows={6}
        disabled={!props.canOperate || saving}
        maxLength={PROJECT_INSTRUCTIONS_MAX_CHARS}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        placeholder={gt`Architecture rules, preferred tools, review expectations, or repo-specific constraints…`}
      />

      <div className="flex flex-wrap items-center justify-between gap-2 text-2xs text-muted-foreground">
        <div className="flex flex-wrap items-center gap-2">
          <span className={cn("tabular-nums", overInjectBudget && "text-warning-foreground")}>
            <T>
              <Var>{normalizedDraft.length}</Var> /{" "}
              <Var>{PROJECT_INSTRUCTIONS_INJECT_MAX_CHARS}</Var> prompt chars
            </T>
          </span>
          {props.updatedAt !== null ? (
            <span className="tabular-nums">
              <T>
                Updated <RelativeTime timestamp={props.updatedAt} />
              </T>
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-1.5">
          {isDirty ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={saving}
              onClick={() => setDraft(props.savedInstructions)}
            >
              <RotateCcwIcon aria-hidden />
              <T>Reset</T>
            </Button>
          ) : null}
          <Button
            size="xs"
            disabled={!props.canOperate || saving || !isDirty || overStorageLimit}
            onClick={() => void handleSave()}
          >
            {saving ? <Spinner size="xs" /> : <CheckIcon aria-hidden />}
            <T>Save</T>
          </Button>
        </div>
      </div>

      {overInjectBudget ? (
        <p className="text-2xs text-warning-foreground">
          <T>
            Instructions longer than <Var>{PROJECT_INSTRUCTIONS_INJECT_MAX_CHARS}</Var> characters
            are truncated when injected into prompts.
          </T>
        </p>
      ) : null}
    </section>
  );
}

export interface ProjectContextPanelProps {
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  readonly snapshot: ProjectContextSnapshot | null;
  readonly isPending: boolean;
  readonly error: string | null;
  readonly canOperate: boolean;
  readonly onRefresh: () => void;
}

export function ProjectContextPanel(props: ProjectContextPanelProps) {
  const gt = useGT();

  if (props.environmentId === null || props.projectId === null) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-center text-xs text-muted-foreground">
        <T>Select an active project environment to manage project context.</T>
      </div>
    );
  }

  return (
    <ScrollArea className="min-h-0 flex-1">
      <div className="flex flex-col gap-3 p-3">
        {props.error !== null ? (
          <div className="flex items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2 text-2xs text-destructive-foreground">
            <span className="min-w-0 flex-1">{props.error}</span>
            <Button size="micro" variant="outline" onClick={props.onRefresh}>
              <RefreshCwIcon aria-hidden />
              <T>Retry</T>
            </Button>
          </div>
        ) : null}

        {props.snapshot === null && props.isPending ? (
          <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
            <Spinner size="xs" />
            <span>{gt`Loading project context…`}</span>
          </div>
        ) : (
          <InstructionsEditor
            key={`${props.environmentId}:${props.projectId}:${props.snapshot?.instructionsUpdatedAt ?? "empty"}`}
            environmentId={props.environmentId}
            projectId={props.projectId}
            savedInstructions={props.snapshot?.instructions ?? ""}
            updatedAt={props.snapshot?.instructionsUpdatedAt ?? null}
            canOperate={props.canOperate}
          />
        )}
      </div>
    </ScrollArea>
  );
}
