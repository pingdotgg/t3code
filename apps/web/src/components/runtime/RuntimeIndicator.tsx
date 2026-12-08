import type { ScopedProjectRef } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";

import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { RuntimeIcon, runtimeStateLabel } from "./RuntimeIcon";
import { useProjectRuntime } from "./useProjectRuntime";

/** Not interactive: it sits inside a row that is itself a button. Nothing renders for a host project. */
export function RuntimeIndicator(props: { readonly projectRef: ScopedProjectRef }) {
  const gt = useGT();
  const messages = useMessages();
  const runtime = useProjectRuntime(props.projectRef);
  if (runtime === null) return null;
  const { runtimeId, displayName, source, message } = runtime;
  const missing = runtime.config === undefined;
  const state = missing ? "error" : runtime.state;
  const lines = [
    gt`${{ name: displayName }} · ${{ state: runtimeStateLabel(state, messages) }}`,
    missing
      ? gt`No runtime named ${{ id: runtimeId }} is configured`
      : source === "auto"
        ? gt`Picked by Auto`
        : gt`Chosen in project settings`,
    ...(!missing && state === "error" && message !== undefined ? [message] : []),
  ];
  const description = lines.join("\n");
  return (
    <SharedTooltipTrigger
      render={
        <span
          role="img"
          aria-label={description}
          className="inline-flex shrink-0 items-center text-muted-foreground"
        />
      }
      label={description}
      className="whitespace-pre-line"
    >
      <RuntimeIcon state={state} className="size-3.5" />
    </SharedTooltipTrigger>
  );
}
