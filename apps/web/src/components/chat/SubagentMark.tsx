import type { OrchestrationV2TurnItemStatus, ScopedThreadRef } from "@t3tools/contracts";

import { useQuietThreadShell } from "~/state/entities";

import { SonderMark } from "../sonder/SonderMark";
import { subagentMarkState } from "./threadSubagentsPanel.logic";

export function SubagentMark(props: {
  readonly childRef: ScopedThreadRef | null;
  readonly status: OrchestrationV2TurnItemStatus;
}) {
  const shell = useQuietThreadShell(props.childRef);
  return <SonderMark size={14} state={subagentMarkState(shell, props.status)} />;
}
