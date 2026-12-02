import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { msg, type Msg } from "gt-i18n";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { IssuesScreen } from "../issues/IssuesScreen.tsx";
import { PullRequestsScreen } from "../pull-requests/PullRequestsScreen.tsx";

type ForgeList = "pulls" | "issues";

const forgeListAtom = Atom.make<ForgeList>("pulls").pipe(Atom.keepAlive);

const LABELS: Record<ForgeList, string | Msg> = {
  pulls: msg("Pull requests"),
  issues: msg({ context: "screen title, list of issues" })`Issues`,
};

/** The forge tab's leading title, a dropdown between pull requests and issues like apps/mobile's. */
export function useForgeListTitle(list: ForgeList) {
  const m = useMessages();
  return {
    text: m(LABELS[list]),
    menu: {
      items: (Object.keys(LABELS) as ForgeList[]).map((id) => ({
        id,
        title: m(LABELS[id]),
        group: m(msg({ context: "menu section, pull requests or issues" })`List`),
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
