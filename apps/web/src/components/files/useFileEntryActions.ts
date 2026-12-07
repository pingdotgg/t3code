import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthFilesystemWriteScope,
  type EnvironmentId,
  ProjectWriteFileError,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { msg, useMessages } from "gt-react";

import { toastManager } from "~/components/ui/toast";
import { projectEnvironment } from "~/state/projects";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

export type FileEntryKind = "file" | "directory";

export interface CreateFileEntryInput {
  readonly cwd: string;
  readonly relativePath: string;
  readonly kind: FileEntryKind;
}

export interface DeleteFileEntryInput {
  readonly cwd: string;
  readonly relativePath: string;
  readonly permanent: boolean;
}

export interface FileEntryActions {
  readonly canManage: boolean;
  readonly canTrash: boolean;
  createEntry: (input: CreateFileEntryInput) => Promise<CreateEntryOutcome>;
  deleteEntry: (input: DeleteFileEntryInput) => Promise<boolean>;
}

export type CreateEntryOutcome = "created" | "exists" | "failed";

const isProjectWriteFileError = Schema.is(ProjectWriteFileError);

/** File-panel mutations with the panel's toasts; false means the tree must not move. */
export function useFileEntryActions(environmentId: EnvironmentId): FileEntryActions {
  const resolve = useMessages();
  const canWrite = useEnvironmentScope(environmentId, AuthFilesystemWriteScope);
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const writeFile = useAtomCommand(projectEnvironment.writeFile, {
    reportFailure: false,
    reportDefect: false,
  });
  const createDirectory = useAtomCommand(projectEnvironment.createDirectory, {
    reportFailure: false,
    reportDefect: false,
  });
  const deleteEntryCommand = useAtomCommand(projectEnvironment.deleteEntry, {
    reportFailure: false,
    reportDefect: false,
  });

  const reportFailure = <A, E>(title: string, result: AtomCommandResult<A, E>) => {
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const reason = thrownErrorMessage(squashAtomCommandFailure(result), resolve);
    toastManager.add({
      type: "error",
      title,
      description: reason ?? resolve(msg("Please try again.")),
    });
  };

  return {
    canManage: canWrite && serverConfig?.fileManagement === true,
    canTrash: serverConfig?.canTrash === true,
    async createEntry(input) {
      if (!canWrite) return "failed";
      if (input.kind === "file") {
        const result = await writeFile({
          environmentId,
          input: {
            cwd: input.cwd,
            relativePath: input.relativePath,
            contents: "",
            failIfExists: true,
          },
        });
        if (result._tag === "Success") return "created";
        const error = squashAtomCommandFailure(result);
        if (isProjectWriteFileError(error) && error.failure === "already_exists") {
          return "exists";
        }
        reportFailure(resolve(msg("Could not create file")), result);
        return "failed";
      }
      const result = await createDirectory({
        environmentId,
        input: { cwd: input.cwd, relativePath: input.relativePath },
      });
      if (result._tag === "Success") return "created";
      reportFailure(resolve(msg("Could not create folder")), result);
      return "failed";
    },
    async deleteEntry(input) {
      if (!canWrite) return false;
      const result = await deleteEntryCommand({
        environmentId,
        input: {
          cwd: input.cwd,
          relativePath: input.relativePath,
          permanent: input.permanent,
        },
      });
      if (result._tag === "Success") return true;
      reportFailure(resolve(msg("Could not delete")), result);
      return false;
    },
  };
}
