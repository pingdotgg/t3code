import {
  createBotSupervisionUpdates,
  isThreadSupervisedByBot,
  type BotSupervisionUpdateResult,
} from "@t3tools/client-runtime/bot";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  AuthSettingsWriteScope,
  effectiveBotName,
  type EnvironmentId,
  type ServerSettings,
  type ThreadId,
} from "@t3tools/contracts";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { readEnvironmentServerSettings } from "../state/entities";
import { serverEnvironment } from "../state/server";
import { readEnvironmentScope } from "../state/session";

const defaultUpdates = createBotSupervisionUpdates({
  readSettings: readEnvironmentServerSettings,
  update: (
    environmentId: EnvironmentId,
    patch: Pick<ServerSettings, "botExcludedThreadIds" | "botWatchedThreadIds">,
  ): Promise<BotSupervisionUpdateResult> =>
    runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateSettings,
      { environmentId, input: { patch } },
      { reportFailure: false, reportDefect: false },
    ),
});

export const updateBotSupervision = defaultUpdates.update;

interface AppliedDraftBotSupervision {
  readonly result: BotSupervisionUpdateResult;
  readonly botName: string;
}

export interface DraftBotSupervisionDeps {
  readonly readSettings: (environmentId: EnvironmentId) => ServerSettings | null;
  readonly readScope: (environmentId: EnvironmentId) => boolean;
  readonly update: typeof updateBotSupervision;
}

const defaultDraftDeps: DraftBotSupervisionDeps = {
  readSettings: readEnvironmentServerSettings,
  readScope: (environmentId) => readEnvironmentScope(environmentId, AuthSettingsWriteScope),
  update: updateBotSupervision,
};

/**
 * Applies a new thread's explicit supervision override after the thread exists. Returns `null`
 * when there is nothing to do, so the default (inherit the environment setting) costs no RPC.
 */
export async function applyDraftBotSupervision(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  desiredSupervised: boolean | undefined,
  deps: DraftBotSupervisionDeps = defaultDraftDeps,
): Promise<AppliedDraftBotSupervision | null> {
  if (desiredSupervised === undefined) return null;
  const envSettings = deps.readSettings(environmentId);
  if (envSettings === null || !envSettings.botEnabled || !deps.readScope(environmentId)) {
    return null;
  }
  if (isThreadSupervisedByBot(threadId, envSettings) === desiredSupervised) return null;
  const result = await deps.update(environmentId, threadId, desiredSupervised ? "resume" : "pause");
  return result === null ? null : { result, botName: effectiveBotName(envSettings.botName) };
}
