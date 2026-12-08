import { useAtomValue } from "@effect/atom-react";
import {
  ProjectRuntimeId,
  type ProjectRuntimePanel,
  type RuntimePanelCounts,
  type ScopedProjectRef,
  type ThreadId,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { T, useGT, useMessages } from "gt-react";
import { HourglassIcon, PlayIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Radio, RadioGroup } from "../ui/radio-group";
import { useProject } from "../../state/entities";
import { runtimePanelEnvironment } from "../../state/runtimePanels";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ThreadDetailsControl } from "../chat/ThreadDetailsControl";
import { useProjectRunIn } from "../settings/useProjectRunIn";
import { RuntimeIcon, runtimeStateLabel } from "./RuntimeIcon";
import type { ProjectRuntimeView } from "./useProjectRuntime";
import { useRuntimeControls } from "./useRuntimeControls";
import {
  runtimePanelSubscriptionInput,
  useRuntimePanelOnScreen,
} from "./useRuntimePanelSubscription";

const IDLE_COUNTS_ATOM = Atom.make(AsyncResult.initial<RuntimePanelCounts, never>()).pipe(
  Atom.withLabel("runtime-panel-counts:idle"),
);

function PanelCounts(props: {
  readonly projectRef: ScopedProjectRef;
  readonly runtimeId: string;
  readonly threadId: ThreadId;
  readonly panel: ProjectRuntimePanel;
}) {
  const gt = useGT();
  const onScreen = useRuntimePanelOnScreen(true);
  const input = runtimePanelSubscriptionInput({
    projectId: props.projectRef.projectId,
    runtimeId: ProjectRuntimeId.make(props.runtimeId),
    threadId: props.threadId,
    panel: props.panel,
  });
  const result = useAtomValue(
    onScreen
      ? runtimePanelEnvironment.panelCounts({
          environmentId: props.projectRef.environmentId,
          input,
        })
      : IDLE_COUNTS_ATOM,
  );
  if (!AsyncResult.isSuccess(result)) return null;
  const { running, queued } = result.value;
  if (running === 0 && queued === 0) return null;
  const label = gt`${{ running }} running, ${{ queued }} queued`;
  return (
    <SharedTooltipTrigger
      render={
        <span
          role="img"
          aria-label={label}
          className="pointer-events-auto flex shrink-0 items-center gap-2 font-mono font-normal text-muted-foreground tabular-nums"
        />
      }
      label={`${props.panel.title}: ${label}`}
    >
      {running > 0 ? (
        <span className="flex items-center gap-0.5">
          <PlayIcon aria-hidden className="size-3" />
          {running}
        </span>
      ) : null}
      {queued > 0 ? (
        <span className="flex items-center gap-0.5">
          <HourglassIcon aria-hidden className="size-3" />
          {queued}
        </span>
      ) : null}
    </SharedTooltipTrigger>
  );
}

function RunInChoices(props: { readonly projectRef: ScopedProjectRef }) {
  const gt = useGT();
  const project = useProject(props.projectRef);
  const runIn = useProjectRunIn({
    environmentId: props.projectRef.environmentId,
    projectId: props.projectRef.projectId,
    workspaceRoot: project?.workspaceRoot ?? null,
    environmentLabel: gt`this environment`,
  });
  return (
    <>
      <RadioGroup
        aria-label={gt`Run in`}
        disabled={!runIn.canEdit}
        value={runIn.value}
        onValueChange={(next) => void runIn.setRunIn(next)}
      >
        {runIn.presentation.options.map((option) => (
          <label key={option.value} className="flex cursor-pointer items-center gap-2 text-xs">
            <Radio value={option.value} />
            <span className="min-w-0 truncate">{option.label}</span>
          </label>
        ))}
      </RadioGroup>
      {runIn.source === "t3.json" ? (
        <span className="text-2xs text-muted-foreground">
          <T>Set by this project's t3.json.</T>
        </span>
      ) : null}
    </>
  );
}

/** The thread details row for a project that runs in a runtime. */
export function RuntimeDetailsControl(props: {
  readonly projectRef: ScopedProjectRef;
  readonly threadId: ThreadId;
  readonly runtime: ProjectRuntimeView;
}) {
  const gt = useGT();
  const messages = useMessages();
  const controls = useRuntimeControls(props.projectRef);
  const [open, setOpen] = useState(false);
  const state = props.runtime.config === undefined ? "error" : props.runtime.state;
  const stateLabel = runtimeStateLabel(state, messages);
  const countsPanel = props.runtime.config?.panels?.find((panel) => panel.showInThreadDetails);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={<ThreadDetailsControl part="select" />}
        aria-label={gt`Runtime: ${{ name: props.runtime.displayName }}, ${{ state: stateLabel }}. Open Run in`}
      >
        <RuntimeIcon state={state} className="size-4 shrink-0" />
        <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
          <span className="min-w-0 truncate">{props.runtime.displayName}</span>
          <span className="ml-auto flex shrink-0 items-baseline gap-2 ps-2">
            {countsPanel !== undefined && state === "running" ? (
              <PanelCounts
                projectRef={props.projectRef}
                runtimeId={props.runtime.runtimeId}
                threadId={props.threadId}
                panel={countsPanel}
              />
            ) : null}
            {state === "running" ? null : (
              <span className="font-normal text-muted-foreground">{stateLabel}</span>
            )}
          </span>
        </span>
      </PopoverTrigger>
      <PopoverPopup align="start" padding="compact">
        <div className="flex flex-col gap-2 px-1">
          <span className="text-2xs font-medium text-muted-foreground">
            <T>Run in</T>
          </span>
          <RunInChoices projectRef={props.projectRef} />
          {state === "stopped" ? (
            <div>
              <Button
                size="xs"
                disabled={!controls.canStart}
                onClick={() => {
                  // The row turns amber and reads "Starting…", so the popup has nothing left to show.
                  setOpen(false);
                  void controls.start();
                }}
              >
                <T>Start runtime</T>
              </Button>
            </div>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
