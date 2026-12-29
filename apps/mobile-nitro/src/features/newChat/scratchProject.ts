import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";

import { m } from "../../i18n/messages.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { alert } from "../../ui/uikit.ts";

/** Opens the machine's folder for threads without a project, creating it the first time. */
export const openScratchProject = (environmentId: EnvironmentId, signal: AbortSignal) =>
  runAtomCommand(
    appAtomRegistry,
    projectEnvironment.openScratch,
    { environmentId, input: {} },
    { reportFailure: false, signal },
  );

export function reportScratchFailure(
  result: Extract<AtomCommandResult<unknown, unknown>, { readonly _tag: "Failure" }>,
): void {
  if (isAtomCommandInterrupted(result)) return;
  alert(
    m(msg("Could not start without a project")),
    errorDisplayMessage(squashAtomCommandFailure(result), m) ??
      m(msg("The folder for threads without a project could not be created.")),
  );
}
