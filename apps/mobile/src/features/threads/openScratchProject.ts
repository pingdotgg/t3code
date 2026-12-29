import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { getMessages, msg } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { appAtomRegistry } from "../../state/atom-registry";
import { projectEnvironment } from "../../state/projects";

/**
 * The project that holds an environment's threads without a project. Returns null after telling the
 * user why it could not open, and silently once `isCurrent` says they left.
 */
export async function openScratchProject(
  environmentId: EnvironmentId,
  isCurrent: () => boolean = () => true,
): Promise<EnvironmentProject | null> {
  const result = await runAtomCommand(
    appAtomRegistry,
    projectEnvironment.openScratch,
    { environmentId, input: {} },
    { reportFailure: false },
  );
  if (!isCurrent()) return null;
  if (result._tag === "Success") return result.value;
  if (!isAtomCommandInterrupted(result)) {
    const m = await getMessages();
    if (!isCurrent()) return null;
    Dialog.alert(
      m(msg("Could not start without a project")),
      errorDisplayMessage(squashAtomCommandFailure(result), m) ??
        m(msg("The folder for threads without a project could not be created.")),
    );
  }
  return null;
}

export async function alertNoScratchEnvironment(): Promise<void> {
  const m = await getMessages();
  Dialog.alert(
    m(msg("Could not start without a project")),
    m(msg("No connected environment offers threads without a project.")),
  );
}
