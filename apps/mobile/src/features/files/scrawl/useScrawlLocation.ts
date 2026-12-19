import { useAtomValue } from "@effect/atom-react";
import { threadHandoffClosesComposer } from "@t3tools/client-runtime/state/peerLinks";
import { AuthOrchestrationOperateScope, isProviderNativeSubagentThread } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { use, useMemo } from "react";

import { scopedThreadKey } from "../../../lib/scopedEntities";
import {
  pendingThreadCreationOutcomesAtom,
  selectThreadCreationDetail,
} from "../../../state/pending-thread-creation";
import { useEnvironmentScope } from "../../../state/session";
import { threadArrangementOpenAtom } from "../../../state/thread-order";
import { threadOutboxManager } from "../../../state/thread-outbox";
import { environmentThreadShells } from "../../../state/threads";
import { accountSheetPresentedAtom } from "../../layout/account-presentation";
import { useWorkspaceTabsSelector } from "../../layout/workspace/WorkspaceTabsContext";
import { ScrawlBlockedContext } from "./ScrawlPrivacy";
import { scrawlLocation, type ScrawlRoute } from "./scrawlWorkspaceRoute";

export function useScrawlLocation(route: ScrawlRoute | undefined) {
  const blocked = use(ScrawlBlockedContext);
  const account = useAtomValue(accountSheetPresentedAtom);
  const arranging = useAtomValue(threadArrangementOpenAtom);
  const location = useMemo(() => scrawlLocation(route), [route]);
  const thread = location?.thread ?? null;
  const permitted = useEnvironmentScope(
    thread?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const available = useMemo(
    () =>
      Atom.make((get) => {
        if (!thread) return true;
        const { detailRef } = selectThreadCreationDetail({
          threadRef: thread,
          threadKey: scopedThreadKey(thread.environmentId, thread.threadId),
          queuedMessagesByThreadKey: get(threadOutboxManager.queuedMessagesByThreadKeyAtom),
          outcomes: get(pendingThreadCreationOutcomesAtom),
        });
        if (!detailRef) return false;
        const shell = get(environmentThreadShells.quietThreadShellAtom(detailRef));
        return (
          !shell ||
          (shell.archivedAt === null &&
            shell.deletedAt === null &&
            !isProviderNativeSubagentThread(shell.source) &&
            !threadHandoffClosesComposer(shell.handoff))
        );
      }),
    [thread],
  );
  const ready = useAtomValue(available);
  const tab = useWorkspaceTabsSelector((state) => {
    const current = route?.name.startsWith("Settings") ? "settings" : state.selectedTab;
    const page = state.tabs[current];
    return page.searchMode === "resting" && !page.query ? current : null;
  });
  if (blocked || account || arranging || !location || !ready || (thread && !permitted) || !tab)
    return null;
  if (route?.name !== "Home") return location;
  if (tab !== "threads" && tab !== "pullRequests" && tab !== "issues") return null;
  return { ...location, key: `${location.key}:${tab}` };
}
