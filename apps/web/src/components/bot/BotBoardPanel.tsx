import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import type { ComponentProps } from "react";

import { ThreadDetailsCard } from "../chat/ThreadDetailsCard";
import { ThreadDetailsSection } from "../chat/ThreadDetailsSection";
import { BotNotes } from "./BotNotes";
import { BotRoutines, useBotRoutines } from "./BotRoutines";
import { BotTools, useBotTools } from "./BotTools";

/** A Bot's page panel: its instructions and notes, routines and tools. Its workers are sessions in the sidebar. */
export function BotBoardPanel(
  props: Pick<ComponentProps<typeof ThreadDetailsCard>, "anchor" | "handle"> & {
    threadRef: ScopedThreadRef;
  },
) {
  const gt = useGT();
  const routines = useBotRoutines(props.threadRef);
  const tools = useBotTools(props.threadRef);
  return (
    <ThreadDetailsCard
      threadRef={props.threadRef}
      anchor={props.anchor}
      handle={props.handle}
      contentKey="bot-board"
    >
      {() => (
        <>
          <ThreadDetailsSection headingId="bot-board-notes" title={gt`Instructions & notes`}>
            <BotNotes threadRef={props.threadRef} />
          </ThreadDetailsSection>
          {routines.length === 0 ? null : (
            <ThreadDetailsSection headingId="bot-board-routines" title={gt`Routines`}>
              <BotRoutines threadRef={props.threadRef} routines={routines} />
            </ThreadDetailsSection>
          )}
          {tools === null || tools.mcpServers.length + tools.skills.length === 0 ? null : (
            <ThreadDetailsSection headingId="bot-board-tools" title={gt`Tools`}>
              <BotTools threadRef={props.threadRef} tools={tools} />
            </ThreadDetailsSection>
          )}
        </>
      )}
    </ThreadDetailsCard>
  );
}
