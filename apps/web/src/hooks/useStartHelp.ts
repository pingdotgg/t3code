import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { triageDraftPrompt } from "@t3tools/client-runtime/help-draft";
import { type HelpTopic, TRIAGE_CLI_COMMAND } from "@t3tools/client-runtime/help";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useRouter } from "@tanstack/react-router";
import { type M, useMessages, msg } from "gt-react";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { currentClientMetadata } from "~/connection/platform";
import { isHomeDraftOpen } from "~/homeDraft";
import { readEnvironment } from "~/state/environments";
import { projectEnvironment } from "~/state/projects";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { writeTextToClipboard } from "./useCopyToClipboard";
import { useNewThreadHandler } from "./useHandleNewThread";

const copyTriageCliCommand = (m: M) =>
  writeTextToClipboard(TRIAGE_CLI_COMMAND, {
    target: "command",
    unavailableMessage: msg("Clipboard API is unavailable while copying command."),
    failureMessage: msg("Failed to copy command to the clipboard."),
  }).catch(() =>
    toastManager.add({
      type: "error",
      title: m(msg`Could not copy. Type ${{ command: TRIAGE_CLI_COMMAND }} instead.`),
    }),
  );

/** Both Help actions open an editable No project draft. Only Debug prepares diagnostics. */
export function useStartHelp() {
  const m = useMessages();
  const router = useRouter();
  const handleNewThread = useNewThreadHandler();
  const prepare = useAtomCommand(serverEnvironment.prepareTriage, { reportFailure: false });
  const openScratch = useAtomCommand(projectEnvironment.openScratch, { reportFailure: false });

  // With no draft to show, a toast is the only place to point at the CLI.
  const failTriage = (description: string) =>
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("Could not start triage")),
        description: m(
          msg`${{ description }} Run ${{ command: TRIAGE_CLI_COMMAND }} in a terminal on that machine instead.`,
        ),
        timeout: 0,
        actionProps: {
          children: m(msg("Copy command")),
          onClick: () => void copyTriageCliCommand(m),
        },
        // "Copy command" is the copy that helps here, not the error text.
        data: { hideCopyButton: true },
      }),
    );
  return async (environmentId: EnvironmentId | null, topic: HelpTopic) => {
    const fail =
      topic === "triage"
        ? failTriage
        : (description: string) =>
            toastManager.add({
              type: "error",
              title: m(msg("Could not start a new thread")),
              description,
            });
    const failWith = (
      result: Extract<AtomCommandResult<unknown, unknown>, { readonly _tag: "Failure" }>,
    ) => {
      if (isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      fail(thrownErrorMessage(error, m) ?? m(msg("An error occurred.")));
    };

    if (environmentId === null) {
      fail(m(msg("T3 Code is not connected to a machine that supports this.")));
      return;
    }
    const environment = readEnvironment(environmentId);
    if (environment?.connection.phase !== "connected") {
      fail(m(msg("This machine is not connected.")));
      return;
    }
    if (!environment.serverConfig?.scratchWorkspaceRoot) {
      fail(m(msg("This machine cannot start threads without a project.")));
      return;
    }
    const requestingRoute = router.state.location;
    // On an install without projects, the scratch project this adds makes the home page open its
    // own empty draft. The user did not go anywhere.
    const routeChanged = () =>
      router.state.location.href !== requestingRoute.href &&
      !(requestingRoute.pathname === "/" && isHomeDraftOpen(router));
    // The palette is already closed, and a slow network can hold up the source
    // lookup, so say something when the draft does not open at once.
    let pendingToastId: ReturnType<typeof toastManager.add> | undefined;
    const pendingTimer = setTimeout(() => {
      pendingToastId = toastManager.add({
        type: "loading",
        title: topic === "triage" ? m(msg("Starting triage…")) : m(msg("Starting a new thread…")),
        timeout: 0,
      });
    }, 400);
    const openHelpDraft = async () => {
      let playbook: string | undefined;
      if (topic === "triage") {
        const prepared = await prepare({
          environmentId,
          input: { client: currentClientMetadata() },
        });
        if (prepared._tag === "Failure") return failWith(prepared);
        playbook = prepared.value.prompt;
      }
      const project = await openScratch({ environmentId, input: {} });
      if (project._tag === "Failure") return failWith(project);
      if (routeChanged()) return;
      // A null result means the user went elsewhere; only a throw is a failure.
      await handleNewThread(
        scopeProjectRef(project.value.environmentId, project.value.id),
        playbook === undefined ? { ask: true } : { prompt: triageDraftPrompt(playbook) },
      ).catch(() => fail(m(msg("T3 Code could not open a new thread."))));
    };
    await openHelpDraft().finally(() => {
      clearTimeout(pendingTimer);
      if (pendingToastId !== undefined) toastManager.close(pendingToastId);
    });
  };
}
