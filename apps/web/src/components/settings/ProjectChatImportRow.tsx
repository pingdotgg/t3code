import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { part, plural, T, useGT } from "gt-react";
import { useState } from "react";

import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";
import { agentSessionImport, agentSessionScan } from "../../state/agentSessions";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { SettingsRow } from "./settingsLayout";

export function ProjectChatImportRow({
  members,
  disabled,
}: {
  members: ReadonlyArray<SidebarProjectGroupMember>;
  disabled: boolean;
}) {
  const gt = useGT();
  const rescan = useAtomQueryRunner(agentSessionScan, { refresh: true, reportFailure: false });
  const importThreads = useAtomCommand(agentSessionImport, { reportFailure: false });
  const [isImporting, setIsImporting] = useState(false);

  const importChats = async () => {
    setIsImporting(true);
    let imported = 0;
    let skipped = 0;
    let failed = false;
    for (const environmentId of new Set(members.map((member) => member.environmentId))) {
      // The server imports from its last scan, which can predate the newest chats.
      const scan = await rescan({ environmentId, input: {} });
      if (scan._tag === "Failure") {
        if (!isAtomCommandInterrupted(scan)) failed = true;
        continue;
      }
      // The scan lists a linked worktree's chats under its main checkout, but either project
      // can import them. Listed checkouts go first; the others then only skip repeats.
      const listed = new Set(scan.value.candidates.map((candidate) => candidate.projectId));
      const checkouts = members
        .filter((member) => member.environmentId === environmentId)
        .toSorted((a, b) => Number(listed.has(b.id)) - Number(listed.has(a.id)));
      const hasListed = checkouts.some((member) => listed.has(member.id));
      for (const { id: projectId } of checkouts) {
        const result = await importThreads({ environmentId, input: { projectId } });
        if (result._tag === "Success") {
          imported += result.value.importedCount;
          if (!hasListed || listed.has(projectId)) skipped += result.value.skippedCount;
        } else if (!isAtomCommandInterrupted(result)) {
          failed = true;
        }
      }
    }
    setIsImporting(false);

    if (failed) {
      toastManager.add({ type: "warning", title: gt`Could not import thread history.` });
    }
    if (skipped > 0) {
      toastManager.add({
        type: "warning",
        title: gt`${plural(
          { count: skipped },
          {
            one: part`${{ count: skipped }} thread could not be imported.`,
            other: part`${{ count: skipped }} threads could not be imported.`,
          },
        )}`,
      });
    }
    if (imported > 0) {
      toastManager.add({
        type: "success",
        title: gt`${plural(
          { count: imported },
          {
            one: part`Imported ${{ count: imported }} thread`,
            other: part`Imported ${{ count: imported }} threads`,
          },
        )}`,
      });
    } else if (!failed && skipped === 0) {
      toastManager.add({ type: "success", title: gt`No new chats to import` });
    }
  };

  return (
    <SettingsRow
      title={gt`Chat history`}
      description={gt`Import this project's ${{ claude: "Claude Code" }}, ${{ codex: "Codex" }} and ${{ pi: "Pi" }} chats from the last 30 days.`}
      control={
        <Button
          size="sm"
          variant="outline"
          disabled={disabled || isImporting}
          onClick={() => void importChats()}
        >
          <T>Import chat history</T>
        </Button>
      }
    />
  );
}
