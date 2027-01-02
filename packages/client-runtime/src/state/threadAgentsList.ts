import { ThreadId } from "@t3tools/contracts/baseSchemas";

import type { RuntimeSubagent, SubagentWorkflowGroup } from "./subagentRuntime.ts";
import type { ThreadSubagentOverviewRow, ThreadSubagentsOverview } from "./threadSubagents.ts";

type Subagent = NonNullable<ThreadSubagentOverviewRow["subagent"]>;

interface AgentNode {
  readonly row: ThreadSubagentOverviewRow;
  readonly children: AgentNode[];
}

/** A vertical line an ancestor draws past this row to its later children. */
export interface AgentTrunkLine {
  readonly level: number;
  readonly active: boolean;
}

type AgentsListContent =
  | {
      readonly kind: "agent";
      readonly key: string;
      readonly row: ThreadSubagentOverviewRow;
      readonly level: number;
      readonly branch: { readonly last: boolean; readonly active: boolean } | null;
      readonly stem: { readonly active: boolean } | null;
      readonly trunkLines: ReadonlyArray<AgentTrunkLine>;
    }
  | {
      readonly kind: "workflow";
      readonly key: string;
      readonly group: SubagentWorkflowGroup;
      readonly subagent: Subagent;
    }
  | {
      readonly kind: "workflowMember";
      readonly key: string;
      readonly subagent: Subagent;
      readonly member: RuntimeSubagent;
      readonly stem: { readonly active: boolean } | null;
    }
  | { readonly kind: "workflowEmpty"; readonly key: string };

/** One row of an Agents list. Rows from `firstInCard` to `lastInCard` join into one card. */
export type AgentsListItem = AgentsListContent & {
  readonly firstInCard: boolean;
  readonly lastInCard: boolean;
  readonly topDivider: boolean;
  /** The card is not the first one in the list. */
  readonly gapBefore: boolean;
};

/** Rebuilds the tree from rows flattened parent-first with their depth. */
function nestAgentRows(rows: ReadonlyArray<ThreadSubagentOverviewRow>): AgentNode[] {
  const roots: AgentNode[] = [];
  const path: AgentNode[] = [];
  for (const row of rows) {
    const node: AgentNode = { row, children: [] };
    while (path.length > 0 && path.at(-1)!.row.depth >= row.depth) path.pop();
    (path.at(-1)?.children ?? roots).push(node);
    path.push(node);
  }
  return roots;
}

/**
 * Lays an Agents overview out as one item per visible row, so a native list mounts only the rows
 * on screen: one thread can hold over a thousand agents. Consecutive standalone agents share a
 * card, and each workflow is a card of its own.
 */
export function flattenAgentsList(input: {
  readonly rows: ReadonlyArray<ThreadSubagentOverviewRow>;
  readonly workflowMemberDescendants: ThreadSubagentsOverview["workflowMemberDescendants"];
  /** The members of the workflow's open phase, or null while it is collapsed. */
  readonly openMembers: (
    workflowKey: string,
    group: SubagentWorkflowGroup,
  ) => ReadonlyArray<RuntimeSubagent> | null;
}): AgentsListItem[] {
  const items: AgentsListItem[] = [];
  let card: Array<{ readonly content: AgentsListContent; readonly topDivider: boolean }> = [];

  const flushCard = () => {
    const gapBefore = items.length > 0;
    for (const [index, { content, topDivider }] of card.entries()) {
      items.push({
        ...content,
        firstInCard: index === 0,
        lastInCard: index === card.length - 1,
        topDivider,
        gapBefore: index === 0 && gapBefore,
      });
    }
    card = [];
  };

  const pushSubtree = (
    node: AgentNode,
    level: number,
    branch: { readonly last: boolean; readonly active: boolean } | null,
    trunkLines: ReadonlyArray<AgentTrunkLine>,
    keyPrefix: string,
  ) => {
    card.push({
      content: {
        kind: "agent",
        key: `${keyPrefix}${node.row.key}`,
        row: node.row,
        level,
        branch,
        stem:
          node.children.length === 0
            ? null
            : { active: node.children.some((child) => child.row.subtreeActive) },
        trunkLines,
      },
      topDivider: level === 0 && card.length > 0,
    });
    pushBranches(node.children, level + 1, trunkLines, keyPrefix);
  };

  const pushBranches = (
    nodes: ReadonlyArray<AgentNode>,
    level: number,
    trunkLines: ReadonlyArray<AgentTrunkLine>,
    keyPrefix: string,
  ) => {
    for (const [index, node] of nodes.entries()) {
      const next = nodes[index + 1];
      pushSubtree(
        node,
        level,
        { last: next === undefined, active: node.row.subtreeActive },
        next === undefined
          ? trunkLines
          : [...trunkLines, { level, active: next.row.subtreeActive }],
        keyPrefix,
      );
    }
  };

  for (const node of nestAgentRows(input.rows)) {
    const { key, workflowGroup, subagent, rawSubagent } = node.row;
    if (workflowGroup === null || subagent === null) {
      pushSubtree(node, 0, null, [], "");
      continue;
    }
    flushCard();
    const workflowSubagent = rawSubagent ?? subagent;
    card.push({
      content: { kind: "workflow", key, group: workflowGroup, subagent: workflowSubagent },
      topDivider: false,
    });
    const members = input.openMembers(key, workflowGroup);
    if (members?.length === 0) {
      card.push({ content: { kind: "workflowEmpty", key: `${key}/empty` }, topDivider: true });
    }
    for (const member of members ?? []) {
      const descendants =
        member.childThreadId === null
          ? []
          : (input.workflowMemberDescendants.get(ThreadId.make(member.childThreadId)) ?? []);
      const memberKey = `${key}/${member.id}`;
      card.push({
        content: {
          kind: "workflowMember",
          key: memberKey,
          subagent: workflowSubagent,
          member,
          stem:
            descendants.length === 0
              ? null
              : { active: descendants.some((descendant) => descendant.subtreeActive) },
        },
        topDivider: true,
      });
      pushBranches(nestAgentRows(descendants), 1, [], `${memberKey}/`);
    }
    flushCard();
    for (const child of node.children) pushSubtree(child, 0, null, [], "");
  }
  flushCard();
  return items;
}
