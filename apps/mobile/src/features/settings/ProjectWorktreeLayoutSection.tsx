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
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthTerminalOperateScope } from "@t3tools/contracts/auth";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { ListRow } from "../../components/ui/ListRow";
import { appAtomRegistry } from "../../state/atom-registry";
import { useServerConfigs } from "../../state/entities";
import { filesystemEnvironment, projectDisk } from "../../state/filesystem";
import { formatEnvironmentQueryError } from "../../state/query";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useReasonAlert } from "./components/ProblemRow";
import { SettingsSection } from "./components/SettingsSection";
import type { useSelectedProject } from "./useSelectedProject";

/** The worktree commands a project's `t3.json` declares, and whether they may run. */
export function ProjectWorktreeLayoutSection({
  project,
}: {
  readonly project: NonNullable<ReturnType<typeof useSelectedProject>>;
}) {
  const gt = useGT();
  const m = useMessages();
  const showReason = useReasonAlert();
  const { members } = project;
  const serverConfigs = useServerConfigs();
  const approvers = useEnvironmentsWithScope(members, AuthTerminalOperateScope);
  const layouts = useAtomValue(projectDisk.layoutsOf(members));
  const approve = useAtomCommand(filesystemEnvironment.approveLayoutCommands, {
    reportFailure: false,
  });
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
    project.targets.find((target) => target.environmentId === checkout.environmentId)?.label ??
    gt`Environment`;
  const denial = members.map(denialOf).find((reason) => reason !== undefined);
  const locked = members.some((member) => !approvers.has(member.environmentId));

  const save = async (row: LayoutCommandRow<EnvironmentProject>, approved: boolean) => {
    setSavingKey(row.key);
    for (const checkout of row.checkouts) {
      const result = await approve({
        environmentId: checkout.environmentId,
        input: {
          projectId: checkout.id,
          // The text on screen, so a file that changed since is not approved unseen.
          approvals: [{ kind: row.kind, command: approved ? row.command : null }],
        },
      });
      appAtomRegistry.refresh(projectDisk.layout(checkout));
      if (result._tag === "Failure") {
        Dialog.alert(
          approved ? gt`Could not approve the command` : gt`Could not revoke the approval`,
          isAtomCommandInterrupted(result)
            ? gt`The connection dropped before this finished.`
            : (errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`),
        );
        break;
      }
    }
    setSavingKey(null);
  };

  const show = (row: LayoutCommandRow<EnvironmentProject>) => {
    const allowed =
      row.checkouts.every((checkout) => approvers.has(checkout.environmentId)) &&
      (row.approved || row.checkouts.every((checkout) => denialOf(checkout) === undefined));
    Dialog.alert(
      m(WORKTREE_LAYOUT_COMMAND_TITLES[row.kind]),
      [
        m(WORKTREE_LAYOUT_COMMAND_LABELS[row.kind]),
        ...(members.length > 1 ? [row.checkouts.map(labelOf).join(", ")] : []),
        row.command,
      ].join("\n\n"),
      [
        { text: gt`Close`, style: "cancel" },
        ...(allowed
          ? [
              row.approved
                ? {
                    text: gt`Revoke`,
                    style: "destructive" as const,
                    onPress: () => void save(row, false),
                  }
                : { text: gt`Approve`, onPress: () => void save(row, true) },
            ]
          : []),
      ],
    );
  };

  return (
    <SettingsSection
      title={gt`Worktree layout`}
      footer={
        denial ??
        (locked
          ? gt`This connection cannot approve commands. Use a client that can use the terminal.`
          : gt`Commands from t3.json that set up worktree threads. They run with your permissions, and only once you approve their exact text.`)
      }
    >
      {rows.map((row) => (
        <ListRow
          key={row.key}
          icon="terminal"
          label={m(WORKTREE_LAYOUT_COMMAND_TITLES[row.kind])}
          detail={
            savingKey === row.key
              ? gt`Saving…`
              : row.checkouts.some((checkout) => denialOf(checkout) !== undefined)
                ? gt`Off`
                : row.approved
                  ? gt`Approved`
                  : gt`Needs approval`
          }
          {...(row.everywhere ? {} : { description: row.checkouts.map(labelOf).join(", ") })}
          oneLine
          disabled={savingKey !== null}
          onPress={() => show(row)}
        />
      ))}
      {failed?._tag === "Failure" ? (
        <ListRow
          label={gt`Could not load the worktree layout commands`}
          tone="danger"
          oneLine
          onPress={() =>
            showReason(
              gt`Could not load the worktree layout commands`,
              formatEnvironmentQueryError(failed.cause, m),
              () => {
                const checkout = members[failedIndex];
                if (checkout) appAtomRegistry.refresh(projectDisk.layout(checkout));
              },
            )
          }
        />
      ) : null}
    </SettingsSection>
  );
}
