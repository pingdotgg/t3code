import {
  addsArgumentLines,
  type ArgumentRow,
  editArgumentRow,
  newArgumentRow,
} from "@t3tools/client-runtime/argument-rows";
import { T, useGT } from "gt-react";
import { PlusIcon, XIcon } from "lucide-react";
import { type ClipboardEvent, type ReactNode, useState } from "react";

import { Button } from "../ui/button";
import { DraftInput } from "../ui/draft-input";
import { Input } from "../ui/input";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

/** Edits a command's arguments, one row each. The form around it places the parts. */
export function ArgumentRows({
  rows,
  onChange,
  commitOnBlur = false,
  readOnly = false,
  children,
}: {
  readonly rows: ReadonlyArray<ArgumentRow>;
  readonly onChange: (rows: ReadonlyArray<ArgumentRow>) => void;
  /** For a form that saves each change at once. */
  readonly commitOnBlur?: boolean;
  readonly readOnly?: boolean;
  readonly children: (parts: {
    readonly title: string;
    readonly description: string;
    readonly addButton: ReactNode;
    /** Null without arguments. */
    readonly list: ReactNode;
  }) => ReactNode;
}) {
  const gt = useGT();
  const [addedId, setAddedId] = useState<string | null>(null);
  const edit = (id: string, text: string) => {
    const next = editArgumentRow(rows, id, text);
    if (next.focus !== null) setAddedId(next.focus);
    onChange(next.rows);
  };
  // A one-line input would run pasted lines together.
  const paste = (id: string, event: ClipboardEvent<HTMLInputElement>) => {
    const pasted = event.clipboardData.getData("text/plain");
    // A single line copied with its line break stays in its row.
    if (!addsArgumentLines("", pasted.replace(/^[\r\n]+|[\r\n]+$/g, ""))) return;
    event.preventDefault();
    const { value, selectionStart, selectionEnd } = event.currentTarget;
    const start = selectionStart ?? value.length;
    edit(id, value.slice(0, start) + pasted + value.slice(selectionEnd ?? start));
  };
  return children({
    title: gt`Arguments`,
    description: gt`One per row, in order. Each is passed exactly as written, so leave out quotes.`,
    addButton: (
      <Button
        type="button"
        size="sm"
        variant="outline"
        onClick={() => {
          const added = newArgumentRow();
          setAddedId(added.id);
          onChange([...rows, added]);
        }}
      >
        <PlusIcon />
        <T>Add argument</T>
      </Button>
    ),
    list:
      rows.length === 0 ? null : (
        <div className="min-w-0 space-y-2">
          {rows.map((row, index) => {
            if (readOnly) {
              return (
                <code key={row.id} className="block min-w-0 truncate text-xs">
                  {row.value}
                </code>
              );
            }
            const input = {
              size: "sm",
              font: "mono",
              value: row.value,
              autoFocus: row.id === addedId,
              autoComplete: "off",
              spellCheck: false,
              "aria-label": gt`Argument ${{ number: index + 1 }}`,
              onPaste: (event: ClipboardEvent<HTMLInputElement>) => paste(row.id, event),
            } as const;
            return (
              <div key={row.id} className="flex min-w-0 items-center gap-1.5">
                {commitOnBlur ? (
                  <DraftInput {...input} onCommit={(text) => edit(row.id, text)} />
                ) : (
                  <Input {...input} onChange={(event) => edit(row.id, event.target.value)} />
                )}
                <SharedTooltipTrigger
                  render={
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost-destructive"
                      onClick={() => onChange(rows.filter(({ id }) => id !== row.id))}
                      aria-label={gt`Remove argument ${{ number: index + 1 }}`}
                    >
                      <XIcon className="size-3.5" />
                    </Button>
                  }
                  label={gt`Remove argument`}
                />
              </div>
            );
          })}
        </div>
      ),
  });
}
