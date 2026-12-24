import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { ProjectTrackedFolder } from "@t3tools/contracts/project";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { appAtomRegistry } from "../../state/atom-registry";
import { projectDisk } from "../../state/filesystem";
import { projectEnvironment } from "../../state/projects";
import { useAtomCommand } from "../../state/use-atom-command";

type Copy = {
  readonly checkout: Pick<EnvironmentProject, "environmentId" | "id">;
  readonly folder: ProjectTrackedFolder;
};

/**
 * Adds a folder to checkouts or takes it out. Only the one folder is sent: the server applies it to
 * its own list, which another client may have changed since this one was read.
 */
export function useProjectFolderChange() {
  const gt = useGT();
  const m = useMessages();
  const updateProject = useAtomCommand(projectEnvironment.update, { reportFailure: false });
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);

  /** Resolves the error to show, or null once saved. */
  const write = async (copies: ReadonlyArray<Copy>, kind: "add" | "remove") => {
    if (savingRef.current) return gt`Another change is still being saved. Try again.`;
    savingRef.current = true;
    setSaving(true);
    let error: string | null = null;
    for (const { checkout, folder } of copies) {
      const result = await updateProject({
        environmentId: checkout.environmentId,
        input: {
          projectId: checkout.id,
          ...(kind === "add"
            ? { trackFolders: [{ path: folder.path, name: folder.name }] }
            : { untrackFolders: [folder.path] }),
        },
      });
      if (result._tag === "Failure") {
        error = isAtomCommandInterrupted(result)
          ? gt`The connection dropped before this finished.`
          : (errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`);
        break;
      }
      appAtomRegistry.refresh(projectDisk.folders(checkout));
    }
    savingRef.current = false;
    setSaving(false);
    return error;
  };
  return {
    saving,
    write,
    /** Like `write`, for a row: a failure shows as an alert. */
    change: async (copies: ReadonlyArray<Copy>, kind: "add" | "remove") => {
      const error = await write(copies, kind);
      if (error !== null) Dialog.alert(gt`Failed to update repositories`, error);
    },
  };
}
