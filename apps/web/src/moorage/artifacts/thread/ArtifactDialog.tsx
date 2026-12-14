/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { useAtomValue } from "@effect/atom-react";
import { useState, type ReactNode } from "react";

import type { CommandPaletteGroup } from "~/components/CommandPalette.logic";
import { CommandPaletteContent } from "~/components/CommandPaletteContent";
import { CommandPaletteResults } from "~/components/CommandPaletteResults";
import { CommandDialog, CommandDialogPopup } from "~/components/ui/command";
import { primaryServerKeybindingsAtom } from "~/state/server";

/** T3 Code's command list in a window of its own, to choose one thing from. */
export function ArtifactDialog({
  title,
  placeholder,
  action,
  empty,
  query,
  groups,
  onQuery,
  onClose,
}: {
  readonly title: string;
  readonly placeholder: string;
  readonly action: string;
  readonly empty: string;
  readonly query: string;
  readonly groups: Array<CommandPaletteGroup>;
  readonly onQuery: (query: string) => void;
  readonly onClose: () => void;
}): ReactNode {
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const [highlighted, setHighlighted] = useState<string | null>(null);
  const values = groups.flatMap((group) => group.items.map((item) => item.value));
  return (
    <CommandDialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <CommandDialogPopup
        aria-label={title}
        className="overflow-hidden"
        onBackdropPointerDown={onClose}
      >
        <CommandPaletteContent
          aria-label={title}
          autoHighlight="always"
          escapeLabel="Close"
          footerActionLabel={action}
          inputProps={{ placeholder }}
          mode="none"
          items={values}
          onItemHighlighted={(value) => setHighlighted(typeof value === "string" ? value : null)}
          onValueChange={(value) => {
            setHighlighted(null);
            onQuery(value);
          }}
          panelSize="tall-list"
          testId="artifact-dialog"
          value={query}
        >
          <CommandPaletteResults
            groups={groups}
            highlightedItemValue={
              highlighted !== null && values.includes(highlighted)
                ? highlighted
                : (values[0] ?? null)
            }
            isActionsOnly={false}
            keybindings={keybindings}
            onExecuteItem={(item) => {
              if (item.kind !== "action") return;
              onClose();
              void item.run();
            }}
            emptyStateMessage={empty}
          />
        </CommandPaletteContent>
      </CommandDialogPopup>
    </CommandDialog>
  );
}
