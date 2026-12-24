import { useAtomValue } from "@effect/atom-react";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  checkoutLabels,
  type LayoutCommandRow,
  layoutCommandRows,
  WORKTREE_LAYOUT_COMMAND_TITLES,
} from "@t3tools/client-runtime/project-folders";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthTerminalOperateScope } from "@t3tools/contracts/auth";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { filesystemEnvironment, projectDisk } from "../../state/filesystem.ts";
import { formatQueryError } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession, sessionHasScope } from "../../state/server.ts";
import { environmentServerConfigsAtom } from "../../state/threadList.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert } from "../../ui/uikit.ts";
import { showReason } from "./ProblemRow.tsx";
import { showWorktreeCommands } from "./worktreeCommandsSheet.tsx";

/** Connected environments where this session may approve commands. */
const approverEnvironmentIdsAtom = Atom.make(
  (get) =>
    new Set(
      [...get(environmentPresentations.presentationsAtom)].flatMap(([id, { connection }]) =>
        connection.phase === "connected" &&
        sessionHasScope(get(environmentSession.sessionStateAtom(id)), AuthTerminalOperateScope)
          ? [id]
          : [],
      ),
    ),
).pipe(Atom.withLabel("nitro:layout-command-approver-environments"));

/** The worktree commands a project's `t3.json` declares, and whether they may run. */
export function ProjectWorktreeLayoutSection(props: {
  readonly members: ReadonlyArray<EnvironmentProject>;
  readonly labelOf: (project: Pick<EnvironmentProject, "environmentId">) => string | null;
}) {
  const { members } = props;
  const m = useMessages();
  const theme = useTheme();
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  const approvers = useAtomValue(approverEnvironmentIdsAtom);
  const layouts = useAtomValue(projectDisk.layoutsOf(members));
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const rows = layoutCommandRows(
    members.map((checkout, index) => {
      const layout = layouts[index] ?? null;
      return {
        checkout,
        commands:
          (layout === null ? null : AsyncResult.getOrElse(layout, () => null))?.commands ?? [],
      };
    }),
  );
  // Commands from an earlier read stay listed beside the error.
  const failedIndex = layouts.findIndex((layout) => layout?._tag === "Failure");
  const failed = layouts[failedIndex];
  // Most projects declare none, and then there is nothing to show.
  if (rows.length === 0 && failed?._tag !== "Failure") return null;

  const denialOf = (checkout: EnvironmentProject) =>
    managedCapabilityDenial(
      serverConfigs.get(checkout.environmentId)?.managedPolicy,
      "worktreeLayoutCommands",
      m,
    );
  const labels = checkoutLabels(
    members,
    (checkout) => props.labelOf(checkout) ?? m(msg("Environment")),
  );
  const labelOf = (checkout: EnvironmentProject) => labels.get(checkout) ?? "";
  const denial = members.map(denialOf).find((reason) => reason !== undefined);
  const locked = members.some((member) => !approvers.has(member.environmentId));

  const save = async (row: LayoutCommandRow<EnvironmentProject>, approved: boolean) => {
    setSavingKey(row.key);
    for (const checkout of row.checkouts) {
      const result = await runAtomCommand(
        appAtomRegistry,
        filesystemEnvironment.approveLayoutCommands,
        {
          environmentId: checkout.environmentId,
          input: {
            projectId: checkout.id,
            // The text on screen, so a file that changed since is not approved unseen.
            approvals: [{ kind: row.kind, command: approved ? row.command : null }],
          },
        },
        { reportFailure: false },
      );
      appAtomRegistry.refresh(projectDisk.layout(checkout));
      if (result._tag === "Failure") {
        alert(
          approved
            ? mNow(msg("Could not approve the command"))
            : mNow(msg("Could not revoke the approval")),
          isAtomCommandInterrupted(result)
            ? mNow(msg("The connection dropped before this finished."))
            : (errorDisplayMessage(squashAtomCommandFailure(result), mNow) ??
                mNow(msg("An error occurred."))),
        );
        break;
      }
    }
    setSavingKey(null);
  };

  const show = async (row: LayoutCommandRow<EnvironmentProject>) => {
    const allowed = row.checkouts.every((checkout) => approvers.has(checkout.environmentId));
    const answer = await showWorktreeCommands({
      title: m(WORKTREE_LAYOUT_COMMAND_TITLES[row.kind]),
      intro: m(msg("Runs on the environment with your permissions, outside any agent sandbox.")),
      commands: [row],
      canApprove:
        allowed &&
        !row.approved &&
        row.checkouts.every((checkout) => denialOf(checkout) === undefined),
      canRevoke: allowed && row.anyApproved,
    });
    if (answer !== null) await save(row, answer === "approve");
  };

  return (
    <GroupedSection
      title={m(msg("Worktree layout"))}
      footer={
        denial ??
        (locked
          ? m(msg("This connection cannot approve commands."))
          : m(msg("Commands from t3.json that set up worktrees. They only run once approved.")))
      }
    >
      {rows.map((row) => (
        <GroupedRow
          key={row.key}
          icon="terminal"
          title={m(WORKTREE_LAYOUT_COMMAND_TITLES[row.kind])}
          detail={
            savingKey === row.key
              ? m(msg("Saving…"))
              : row.checkouts.some((checkout) => denialOf(checkout) !== undefined)
                ? m(msg("Off"))
                : row.approved
                  ? m(msg("Approved"))
                  : m(msg("Needs approval"))
          }
          {...(row.everywhere ? {} : { subtitle: row.checkouts.map(labelOf).join(", ") })}
          subtitleLines={1}
          chevron
          disabled={savingKey !== null}
          onPress={() => void show(row)}
        />
      ))}
      {failed?._tag === "Failure" ? (
        <GroupedRow
          key="failure"
          icon="exclamationmark.triangle"
          title={m(msg("Could not load the commands"))}
          tint={theme.danger}
          chevron
          onPress={() =>
            void showReason(
              m(msg("Could not load the commands")),
              formatQueryError(failed.cause, m),
              () => {
                const checkout = members[failedIndex];
                if (checkout) appAtomRegistry.refresh(projectDisk.layout(checkout));
              },
            )
          }
        />
      ) : null}
    </GroupedSection>
  );
}
