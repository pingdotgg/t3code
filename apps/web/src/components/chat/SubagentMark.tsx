import type { OrchestrationV2TurnItemStatus, ScopedThreadRef } from "@t3tools/contracts";

import { useQuietThreadShell } from "~/state/entities";

import { SonderMark } from "../sonder/SonderMark";
import { subagentMarkState } from "./threadSubagentsPanel.logic";

type SubagentMarkShell = Parameters<typeof subagentMarkState>[0];

export function SubagentMark(props: {
  readonly shell: SubagentMarkShell;
  readonly status: OrchestrationV2TurnItemStatus;
}) {
  return <SonderMark size={14} state={subagentMarkState(props.shell, props.status)} />;
}

export function ThreadSubagentMark(props: {
  readonly childRef: ScopedThreadRef | null;
  readonly status: OrchestrationV2TurnItemStatus;
}) {
  return <SubagentMark shell={useQuietThreadShell(props.childRef)} status={props.status} />;
}
