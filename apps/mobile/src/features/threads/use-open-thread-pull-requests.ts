import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useNavigation } from "@react-navigation/native";
import { useMessages, useGT, select } from "gt-react-native";
import { changeRequestTermKind } from "../../lib/changeRequestTerm";

import * as Dialog from "../../components/ui/Dialog";
import { useNavigateToPullRequest } from "../../native/useOpenPullRequest";
import {
  resolveThreadPrBadgeAction,
  type ThreadPrPresentation,
} from "../../state/thread-pr-presentation";

/** Called once per thread list so virtualized rows share one stable handler. */
export function useOpenThreadPullRequests() {
  const m = useMessages();
  const gt = useGT();
  const navigation = useNavigation();
  const navigateToPullRequest = useNavigateToPullRequest();
  return (thread: EnvironmentThreadShell, pr: ThreadPrPresentation) => {
    if (resolveThreadPrBadgeAction(pr, m).kind === "list") {
      navigation.navigate("ThreadPullRequests", {
        environmentId: String(thread.environmentId),
        threadId: String(thread.id),
      });
      return;
    }
    void navigateToPullRequest(pr.url, {
      environmentId: String(thread.environmentId),
      projectId: String(thread.projectId),
    }).then((opened) => {
      if (!opened)
        Dialog.alert(
          gt`${select(
            { term: changeRequestTermKind(pr.changeRequest) },
            {
              mr: "Unable to open MR",
              cr: "Unable to open change request",
              other: "Unable to open PR",
            },
          )}`,
          gt`${select(
            { term: changeRequestTermKind(pr.changeRequest) },
            {
              mr: "The merge request could not be opened.",
              cr: "The change request could not be opened.",
              other: "The pull request could not be opened.",
            },
          )}`,
        );
    });
  };
}
