import {
  type AuthEnvironmentScope,
  AuthFilesystemReadScope,
  AuthTerminalOperateScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { WorktreeLayoutCommand } from "@t3tools/contracts/workspaceFolders";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource, msg, type M } from "gt-i18n";

import { managedCapabilityDenial } from "./contractLabels.ts";
import type { createFilesystemEnvironmentAtoms } from "./state/filesystem.ts";
import { runAtomCommand, squashAtomCommandFailure } from "./state/runtime.ts";

export type WorktreeLayoutApprovalOutcome =
  /** Nothing is left to ask here; the server decides. */
  | { readonly status: "proceed" }
  | { readonly status: "cancelled" }
  | { readonly status: "blocked"; readonly message: string };

/**
 * Before a worktree thread starts: when the project's layout commands are not approved as
 * written, `ask` shows them, and a yes is recorded. The server refuses unapproved commands either
 * way, so a read that fails here lets the send go on to that answer.
 */
export async function ensureLayoutCommandsApproved<R, E>(
  input: {
    readonly registry: AtomRegistry.AtomRegistry;
    readonly filesystem: Pick<
      ReturnType<typeof createFilesystemEnvironmentAtoms<R, E>>,
      "readLayoutCommands" | "approveLayoutCommands"
    >;
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly hasScope: (environmentId: EnvironmentId, scope: AuthEnvironmentScope) => boolean;
    readonly readManagedPolicy: () => ServerConfig["managedPolicy"];
    /** Shows the exact text that will be approved. */
    readonly ask: (commands: ReadonlyArray<WorktreeLayoutCommand>) => Promise<boolean>;
  },
  resolve: M = mSource,
): Promise<WorktreeLayoutApprovalOutcome> {
  const { environmentId, filesystem, projectId, registry } = input;
  if (!input.hasScope(environmentId, AuthFilesystemReadScope)) return { status: "proceed" };
  const read = await runAtomCommand(
    registry,
    filesystem.readLayoutCommands,
    { environmentId, input: { projectId } },
    { reportFailure: false, reportDefect: false },
  );
  if (read._tag !== "Success") return { status: "proceed" };
  const commands = read.value.commands.filter((command) => !command.approved);
  if (commands.length === 0) return { status: "proceed" };
  // An approval would change nothing; the server's refusal names the policy.
  const denial = managedCapabilityDenial(
    input.readManagedPolicy(),
    "worktreeLayoutCommands",
    resolve,
  );
  if (denial !== undefined) return { status: "proceed" };
  if (!input.hasScope(environmentId, AuthTerminalOperateScope)) {
    return {
      status: "blocked",
      message: resolve(
        msg(
          "This project sets up worktrees with its own command, which nobody has approved as it is written now. This connection cannot approve it: approve it from a client that can use the terminal.",
        ),
      ),
    };
  }
  if (!(await input.ask(commands))) return { status: "cancelled" };
  const approved = await runAtomCommand(
    registry,
    filesystem.approveLayoutCommands,
    {
      environmentId,
      input: {
        projectId,
        approvals: commands.map(({ kind, command }) => ({ kind, command })),
      },
    },
    { reportFailure: false },
  );
  if (approved._tag !== "Success") {
    const error = squashAtomCommandFailure(approved);
    return {
      status: "blocked",
      message:
        error instanceof Error
          ? error.message
          : resolve(msg("Could not approve the worktree layout command.")),
    };
  }
  return { status: "proceed" };
}
