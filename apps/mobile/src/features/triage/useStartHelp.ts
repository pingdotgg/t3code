import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { triageDraftPrompt } from "@t3tools/client-runtime/help-draft";
import { type HelpTopic, TRIAGE_CLI_COMMAND } from "@t3tools/client-runtime/help";
import * as Function from "effect/Function";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useNavigation } from "@react-navigation/native";
import { useMessages, useGT } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { projectEnvironment } from "../../state/projects";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  createNewTaskDraft,
  setComposerDraftText,
  updateComposerDraftSettings,
  waitForComposerDraftsLoaded,
} from "../../state/use-composer-drafts";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { usePrepareTriage } from "./usePrepareTriage";

export function useStartHelp() {
  const m = useMessages();
  const navigation = useNavigation();
  const gt = useGT();
  const selectDetail = useSelectWorkspaceDetail();
  const prepare = usePrepareTriage();
  const openScratch = useAtomCommand(projectEnvironment.openScratch, { reportFailure: false });

  const failTriage = (message: string) =>
    Dialog.alert(
      gt`Could not start triage`,
      gt`${{ message }} Run ${{ command: TRIAGE_CLI_COMMAND }} in a terminal on that machine instead.`,
      [
        {
          text: gt`Copy command`,
          onPress: () =>
            void tryCopyTextWithHaptic(TRIAGE_CLI_COMMAND, { target: "triage command" }).then(
              (didCopy) => {
                if (!didCopy)
                  Dialog.alert(
                    gt`Could not copy`,
                    gt`Type ${{ command: TRIAGE_CLI_COMMAND }} instead.`,
                  );
              },
            ),
        },
        { text: gt`OK`, style: "cancel" },
      ],
    );
  const errorMessage = (error: unknown, fallback: string) =>
    error instanceof Error ? (errorDisplayMessage(error, m) ?? error.message) : fallback;

  const activeRoute = () => {
    const state = navigation.getState();
    return state?.routes[state.index];
  };

  return async (environmentId: EnvironmentId | null, topic: HelpTopic) => {
    const fail =
      topic === "triage"
        ? failTriage
        : (message: string) => Dialog.alert(gt`Could not start a new thread`, message);
    if (environmentId === null) {
      fail(gt`T3 Code is not connected to a machine that supports this.`);
      return;
    }
    // If the user goes elsewhere while this waits, the draft stays closed
    // instead of pulling them away. Split view changes params, not the route.
    const startRoute = activeRoute();
    const routeChanged = () => {
      const route = activeRoute();
      if (route === startRoute) return false;
      if (route === undefined || startRoute === undefined) return true;
      return route.key !== startRoute.key || route.params !== startRoute.params;
    };
    const scratch = await openScratch({ environmentId, input: {} });
    if (scratch._tag === "Failure") {
      if (!isAtomCommandInterrupted(scratch)) {
        Function.pipe(
          squashAtomCommandFailure(scratch),
          (failure) =>
            errorMessage(failure, gt`This machine cannot start threads without a project.`),
          fail,
        );
      }
      return;
    }
    let playbook: string | undefined;
    if (topic === "triage") {
      const prepared = await prepare(environmentId);
      if (prepared._tag === "Failure") {
        if (!isAtomCommandInterrupted(prepared)) {
          Function.pipe(
            squashAtomCommandFailure(prepared),
            (failure) => errorMessage(failure, gt`The server could not prepare it.`),
            fail,
          );
        }
        return;
      }
      playbook = prepared.value.prompt;
    }
    try {
      await waitForComposerDraftsLoaded();
    } catch {
      fail(gt`Drafts could not be loaded.`);
      return;
    }
    if (routeChanged()) return;
    const draftId = createNewTaskDraft({
      environmentId,
      projectId: scratch.value.id,
    });
    if (playbook === undefined) updateComposerDraftSettings(draftId, { ask: true });
    else setComposerDraftText(draftId, triageDraftPrompt(playbook));
    selectDetail({
      name: "Thread",
      params: {
        draft: {
          environmentId,
          projectId: scratch.value.id,
          title:
            topic === "ask" ? gt`Ask about T3 Code` : gt({ context: "draft thread title" })`Triage`,
          draftId,
        },
      },
    });
  };
}
