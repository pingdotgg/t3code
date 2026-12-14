import type { MessageId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";
import { PaperclipIcon } from "lucide-react";
import { RelativeTime } from "../RelativeTime";
import {
  Command,
  CommandDialog,
  CommandDialogPopup,
  CommandInput,
  CommandItem,
  CommandList,
} from "../ui/command";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";

export function RewindPicker({
  rows,
  disabled,
  onClose,
  onSelect,
}: {
  readonly rows: ReadonlyArray<MessagesTimelineRow>;
  readonly disabled: boolean;
  readonly onClose: () => void;
  readonly onSelect: (turnCount: number, messageId: MessageId) => void;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const match = query.trim().toLowerCase();
  // Only use the eligibility already computed by the timeline, including history gaps.
  const entries = rows
    .flatMap((row) => {
      if (
        row.kind !== "message" ||
        row.message.role !== "user" ||
        row.revertTurnCount === undefined
      )
        return [];
      const { message } = row;
      const files = message.attachments?.map((a) => a.name).join(", ") ?? "";
      if (
        match &&
        !message.text.toLowerCase().includes(match) &&
        !files.toLowerCase().includes(match)
      )
        return [];
      return [{ message, files, count: row.revertTurnCount }];
    })
    .reverse();
  const label = gt`Edit from here`;
  return (
    <CommandDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <CommandDialogPopup aria-label={label}>
        <Command mode="none" value={query} onValueChange={setQuery} aria-label={label}>
          <CommandInput placeholder={gt`Find an earlier prompt…`} />
          <CommandList className="max-h-80 overflow-y-auto">
            {disabled || entries.length === 0 ? (
              <div role="status" className="px-3 py-6 text-center text-sm text-muted-foreground">
                {disabled
                  ? gt`Finish the current turn before rewinding.`
                  : gt`No matching editable prompts in the loaded history.`}
              </div>
            ) : (
              entries.map(({ message, files, count }) => (
                <CommandItem
                  key={message.id}
                  value={message.id}
                  onClick={() => onSelect(count, message.id)}
                >
                  <div className="flex min-w-0 flex-1 items-start gap-2">
                    <div className="min-w-0 flex-1">
                      <p dir="auto" className="line-clamp-2 wrap-anywhere">
                        {message.text.trim() || files || gt`Message`}
                      </p>
                      {files && message.text.trim() ? (
                        <p className="flex items-center gap-1 text-xs text-muted-foreground">
                          <PaperclipIcon className="size-3 shrink-0" aria-hidden />
                          <span className="truncate">{files}</span>
                        </p>
                      ) : null}
                    </div>
                    <span className="shrink-0 text-xs text-muted-foreground">
                      <RelativeTime timestamp={message.createdAt} />
                    </span>
                  </div>
                </CommandItem>
              ))
            )}
          </CommandList>
          <div className="border-t px-3 py-2 text-xs text-muted-foreground">
            <T>Choose a message to review rewind options. Nothing changes until you confirm.</T>
          </div>
        </Command>
      </CommandDialogPopup>
    </CommandDialog>
  );
}
