import type { ScopedProjectRef } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";

import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Spinner } from "../ui/spinner";
import { useProject } from "../../state/entities";
import { useProjectRunIn } from "../settings/useProjectRunIn";
import { RuntimeIcon, runtimeStateLabel } from "./RuntimeIcon";
import { useProjectRuntime } from "./useProjectRuntime";
import { useRuntimeControls } from "./useRuntimeControls";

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

/** Nothing renders for a host project. */
export function RuntimeHeaderButton(props: { readonly projectRef: ScopedProjectRef }) {
  const gt = useGT();
  const messages = useMessages();
  const runtime = useProjectRuntime(props.projectRef);
  const controls = useRuntimeControls(props.projectRef);
  if (runtime === null) return null;
  const state = runtime.config === undefined ? "error" : runtime.state;
  const stateLabel = runtimeStateLabel(state, messages);
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            variant="outline"
            size="xs"
            aria-label={gt`Runtime: ${{ state: stateLabel }}. Open Run in`}
          />
        }
      >
        <RuntimeIcon state={state} className="size-3.5" />
        <span>{stateLabel}</span>
      </PopoverTrigger>
      <PopoverPopup align="end" padding="compact">
        <div className="flex flex-col gap-2 px-1">
          <span className="text-2xs font-medium text-muted-foreground">
            <T>Run in</T>
          </span>
          <RunInChoices projectRef={props.projectRef} />
          {state === "stopped" ? (
            <div>
              <Button size="xs" disabled={!controls.canStart} onClick={() => void controls.start()}>
                {controls.pending === "start" ? <Spinner /> : null}
                <T>Start runtime</T>
              </Button>
            </div>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
