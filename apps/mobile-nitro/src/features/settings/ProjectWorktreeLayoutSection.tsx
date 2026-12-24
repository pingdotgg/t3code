import { useAtomValue } from "@effect/atom-react";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  type LayoutCommandRow,
  layoutCommandRows,
  WORKTREE_LAYOUT_COMMAND_LABELS,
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
import { alert, showAlert } from "../../ui/uikit.ts";
import { showReason } from "./ProblemRow.tsx";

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
  // A failed first read is not a project without commands.
  const failedIndex = layouts.findIndex(
    (layout) => layout?._tag === "Failure" && AsyncResult.getOrElse(layout, () => null) === null,
  );
  const failed = layouts[failedIndex];
  // Most projects declare none, and then there is nothing to show.
  if (rows.length === 0 && failed?._tag !== "Failure") return null;

  const denialOf = (checkout: EnvironmentProject) =>
    managedCapabilityDenial(
      serverConfigs.get(checkout.environmentId)?.managedPolicy,
      "worktreeLayoutCommands",
      m,
    );
  const labelOf = (checkout: EnvironmentProject) =>
    props.labelOf(checkout) ?? m(msg("Environment"));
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
    const allowed =
      row.checkouts.every((checkout) => approvers.has(checkout.environmentId)) &&
      (row.approved || row.checkouts.every((checkout) => denialOf(checkout) === undefined));
    const choice = await showAlert(
      m(WORKTREE_LAYOUT_COMMAND_TITLES[row.kind]),
      [
        m(WORKTREE_LAYOUT_COMMAND_LABELS[row.kind]),
        ...(members.length > 1 ? [row.checkouts.map(labelOf).join(", ")] : []),
        row.command,
      ].join("\n\n"),
      [
        { title: m(msg("Close")), style: "cancel" },
        ...(allowed
          ? [
              row.approved
                ? { title: m(msg("Revoke")), style: "destructive" as const }
                : { title: m(msg("Approve")) },
            ]
          : []),
      ],
    );
    if (choice === 1) await save(row, !row.approved);
  };

  return (
    <GroupedSection
      title={m(msg("Worktree layout"))}
      footer={
        denial ??
        (locked
          ? m(
              msg(
                "This connection cannot approve commands. Use a client that can use the terminal.",
              ),
            )
          : m(
              msg(
                "Commands from t3.json that set up worktree threads. They run with your permissions, and only once you approve their exact text.",
              ),
            ))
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
          title={m(msg("Could not load the worktree layout commands"))}
          tint={theme.danger}
          chevron
          onPress={() =>
            void showReason(
              m(msg("Could not load the worktree layout commands")),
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
