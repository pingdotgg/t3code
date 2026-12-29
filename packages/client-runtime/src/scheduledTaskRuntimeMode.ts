import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ProviderRuntimeModeLimit } from "@t3tools/contracts/server";
import { type M, mSource, msg } from "gt-i18n";

import { providerRuntimeModeLimitMessage } from "./contractLabels.ts";

/** The folder whose settings can limit a task's permissions; null for a thread's own or none. */
export function scheduledTaskRuntimeModeCwd(
  task: { threadId: string | null; workspace: string; checkoutPath: string },
  projectRoot: string | undefined,
): string | null {
  if (task.threadId) return null;
  return (task.workspace === "existing_worktree" ? task.checkoutPath.trim() : projectRoot) || null;
}

/** Why runs cannot use the task's `mode` right now, or undefined when they can. */
export function scheduledTaskRuntimeModeNotice(
  mode: RuntimeMode,
  supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined,
  limits: ReadonlyArray<ProviderRuntimeModeLimit> | undefined,
  resolve: M = mSource,
): string | undefined {
  return !supportedRuntimeModes?.length || supportedRuntimeModes.includes(mode)
    ? providerRuntimeModeLimitMessage(limits, mode, resolve)
    : resolve(
        msg("The provider does not offer this mode right now. Until it does, runs use Supervised."),
      );
}

/** The modes the task's provider offers, plus its own `mode`, with why runs cannot use one now. */
export function scheduledTaskRuntimeModeChoices<Choice extends { readonly mode: RuntimeMode }>(
  choices: ReadonlyArray<Choice>,
  mode: RuntimeMode | undefined,
  offered: ReadonlyArray<RuntimeMode> | undefined,
  limits: ReadonlyArray<ProviderRuntimeModeLimit> | undefined,
  resolve: M = mSource,
): ReadonlyArray<Choice & { readonly notice?: string }> {
  return choices
    .filter((choice) => choice.mode === mode || !offered?.length || offered.includes(choice.mode))
    .map((choice) => {
      const notice = scheduledTaskRuntimeModeNotice(choice.mode, offered, limits, resolve);
      return notice ? { ...choice, notice } : choice;
    });
}
