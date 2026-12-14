import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { msg } from "gt-react";
import { CLI_COMMAND_NAME } from "@t3tools/shared/cliCommand";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { currentClientMetadata } from "~/connection/platform";
import { m } from "~/i18n/messages";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { projectEnvironment } from "~/state/projects";
import { environmentServerConfigsAtom, serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { writeTextToClipboard } from "./useCopyToClipboard";
import { useNewThreadHandler } from "./useHandleNewThread";
import { useScratchProject } from "./useScratchProject";

export const TRIAGE_CLI_COMMAND = `${CLI_COMMAND_NAME} triage`;

export function canStartTriageOnEnvironment(environmentId: EnvironmentId): boolean {
  const config = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId);
  return (
    config?.environment.capabilities.triage === true &&
    (config.scratchWorkspaceRoot ?? "").trim().length > 0
  );
}

const copyTriageCliCommand = () =>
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

/**
 * In-app `ca-desktop triage`: the server writes the session files and starts cloning
 * the matching source, then a No project draft opens with the playbook linked.
 * The draft hero explains the rest; the user picks a provider and describes
 * the problem.
 */
export function useStartTriage() {
  const router = useRouter();
  const { scratchWorkspaceRootFor } = useScratchProject();
  const handleNewThread = useNewThreadHandler();
  const prepare = useAtomCommand(serverEnvironment.prepareTriage, { reportFailure: false });
  const openScratch = useAtomCommand(projectEnvironment.openScratch, { reportFailure: false });

  // With no draft to show, a toast is the only place to point at the CLI.
  const fail = (description: string) =>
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
          onClick: () => void copyTriageCliCommand(),
        },
        // "Copy command" is the copy that helps here, not the error text.
        data: { hideCopyButton: true },
      }),
    );
  const failWith = (
    result: Extract<AtomCommandResult<unknown, unknown>, { readonly _tag: "Failure" }>,
  ) => {
    if (isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    fail(thrownErrorMessage(error, m) ?? m(msg("An error occurred.")));
  };

  // `routeChanged` tells the steps the user went elsewhere while they waited;
  // the draft then stays closed instead of pulling them away.
  const openTriageDraft = async (
    environmentId: EnvironmentId,
    threadId: ThreadId | undefined,
    routeChanged: () => boolean,
  ) => {
    const prepared = await prepare({
      environmentId,
      input: {
        client: currentClientMetadata(),
        ...(threadId === undefined ? {} : { threadId }),
      },
    });
    if (prepared._tag === "Failure") return failWith(prepared);
    const project = await openScratch({ environmentId, input: {} });
    if (project._tag === "Failure") return failWith(project);
    if (routeChanged()) return;
    // A null result means the user went elsewhere; only a throw is a failure.
    await handleNewThread(scopeProjectRef(project.value.environmentId, project.value.id), {
      prompt: prepared.value.prompt,
    }).catch(() => fail(m(msg("Context Agent could not open a new thread."))));
  };

  return async (environmentId: EnvironmentId, threadId?: ThreadId) => {
    if (scratchWorkspaceRootFor(environmentId) === null) {
      fail(m(msg("This machine cannot start threads without a project.")));
      return;
    }
    const requestingRouteHref = router.state.location.href;
    // The palette is already closed, and a slow network can hold up the source
    // lookup, so say something when the draft does not open at once.
    let pendingToastId: ReturnType<typeof toastManager.add> | undefined;
    const pendingTimer = setTimeout(() => {
      pendingToastId = toastManager.add({
        type: "loading",
        title: m(msg("Starting triage…")),
        timeout: 0,
      });
    }, 400);
    await openTriageDraft(
      environmentId,
      threadId,
      () => router.state.location.href !== requestingRouteHref,
    ).finally(() => {
      clearTimeout(pendingTimer);
      if (pendingToastId !== undefined) toastManager.close(pendingToastId);
    });
  };
}
