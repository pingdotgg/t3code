import { T, useGT } from "gt-react";
import { HistoryIcon, Redo2Icon, Undo2Icon } from "lucide-react";

import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { kanbanHistory, type KanbanHistoryEntry, useKanbanHistory } from "./kanbanHistory";

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "short", timeStyle: "short" });

function EntryLabel(props: { entry: KanbanHistoryEntry }) {
  const gt = useGT();
  const { entry } = props;
  switch (entry.kind) {
    case "initial":
      return gt`Board as first recorded`;
    case "ai":
      return gt`AI: ${{ detail: entry.detail ?? "" }}`;
    case "restore":
      return gt`Restored the board of ${{ date: dateFormat.format(new Date(entry.detail ?? entry.at)) }}`;
    case "change":
      return gt`Board changed`;
  }
}

/** Undo, Redo, and the dated states of the last 30 days, in the board's header. */
export function KanbanHistoryControls() {
  const gt = useGT();
  const entries = useKanbanHistory((state) => state.entries);
  const cursor = useKanbanHistory((state) => state.cursor);
  return (
    <>
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label={gt`Undo`}
        disabled={cursor <= 0}
        onClick={kanbanHistory.undo}
      >
        <Undo2Icon />
      </Button>
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label={gt`Redo`}
        disabled={cursor >= entries.length - 1}
        onClick={kanbanHistory.redo}
      >
        <Redo2Icon />
      </Button>
      <Menu>
        <MenuTrigger render={<Button size="sm" variant="ghost" disabled={entries.length === 0} />}>
          <HistoryIcon />
          <T>History</T>
        </MenuTrigger>
        <MenuPopup align="end" className="max-h-96 max-w-96">
          {entries
            .map((entry, index) => ({ entry, index }))
            .toReversed()
            .map(({ entry, index }) => (
              <MenuItem
                key={entry.id}
                disabled={index === cursor}
                onClick={() => kanbanHistory.restore(entry.id)}
              >
                <span className="flex min-w-0 flex-col">
                  <span className="truncate">
                    <EntryLabel entry={entry} />
                  </span>
                  <span className="text-muted-foreground text-xs">
                    {dateFormat.format(new Date(entry.at))}
                    {index === cursor ? ` · ${gt`current`}` : ""}
                  </span>
                </span>
              </MenuItem>
            ))}
        </MenuPopup>
      </Menu>
    </>
  );
}
