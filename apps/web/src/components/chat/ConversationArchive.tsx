import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";
import { projectEnvironment } from "../../state/projects";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import type { useProjectRoom } from "./projectRooms";

export type ArchiveTarget = { environmentId: EnvironmentId; projectId: ProjectId };
type Room = ReturnType<typeof useProjectRoom>;
export function ConversationArchive({ target, room }: { target: ArchiveTarget; room: Room }) {
  const gt = useGT();
  const { environmentId, projectId } = target;
  const allowed = useAtomValue(projectEnvironment.saveConversation.permissionAtom(environmentId));
  const load = useAtomCommand(projectEnvironment.loadConversation);
  const save = useAtomCommand(projectEnvironment.saveConversation);
  const clear = useAtomCommand(projectEnvironment.clearConversation);
  const [busy, setBusy] = useState(false);
  const [different, setDifferent] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const connection = room.connection;
  const roomId = room.people[0]?.deviceKey.slice(0, 32);
  if (!allowed || !connection || !roomId) return null;
  async function enable() {
    if (!roomId || !connection) return;
    setBusy(true);
    try {
      const result = await load({ environmentId, input: { projectId } });
      if (result._tag === "Failure") return;
      if (result.value.roomId && result.value.roomId !== roomId) {
        setDifferent(true);
        return;
      }
      connection.restore(
        result.value.posts,
        async (posts) =>
          (await save({ environmentId, input: { projectId, roomId, posts } }))._tag === "Success",
      );
    } finally {
      setBusy(false);
    }
  }
  async function erase() {
    setBusy(true);
    connection?.stopArchive();
    try {
      const result = await clear({ environmentId, input: { projectId } });
      if (result._tag === "Success") {
        setConfirm(false);
        setDifferent(false);
      }
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="flex flex-wrap items-center gap-1 text-muted-foreground">
      {different && <p>{gt`Saved history belongs to a different host.`}</p>}
      {room.archive === "error" && <p role="alert">{gt`History could not be saved.`}</p>}
      {room.archive === "off" && !different && (
        <Button
          size="compact"
          variant="outline"
          disabled={busy}
          onClick={() => void enable()}
        >{gt`Load and save history on this server`}</Button>
      )}
      {room.archive !== "off" && (
        <Button
          size="compact"
          variant="ghost"
          disabled={busy}
          onClick={() => connection.stopArchive()}
        >{gt`Stop saving`}</Button>
      )}
      <Button
        size="compact"
        variant="ghost"
        disabled={busy}
        onClick={() => (confirm ? void erase() : setConfirm(true))}
      >
        {confirm ? gt`Confirm deletion` : gt`Delete saved history`}
      </Button>
      {confirm && (
        <Button
          size="compact"
          variant="ghost"
          onClick={() => setConfirm(false)}
        >{gt`Cancel`}</Button>
      )}
    </div>
  );
}
