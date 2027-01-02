import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { triageDraftPrompt } from "@t3tools/client-runtime/help-draft";
import { type HelpTopic, TRIAGE_CLI_COMMAND } from "@t3tools/client-runtime/help";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { AuthClientPresentationMetadata } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";

import { m as mNow } from "../../i18n/messages.ts";
import { openNewChatWithDraft } from "../../navigation/rootNavigation.ts";
import { t3Platform } from "../../platform/native.ts";
import { setComposerDraftText } from "../../state/composerDrafts.ts";
import {
  beginNewChat,
  newChatDraftAtom,
  selectNewChatProject,
  updateNewChat,
} from "../../state/newChat.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { copyText, showAlert } from "../../ui/uikit.ts";

function nitroClientMetadata(): AuthClientPresentationMetadata {
  const build = t3Platform().getAppBuild();
  const osMajorVersion = Number.parseInt(build.systemVersion.split(".")[0] ?? "", 10);
  const deviceModel = build.deviceName.trim();
  return {
    // oxlint-disable-next-line t3code/no-untranslated-copy -- product name
    label: "T3 Code Mobile",
    deviceType: "mobile",
    ...(Platform.OS === "ios"
      ? { os: "iOS" as const }
      : Platform.OS === "android"
        ? { os: "Android" as const }
        : {}),
    ...(Number.isFinite(osMajorVersion) && osMajorVersion > 0 ? { osMajorVersion } : {}),
    ...(deviceModel ? { deviceModel } : {}),
    surface: "mobile",
    ...(build.version ? { appVersion: build.version } : {}),
  };
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error ? (errorDisplayMessage(error, mNow) ?? error.message) : fallback;
}

function showTriageFailure(message: string): void {
  void showAlert(
    mNow(msg("Could not start triage")),
    mNow(
      msg`${{ message }} Run ${{ command: TRIAGE_CLI_COMMAND }} in a terminal on that machine instead.`,
    ),
    [
      { title: mNow(msg("Copy command")), style: "default" },
      { title: mNow(msg("OK")), style: "cancel" },
    ],
  ).then((index) => {
    if (index === 0) copyText(TRIAGE_CLI_COMMAND);
  });
}

export async function startHelp(
  environmentId: EnvironmentId | null,
  topic: HelpTopic,
): Promise<void> {
  const fail =
    topic === "triage"
      ? showTriageFailure
      : (message: string) => void showAlert(mNow(msg("Could not start a new thread")), message);
  if (environmentId === null) {
    fail(mNow(msg("T3 Code is not connected to a machine that supports this.")));
    return;
  }
  const scratch = await runAtomCommand(
    appAtomRegistry,
    projectEnvironment.openScratch,
    { environmentId, input: {} },
    { reportFailure: false },
  );
  if (scratch._tag === "Failure") {
    if (!isAtomCommandInterrupted(scratch)) {
      fail(
        errorText(
          squashAtomCommandFailure(scratch),
          mNow(msg("This machine cannot start threads without a project.")),
        ),
      );
    }
    return;
  }

  let playbook: string | undefined;
  if (topic === "triage") {
    const prepared = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.prepareTriage,
      { environmentId, input: { client: nitroClientMetadata() } },
      { reportFailure: false },
    );
    if (prepared._tag === "Failure") {
      if (!isAtomCommandInterrupted(prepared)) {
        fail(
          errorText(
            squashAtomCommandFailure(prepared),
            mNow(msg("The server could not prepare it.")),
          ),
        );
      }
      return;
    }

    playbook = prepared.value.prompt;
  }
  beginNewChat();
  selectNewChatProject(environmentId, scratch.value.id);
  const draft = appAtomRegistry.get(newChatDraftAtom);
  if (draft !== null) {
    if (playbook === undefined) updateNewChat({ ask: true });
    else setComposerDraftText(`${environmentId}:${draft.threadId}`, triageDraftPrompt(playbook));
  }
  openNewChatWithDraft();
}
