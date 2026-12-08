import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  ProjectId,
  ProjectRuntimeCheckResult,
  ProjectRuntimeId,
} from "@t3tools/contracts";
import { CheckIcon, XIcon } from "lucide-react";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useProjects } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { runtimePathProblemFix } from "./ProjectRuntimesSettings.logic";

type TestState =
  | { readonly status: "checking" }
  | { readonly status: "unreachable" }
  | { readonly status: "done"; readonly result: ProjectRuntimeCheckResult };

/** Runs the saved runtime's status command on the server; never starts or stops it. */
export function ProjectRuntimeTest({
  environmentId,
  runtimeId,
  dirty,
}: {
  readonly environmentId: EnvironmentId;
  readonly runtimeId: ProjectRuntimeId;
  readonly dirty: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const settings = useEnvironmentSettings(environmentId);
  const projects = useProjects().filter(
    (project) =>
      project.environmentId === environmentId &&
      project.isScratch !== true &&
      project.archivedAt == null,
  );
  const canCheck = useAtomValue(
    serverEnvironment.checkProjectRuntime.permissionAtom(environmentId),
  );
  const checkProjectRuntime = useAtomCommand(serverEnvironment.checkProjectRuntime);
  const [chosenProjectId, setChosenProjectId] = useState<ProjectId | null>(null);
  const [checkPaths, setCheckPaths] = useState(true);
  const [test, setTest] = useState<{
    readonly key: string;
    readonly state: TestState;
  } | null>(null);

  const usesRuntime = (projectId: ProjectId) =>
    (settings.projectSettingsOverrides[projectId]?.runIn ?? settings.runIn) === runtimeId;
  const project =
    projects.find((candidate) => candidate.id === chosenProjectId) ??
    projects.find((candidate) => usesRuntime(candidate.id)) ??
    projects[0];
  const key = `${runtimeId}\u0000${project?.id}\u0000${checkPaths}`;
  const state = test?.key === key ? test.state : undefined;

  const run = async () => {
    if (project === undefined) return;
    const pending = { key, state: { status: "checking" } } as const;
    setTest(pending);
    const response = await checkProjectRuntime({
      environmentId,
      input: { runtimeId, projectId: project.id, checkPaths },
    });
    const next: TestState =
      response._tag === "Success"
        ? { status: "done", result: response.value }
        : { status: "unreachable" };
    setTest((previous) => (previous === pending ? { key, state: next } : previous));
  };

  const blockedReason = dirty
    ? gt`Save changes before testing`
    : project === undefined
      ? gt`Add a project to test this runtime`
      : !canCheck
        ? gt`You cannot test runtimes on this environment`
        : null;

  return (
    <div className="space-y-3 px-3 sm:px-4">
      <div className="flex flex-wrap items-end gap-3">
        <div className="grid gap-1.5">
          <Label>
            <T>Test with project</T>
          </Label>
          <Select
            value={project?.id ?? null}
            onValueChange={(next) => {
              const match = projects.find((candidate) => candidate.id === next);
              if (match) setChosenProjectId(match.id);
            }}
            disabled={projects.length === 0}
          >
            <SelectTrigger size="sm" className="w-56" aria-label={gt`Project to test with`}>
              <SelectValue>
                {(value: string | null) =>
                  projects.find((candidate) => candidate.id === value)?.title ?? gt`No projects`
                }
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="start" alignItemWithTrigger={false}>
              {projects.map((candidate) => (
                <SelectItem key={candidate.id} value={candidate.id}>
                  {candidate.title}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
        <div className="flex h-8 items-center gap-2">
          <Switch
            id={`runtime-${runtimeId}-check-paths`}
            size="sm"
            checked={checkPaths}
            onCheckedChange={setCheckPaths}
          />
          <Label htmlFor={`runtime-${runtimeId}-check-paths`}>
            <T>Check shared paths</T>
          </Label>
        </div>
        <SharedTooltipTrigger
          render={
            <span className="inline-flex">
              <Button
                size="sm"
                variant="outline"
                disabled={blockedReason !== null || state?.status === "checking"}
                onClick={() => void run()}
              >
                {state?.status === "checking" ? <Spinner className="size-3.5" /> : null}
                <T>Test</T>
              </Button>
            </span>
          }
          label={blockedReason ?? gt`Run the status command without starting the runtime`}
        />
      </div>
      {state === undefined || state.status === "checking" ? null : state.status ===
        "unreachable" ? (
        <p role="status" className="text-xs text-destructive">
          <T>Could not reach the server</T>
        </p>
      ) : (
        <TestResult
          result={state.result}
          resolveFix={(problem) => runtimePathProblemFix(problem, messages)}
        />
      )}
    </div>
  );
}

function TestResult({
  result,
  resolveFix,
}: {
  readonly result: ProjectRuntimeCheckResult;
  readonly resolveFix: (problem: "host-missing" | "missing" | "not-shared") => string;
}) {
  const gt = useGT();
  const { status, pathCheck } = result;
  return (
    <div role="status" className="space-y-1.5 text-xs">
      {status._tag === "Running" ? (
        <p className="text-success-foreground">
          <T>Running</T>
        </p>
      ) : status._tag === "Stopped" ? (
        <p className="text-muted-foreground">
          <T>Stopped</T>
        </p>
      ) : status._tag === "Failed" ? (
        <p className="whitespace-pre-line text-destructive">
          {gt`Status command failed: ${{ detail: status.detail }}`}
        </p>
      ) : (
        <p className="text-muted-foreground">
          <T>Not saved on this environment</T>
        </p>
      )}
      {pathCheck?._tag === "SkippedNotRunning" ? (
        <p className="text-muted-foreground">
          <T>Start the runtime to check paths.</T>
        </p>
      ) : null}
      {pathCheck?._tag === "Checked" ? (
        <div className="space-y-1.5">
          <p className="text-foreground">
            {gt`${{ shared: pathCheck.checkedCount - pathCheck.problems.length }} of ${{ total: pathCheck.checkedCount }} shared`}
          </p>
          <ul className="space-y-1.5">
            {pathCheck.problems.map((problem) => (
              <li key={`${problem.label}:${problem.hostPath}`} className="space-y-0.5">
                <p className="flex items-start gap-1.5">
                  <XIcon className="mt-0.5 size-3 shrink-0 text-destructive" aria-hidden />
                  <span className="min-w-0 font-mono wrap-anywhere">
                    {problem.hostPath}
                    {problem.runtimePath === problem.hostPath ? "" : ` ↔ ${problem.runtimePath}`}
                  </span>
                </p>
                <p className="ps-4.5 text-muted-foreground">{resolveFix(problem.problem)}</p>
              </li>
            ))}
          </ul>
          {pathCheck.problems.length === 0 ? (
            <p className="flex items-center gap-1.5 text-success-foreground">
              <CheckIcon className="size-3" aria-hidden />
              <T>Every folder is shared.</T>
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
