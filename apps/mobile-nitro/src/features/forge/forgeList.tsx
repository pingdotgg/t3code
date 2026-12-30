import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { msg, type Msg } from "gt-i18n";
import { createContext, useContext } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { IssuesScreen } from "../issues/IssuesScreen.tsx";
import { PullRequestsScreen } from "../pull-requests/PullRequestsScreen.tsx";
import { WorkflowsScreen } from "../workflows/WorkflowsScreen.tsx";

export type ForgeList = "pulls" | "issues" | "workflows";

export const forgeListAtom = Atom.make<ForgeList>("pulls").pipe(Atom.keepAlive);

export function selectForgeList(list: ForgeList): void {
  appAtomRegistry.set(forgeListAtom, list);
}

const LABELS: Record<ForgeList, string | Msg> = {
  pulls: msg("Pull requests"),
  issues: msg({ context: "screen title, list of issues" })`Issues`,
  workflows: msg({ context: "navigation tab, durable workflow runs" })`Workflows`,
};

const ForgeListSwitcherContext = createContext<((list: ForgeList) => void) | null>(null);

/** The forge tab's leading title: a switcher menu inside `ForgeListScreen`, plain text elsewhere. */
export function useForgeListTitle(list: ForgeList) {
  const m = useMessages();
  const onSelectList = useContext(ForgeListSwitcherContext);
  const text = m(LABELS[list]);
  if (onSelectList === null) return { text };
  return {
    text,
    menu: {
      items: (Object.keys(LABELS) as ForgeList[]).map((id) => ({
        id,
        title: m(LABELS[id]),
        group: m(msg({ context: "menu section, pull requests or issues" })`List`),
        on: id === list,
      })),
      onSelect: (id: string) => {
        if (Object.hasOwn(LABELS, id)) onSelectList(id as ForgeList);
      },
    },
  };
}

/** The forge tab root: pull requests, issues, or workflows, switched from the title menu. */
export function ForgeListScreen() {
  const list = useAtomValue(forgeListAtom);
  const Screen =
    list === "workflows" ? WorkflowsScreen : list === "pulls" ? PullRequestsScreen : IssuesScreen;
  return (
    <ForgeListSwitcherContext.Provider value={selectForgeList}>
      <Screen />
    </ForgeListSwitcherContext.Provider>
  );
}
