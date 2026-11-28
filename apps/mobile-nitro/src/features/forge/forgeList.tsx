import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "../../state/registry.ts";
import { IssuesScreen } from "../issues/IssuesScreen.tsx";
import { PullRequestsScreen } from "../pull-requests/PullRequestsScreen.tsx";

type ForgeList = "pulls" | "issues";

const forgeListAtom = Atom.make<ForgeList>("pulls").pipe(Atom.keepAlive);

const LABELS: Record<ForgeList, string> = { pulls: "Pull requests", issues: "Issues" };

/** The forge tab's leading title, a dropdown between pull requests and issues like apps/mobile's. */
export function useForgeListTitle(list: ForgeList) {
  return {
    text: LABELS[list],
    menu: {
      items: (Object.keys(LABELS) as ForgeList[]).map((id) => ({
        id,
        title: LABELS[id],
        group: "List",
        on: id === list,
      })),
      onSelect: (id: string) => appAtomRegistry.set(forgeListAtom, id as ForgeList),
    },
  };
}

/** The forge tab root: pull requests or issues, switched from the title menu. */
export function ForgeListScreen() {
  const list = useAtomValue(forgeListAtom);
  return list === "pulls" ? <PullRequestsScreen /> : <IssuesScreen />;
}
