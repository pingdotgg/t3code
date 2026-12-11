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
    // A flag, not a count: checkouts can share a chat, so their skip counts would double up.
    let failed = false;
    for (const environmentId of new Set(members.map((member) => member.environmentId))) {
      // The server imports from its last scan, which can predate the newest chats.
      const scan = await rescan({ environmentId, input: {} });
      // Any failure, an interrupted one too, may have left chats unimported or partly imported.
      if (scan._tag === "Failure") {
        failed = true;
        continue;
      }
      // The scan lists a linked worktree's chats under its main checkout; importing listed
      // checkouts first puts new shared chats there.
      const listed = new Set(scan.value.candidates.map((candidate) => candidate.projectId));
      const checkouts = members
        .filter((member) => member.environmentId === environmentId)
        .toSorted((a, b) => Number(listed.has(b.id)) - Number(listed.has(a.id)));
      // Only the checkout that owns a deleted chat can bring it back, so one that ran earlier
      // skips it. Ask checkouts that skipped once more after the others have run.
      let pending = checkouts.map((member) => member.id);
      for (let pass = 0; pass < (checkouts.length > 1 ? 2 : 1) && pending.length > 0; pass++) {
        const skipped = [];
        for (const projectId of pending) {
          const result = await importThreads({ environmentId, input: { projectId } });
          if (result._tag === "Failure") {
            failed = true;
            continue;
          }
          imported += result.value.importedCount;
          if (result.value.skippedCount > 0) skipped.push(projectId);
        }
        pending = skipped;
      }
      if (pending.length > 0) failed = true;
    }
    setIsImporting(false);

    if (imported > 0) {
      toastManager.add({
        type: failed ? "warning" : "success",
        title: failed
          ? gt`${plural(
              { count: imported },
              {
                one: part`Imported ${{ count: imported }} thread. Some thread history could not be imported.`,
                other: part`Imported ${{ count: imported }} threads. Some thread history could not be imported.`,
              },
            )}`
          : gt`${plural(
              { count: imported },
              {
                one: part`Imported ${{ count: imported }} thread`,
                other: part`Imported ${{ count: imported }} threads`,
              },
            )}`,
      });
    } else if (failed) {
      toastManager.add({ type: "warning", title: gt`Could not import thread history.` });
    } else {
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
