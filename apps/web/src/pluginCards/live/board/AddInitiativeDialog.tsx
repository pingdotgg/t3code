import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, EnvironmentMachineKind } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { Atom } from "effect/reactivity";
import { useState } from "react";

import type { CommandPaletteActionItem } from "~/components/CommandPalette.logic";
import { CommandPaletteContent } from "~/components/CommandPaletteContent";
import { CommandPaletteResults } from "~/components/CommandPaletteResults";
import { EnvironmentMachineIcon } from "~/components/EnvironmentMachineIcon";
import { CommandDialog, CommandDialogPopup } from "~/components/ui/command";
import { runsAtoms } from "~/rpc/runs";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { formatRelativeTimeLabel } from "~/timestampFormat";

import type { BoardLaneCard } from "./boardList.logic";

const addableEnvironmentsAtom = Atom.family((key: string) => {
  const environmentIds: ReadonlyArray<EnvironmentId> = JSON.parse(key);
  return Atom.make(
    (get): ReadonlySet<EnvironmentId> =>
      new Set(
        environmentIds.filter(
          (environmentId) =>
            get(runsAtoms.moveBoardInitiative.permissionAtom(environmentId)) === true,
        ),
      ),
  );
});

function matchesQuery(card: BoardLaneCard, query: string): boolean {
  const needle = query.trim().toLowerCase();
  return (
    needle === "" ||
    [card.title, card.slug, card.environmentLabel].some((text) =>
      text.toLowerCase().includes(needle),
    )
  );
}

export function AddInitiativeDialog({
  open,
  onOpenChange,
  initiatives,
  writableEnvironmentIds,
  machines,
  nowMs,
  onAdd,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** Open initiatives that are not on the board, newest activity first. */
  readonly initiatives: ReadonlyArray<BoardLaneCard>;
  /** Connected environments whose placements can be written. */
  readonly writableEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly machines: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  readonly nowMs: number;
  readonly onAdd: (card: BoardLaneCard) => void;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const [highlightedItemValue, setHighlightedItemValue] = useState<string | null>(null);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const addable = useAtomValue(addableEnvironmentsAtom(JSON.stringify(writableEnvironmentIds)));

  const items: CommandPaletteActionItem[] = initiatives
    .filter((card) => matchesQuery(card, query))
    .map((card) => ({
      kind: "action",
      value: `add-initiative:${card.environmentId}:${card.slug}`,
      searchTerms: [card.title, card.slug, card.environmentLabel],
      title: card.title,
      description:
        card.total === 0
          ? gt("{machine} · No parts yet", { machine: card.environmentLabel })
          : gt("{machine} · {merged} of {total} merged", {
              machine: card.environmentLabel,
              merged: card.merged,
              total: card.total,
            }),
      ...(card.activityAt === null
        ? {}
        : {
            timestamp: formatRelativeTimeLabel(new Date(card.activityAt).toISOString(), nowMs),
          }),
      icon: (
        <EnvironmentMachineIcon
          kind={machines.get(card.environmentId) ?? "server"}
          aria-hidden
          className="size-4 text-muted-foreground"
        />
      ),
      disabled: !addable.has(card.environmentId),
      run: async () => onAdd(card),
    }));

  const close = () => {
    onOpenChange(false);
    setQuery("");
    setHighlightedItemValue(null);
  };

  return (
    <CommandDialog
      open={open}
      onOpenChange={(next) => {
        if (next) onOpenChange(true);
        else close();
      }}
    >
      {open ? (
        <CommandDialogPopup
          aria-label={gt("Add initiative")}
          className="overflow-hidden"
          onBackdropPointerDown={close}
        >
          <CommandPaletteContent
            aria-label={gt("Add initiative")}
            autoHighlight="always"
            escapeLabel={gt("Close")}
            footerActionLabel={gt("Add to Next")}
            inputProps={{ placeholder: gt("Add an open initiative to the board…") }}
            mode="none"
            onItemHighlighted={(value) => {
              setHighlightedItemValue(typeof value === "string" ? value : null);
            }}
            onValueChange={(value) => {
              setHighlightedItemValue(null);
              setQuery(value);
            }}
            value={query}
          >
            <CommandPaletteResults
              groups={
                items.length > 0
                  ? [
                      {
                        value: "off-board-initiatives",
                        label: gt("Open, not on the board"),
                        items,
                      },
                    ]
                  : []
              }
              highlightedItemValue={highlightedItemValue}
              isActionsOnly={false}
              keybindings={keybindings}
              onExecuteItem={(item) => {
                if (item.kind !== "action") return;
                close();
                void item.run();
              }}
              emptyStateMessage={
                query.trim() === ""
                  ? gt("Every open initiative is already on the board.")
                  : gt("No open initiative matches.")
              }
            />
          </CommandPaletteContent>
        </CommandDialogPopup>
      ) : null}
    </CommandDialog>
  );
}
