import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type CouncilMode,
  type CouncilSessionId,
  type EnvironmentId,
  type ProjectId,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import {
  councilAsk,
  councilBackforth,
  councilHandoff,
  councilLoopStart,
} from "../../state/council";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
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
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  collectCouncilModelOptions,
  COUNCIL_MODE_LABELS,
  COUNCIL_MODE_OPTIONS,
  type CouncilModelOption,
} from "./councilPanel.logic";
import { runtimeModeConfig, runtimeModeOptions } from "./runtimeModeConfig";

const MIN_TIMEOUT_SECONDS = 10;
const MAX_TIMEOUT_SECONDS = 3600;

function defaultTimeoutSeconds(mode: CouncilMode): string {
  return mode === "handoff" ? "300" : "120";
}

function parseTimeoutSeconds(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < MIN_TIMEOUT_SECONDS || parsed > MAX_TIMEOUT_SECONDS) {
    return null;
  }
  return parsed;
}

function ModelSelectField(props: {
  readonly id: string;
  readonly label: string;
  readonly options: ReadonlyArray<CouncilModelOption>;
  readonly value: string;
  readonly onValueChange: (value: string) => void;
  readonly allowNone?: boolean;
}) {
  const gt = useGT();
  const noneLabel = gt`None`;
  const items = props.allowNone
    ? [
        { value: "", label: noneLabel },
        ...props.options.map((o) => ({ value: o.key, label: o.label })),
      ]
    : props.options.map((o) => ({ value: o.key, label: o.label }));
  return (
    <div className="space-y-1.5">
      <Label htmlFor={props.id}>{props.label}</Label>
      <Select
        value={props.value}
        onValueChange={(next) => {
          if (next !== null) props.onValueChange(next);
        }}
        items={items}
      >
        <SelectTrigger id={props.id} size="sm" aria-label={props.label}>
          <SelectValue />
        </SelectTrigger>
        <SelectPopup>
          {items.map((item) => (
            <SelectItem key={item.value || "none"} value={item.value}>
              {item.label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}

export function CouncilLaunchDialog(props: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly onCreated: (sessionId: CouncilSessionId) => void;
  readonly onFailed?: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const providers = useAtomValue(serverEnvironment.providersValueAtom(props.environmentId));
  const modelOptions = collectCouncilModelOptions(providers);
  const defaultModelKey = modelOptions[0]?.key ?? "";
  const secondModelKey = modelOptions[1]?.key ?? defaultModelKey;

  const canAsk = useAtomValue(councilAsk.permissionAtom(props.environmentId));
  const canBackforth = useAtomValue(councilBackforth.permissionAtom(props.environmentId));
  const canHandoff = useAtomValue(councilHandoff.permissionAtom(props.environmentId));
  const canLoop = useAtomValue(councilLoopStart.permissionAtom(props.environmentId));

  const runAsk = useAtomCommand(councilAsk, { label: "council ask" });
  const runBackforth = useAtomCommand(councilBackforth, { label: "council backforth" });
  const runHandoff = useAtomCommand(councilHandoff, { label: "council handoff" });
  const runLoopStart = useAtomCommand(councilLoopStart, { label: "council loop start" });

  const [mode, setMode] = useState<CouncilMode>("ask");
  const [title, setTitle] = useState("");
  const [prompt, setPrompt] = useState("");
  const [hostAnswer, setHostAnswer] = useState("");
  const [baseRef, setBaseRef] = useState("main");
  const [branch, setBranch] = useState("");
  const [maxRounds, setMaxRounds] = useState("2");
  const [runtimeMode, setRuntimeMode] = useState<RuntimeMode>("approval-required");
  const [timeoutSeconds, setTimeoutSeconds] = useState("120");
  const [primaryModelKey, setPrimaryModelKey] = useState("");
  const [secondaryModelKey, setSecondaryModelKey] = useState("");
  const [tertiaryModelKey, setTertiaryModelKey] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const resolvedPrimaryKey = modelOptions.some((o) => o.key === primaryModelKey)
    ? primaryModelKey
    : defaultModelKey;
  const resolvedSecondaryKey = modelOptions.some((o) => o.key === secondaryModelKey)
    ? secondaryModelKey
    : secondModelKey;
  const resolvedTertiaryKey =
    tertiaryModelKey !== "" && modelOptions.some((o) => o.key === tertiaryModelKey)
      ? tertiaryModelKey
      : "";

  const findSelection = (key: string) => modelOptions.find((o) => o.key === key)?.selection;
  const modePermitted =
    mode === "ask"
      ? canAsk
      : mode === "backforth"
        ? canBackforth
        : mode === "handoff"
          ? canHandoff
          : canLoop;

  const trimmedTitle = title.trim();
  const trimmedPrompt = prompt.trim();
  const trimmedBaseRef = baseRef.trim();
  const parsedRounds = Number.parseInt(maxRounds, 10);
  const roundsValid = Number.isInteger(parsedRounds) && parsedRounds >= 1 && parsedRounds <= 10;
  const parsedTimeoutSeconds = parseTimeoutSeconds(timeoutSeconds);
  const timeoutValid = parsedTimeoutSeconds !== null;

  const canSubmit =
    !submitting &&
    modePermitted &&
    modelOptions.length > 0 &&
    trimmedTitle.length > 0 &&
    trimmedPrompt.length > 0 &&
    timeoutValid &&
    (mode !== "handoff" || trimmedBaseRef.length > 0) &&
    (mode !== "backforth" || roundsValid);

  const reportFailure = (error: unknown) => {
    const description = thrownErrorMessage(error, m) ?? String(error);
    setSubmitError(description);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Could not start council session`,
        description,
      }),
    );
  };

  const handleSubmit = async () => {
    if (!canSubmit || !readEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope)) {
      return;
    }
    const primarySelection = findSelection(resolvedPrimaryKey);
    const secondarySelection = findSelection(resolvedSecondaryKey);
    const tertiarySelection = findSelection(resolvedTertiaryKey);
    if (!primarySelection || parsedTimeoutSeconds === null) return;
    const timeoutMs = parsedTimeoutSeconds * 1000;

    setSubmitError(null);
    setSubmitting(true);
    let createdSessionId: CouncilSessionId | null = null;
    let failure: unknown = null;

    if (mode === "ask") {
      const result = await runAsk({
        environmentId: props.environmentId,
        input: {
          projectId: props.projectId,
          hostThreadId: props.threadId,
          title: trimmedTitle,
          question: trimmedPrompt,
          reviewerModelSelection: primarySelection,
          runtimeMode,
          timeoutMs,
          ...(hostAnswer.trim().length > 0 ? { hostAnswer: hostAnswer.trim() } : {}),
        },
      });
      if (result._tag === "Success") {
        createdSessionId = result.value.session.sessionId;
      } else if (!isAtomCommandInterrupted(result)) {
        failure = squashAtomCommandFailure(result);
      }
    } else if (mode === "backforth") {
      if (!secondarySelection) {
        setSubmitting(false);
        return;
      }
      const participants = [
        { modelSelection: primarySelection },
        { modelSelection: secondarySelection },
        ...(tertiarySelection ? [{ modelSelection: tertiarySelection }] : []),
      ];
      const result = await runBackforth({
        environmentId: props.environmentId,
        input: {
          projectId: props.projectId,
          hostThreadId: props.threadId,
          title: trimmedTitle,
          question: trimmedPrompt,
          participants,
          maxRounds: parsedRounds,
          runtimeMode,
          timeoutMs,
        },
      });
      if (result._tag === "Success") {
        createdSessionId = result.value.session.sessionId;
      } else if (!isAtomCommandInterrupted(result)) {
        failure = squashAtomCommandFailure(result);
      }
    } else if (mode === "handoff") {
      const result = await runHandoff({
        environmentId: props.environmentId,
        input: {
          projectId: props.projectId,
          hostThreadId: props.threadId,
          title: trimmedTitle,
          task: trimmedPrompt,
          baseRef: trimmedBaseRef,
          ...(branch.trim().length > 0 ? { branch: branch.trim() } : {}),
          builderModelSelection: primarySelection,
          ...(tertiarySelection ? { hostModelSelection: tertiarySelection } : {}),
          runtimeMode,
          timeoutMs,
        },
      });
      if (result._tag === "Success") {
        createdSessionId = result.value.session.sessionId;
      } else if (!isAtomCommandInterrupted(result)) {
        failure = squashAtomCommandFailure(result);
      }
    } else {
      if (!secondarySelection) {
        setSubmitting(false);
        return;
      }
      const result = await runLoopStart({
        environmentId: props.environmentId,
        input: {
          projectId: props.projectId,
          hostThreadId: props.threadId,
          title: trimmedTitle,
          task: trimmedPrompt,
          plannerModelSelection: primarySelection,
          reviewerModelSelection: secondarySelection,
          runtimeMode,
          timeoutMs,
        },
      });
      if (result._tag === "Success") {
        createdSessionId = result.value.session.sessionId;
      } else if (!isAtomCommandInterrupted(result)) {
        failure = squashAtomCommandFailure(result);
      }
    }

    setSubmitting(false);
    if (failure !== null) {
      props.onFailed?.();
      reportFailure(failure);
      return;
    }
    if (createdSessionId !== null) {
      setTitle("");
      setPrompt("");
      setHostAnswer("");
      setBranch("");
      props.onCreated(createdSessionId);
      props.onOpenChange(false);
    }
  };

  const modeItems = COUNCIL_MODE_OPTIONS.map((option) => ({
    value: option,
    label: m(COUNCIL_MODE_LABELS[option]),
  }));
  const runtimeModeItems = runtimeModeOptions.map((option) => ({
    value: option,
    label: m(runtimeModeConfig[option].label),
  }));

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      setSubmitError(null);
    }
    props.onOpenChange(nextOpen);
  };

  return (
    <Dialog open={props.open} onOpenChange={handleOpenChange}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            <T>New council session</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Run an independent review, debate, isolated hand-off, or gated loop from this thread.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="council-launch-mode">
                <T>Mode</T>
              </Label>
              <Select
                value={mode}
                onValueChange={(next) => {
                  if (next !== null) {
                    setMode(next);
                    if (timeoutSeconds === "120" || timeoutSeconds === "300") {
                      setTimeoutSeconds(defaultTimeoutSeconds(next));
                    }
                    setSubmitError(null);
                  }
                }}
                items={modeItems}
              >
                <SelectTrigger id="council-launch-mode" size="sm" aria-label={gt`Mode`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  {modeItems.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="council-launch-title">
                <T>Title</T>
              </Label>
              <Input
                id="council-launch-title"
                size="sm"
                value={title}
                onChange={(event) => setTitle(event.currentTarget.value)}
                placeholder={gt`Short summary`}
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="council-launch-prompt">
                {mode === "ask" || mode === "backforth" ? <T>Question</T> : <T>Task</T>}
              </Label>
              <Textarea
                id="council-launch-prompt"
                size="sm"
                rows={4}
                value={prompt}
                onChange={(event) => setPrompt(event.currentTarget.value)}
                placeholder={
                  mode === "ask" || mode === "backforth"
                    ? gt`What should the council evaluate?`
                    : gt`Describe the change to plan and build`
                }
              />
            </div>

            {modelOptions.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                <T>No enabled provider models are available on this environment yet.</T>
              </p>
            ) : null}

            {mode === "ask" ? (
              <>
                <ModelSelectField
                  id="council-ask-reviewer"
                  label={gt`Reviewer model`}
                  options={modelOptions}
                  value={resolvedPrimaryKey}
                  onValueChange={setPrimaryModelKey}
                />
                <div className="space-y-1.5">
                  <Label htmlFor="council-ask-host-answer">
                    <T>Host context (optional)</T>
                  </Label>
                  <Textarea
                    id="council-ask-host-answer"
                    size="sm"
                    rows={2}
                    value={hostAnswer}
                    onChange={(event) => setHostAnswer(event.currentTarget.value)}
                    placeholder={gt`Share the current hypothesis or answer`}
                  />
                </div>
              </>
            ) : null}

            {mode === "backforth" ? (
              <>
                <ModelSelectField
                  id="council-bf-host"
                  label={gt`Host model`}
                  options={modelOptions}
                  value={resolvedPrimaryKey}
                  onValueChange={setPrimaryModelKey}
                />
                <ModelSelectField
                  id="council-bf-reviewer"
                  label={gt`Reviewer model`}
                  options={modelOptions}
                  value={resolvedSecondaryKey}
                  onValueChange={setSecondaryModelKey}
                />
                <ModelSelectField
                  id="council-bf-third"
                  label={gt`Third participant (optional)`}
                  options={modelOptions}
                  value={resolvedTertiaryKey}
                  onValueChange={setTertiaryModelKey}
                  allowNone
                />
                <div className="space-y-1.5">
                  <Label htmlFor="council-bf-rounds">
                    <T>Max rounds (1 to 10)</T>
                  </Label>
                  <Input
                    id="council-bf-rounds"
                    size="sm"
                    type="number"
                    min={1}
                    max={10}
                    value={maxRounds}
                    onChange={(event) => setMaxRounds(event.currentTarget.value)}
                  />
                </div>
              </>
            ) : null}

            {mode === "handoff" ? (
              <>
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1.5">
                    <Label htmlFor="council-ho-base">
                      <T>Base ref</T>
                    </Label>
                    <Input
                      id="council-ho-base"
                      size="sm"
                      font="mono"
                      value={baseRef}
                      onChange={(event) => setBaseRef(event.currentTarget.value)}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="council-ho-branch">
                      <T>Branch (optional)</T>
                    </Label>
                    <Input
                      id="council-ho-branch"
                      size="sm"
                      font="mono"
                      value={branch}
                      onChange={(event) => setBranch(event.currentTarget.value)}
                      placeholder={gt`Auto-generated`}
                    />
                  </div>
                </div>
                <ModelSelectField
                  id="council-ho-builder"
                  label={gt`Builder model`}
                  options={modelOptions}
                  value={resolvedPrimaryKey}
                  onValueChange={setPrimaryModelKey}
                />
                <ModelSelectField
                  id="council-ho-host-review"
                  label={gt`Host review model (optional)`}
                  options={modelOptions}
                  value={resolvedTertiaryKey}
                  onValueChange={setTertiaryModelKey}
                  allowNone
                />
              </>
            ) : null}

            {mode === "loop" ? (
              <>
                <ModelSelectField
                  id="council-loop-planner"
                  label={gt`Planner model`}
                  options={modelOptions}
                  value={resolvedPrimaryKey}
                  onValueChange={setPrimaryModelKey}
                />
                <ModelSelectField
                  id="council-loop-reviewer"
                  label={gt`Plan reviewer model`}
                  options={modelOptions}
                  value={resolvedSecondaryKey}
                  onValueChange={setSecondaryModelKey}
                />
              </>
            ) : null}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="council-launch-permissions">
                  <T>Permissions</T>
                </Label>
                <Select
                  value={runtimeMode}
                  onValueChange={(next) => {
                    if (next !== null) setRuntimeMode(next);
                  }}
                  items={runtimeModeItems}
                >
                  <SelectTrigger
                    id="council-launch-permissions"
                    size="sm"
                    aria-label={gt`Permissions`}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {runtimeModeItems.map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                <p className="text-2xs text-muted-foreground">
                  {m(runtimeModeConfig[runtimeMode].description)}
                </p>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="council-launch-timeout">
                  <T>Turn timeout (seconds)</T>
                </Label>
                <Input
                  id="council-launch-timeout"
                  size="sm"
                  type="number"
                  min={MIN_TIMEOUT_SECONDS}
                  max={MAX_TIMEOUT_SECONDS}
                  value={timeoutSeconds}
                  onChange={(event) => setTimeoutSeconds(event.currentTarget.value)}
                />
                <p
                  className={
                    timeoutValid
                      ? "text-2xs text-muted-foreground"
                      : "text-2xs text-destructive-foreground"
                  }
                >
                  {timeoutValid ? (
                    <T>Per turn limit (10 to 3600s).</T>
                  ) : (
                    <T>Enter a whole number from 10 to 3600s.</T>
                  )}
                </p>
              </div>
            </div>

            {submitError ? (
              <div className="rounded-md border border-destructive/30 bg-destructive/8 px-2.5 py-2 text-xs break-words text-destructive-foreground">
                {submitError}
              </div>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button
            variant="outline"
            size="sm"
            disabled={submitting}
            onClick={() => handleOpenChange(false)}
          >
            <T context="dialog action">Cancel</T>
          </Button>
          <Button size="sm" disabled={!canSubmit} onClick={handleSubmit}>
            {submitting ? <T>Starting...</T> : <T>Start session</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
