import { kinFold } from "@t3tools/client-runtime/kin/kinFold";
import {
  KIN_WAITING_COPY,
  KIN_WAITING_DEFAULT,
  KIN_WAITING_ROWS,
  type KinSendChoice,
} from "@t3tools/client-runtime/kin/kinWaiting";
import type { KinWaitingControls } from "@t3tools/client-runtime/kin/react/kinWaitingHooks";
import { ArrowUpIcon, ChevronUpIcon, PencilIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "../components/ui/button";
import {
  Menu,
  MenuItem,
  MenuItemLabel,
  MenuPopup,
  MenuShortcut,
  MenuTrigger,
} from "../components/ui/menu";
import { cn } from "../lib/utils";

/**
 * Messages waiting for the agent's reply, between the working lines and the composer: two lines
 * of each (a press shows it whole), whether it waits or why it is held, and the three actions.
 */
export function KinWaitingRows(props: {
  readonly waiting: KinWaitingControls;
  readonly onEdit: (body: string) => void;
}) {
  const { waiting } = props;
  const [open, setOpen] = useState(false);
  // Rows shown whole: two that begin alike can be told apart before one is sent.
  const [whole, setWhole] = useState<ReadonlySet<string>>(new Set());
  const toggle = (id: string) =>
    setWhole((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const folded = kinFold(waiting.rows, KIN_WAITING_ROWS, open, KIN_WAITING_COPY);
  const ours = waiting.rows.filter((row) => !row.elsewhere).length;
  if (waiting.rows.length === 0) return null;
  return (
    <section aria-label={KIN_WAITING_COPY.listLabel} className="flex flex-col gap-1 pb-2">
      <ol className="flex flex-col gap-1">
        {folded.rows.map((row) => (
          <li
            key={row.id}
            className="flex min-w-0 items-center gap-2 rounded-lg bg-muted/50 py-0.5 ps-3 pe-1"
          >
            <div className="flex min-w-0 flex-1 flex-col">
              <button
                type="button"
                aria-expanded={whole.has(row.id)}
                onClick={() => toggle(row.id)}
                className={cn(
                  "rounded-sm text-start text-sm wrap-break-word whitespace-pre-wrap text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                  !whole.has(row.id) && "line-clamp-2",
                )}
              >
                {row.body}
              </button>
              {row.error === null ? null : (
                <span role="alert" className="text-xs text-destructive-foreground">
                  {row.error}
                </span>
              )}
            </div>
            <span
              className={cn(
                "shrink-0 text-xs",
                row.waiting ? "text-muted-foreground" : "text-warning-foreground",
              )}
            >
              {row.status}
            </span>
            {/* Another open window sends it; this one only shows it. */}
            {row.elsewhere ? null : (
              <>
                <Button
                  size="xs"
                  variant="ghost-muted"
                  aria-label={`${KIN_WAITING_COPY.sendNow}: ${row.line}`}
                  onClick={() => void waiting.sendNow(row.id)}
                >
                  <ArrowUpIcon />
                  {/* A narrow window keeps the room for the message itself. */}
                  <span className="max-sm:hidden">{KIN_WAITING_COPY.sendNow}</span>
                </Button>
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={`${KIN_WAITING_COPY.edit}: ${row.line}`}
                  onClick={() => {
                    // Another window may be sending it: then nothing comes back.
                    void waiting.take(row.id).then((body) => {
                      if (body !== null) props.onEdit(body);
                    });
                  }}
                >
                  <PencilIcon />
                </Button>
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={`${KIN_WAITING_COPY.remove}: ${row.line}`}
                  onClick={() => void waiting.remove(row.id)}
                >
                  <XIcon />
                </Button>
              </>
            )}
          </li>
        ))}
      </ol>
      {folded.toggle === null && ours < 2 ? null : (
        <div className="flex items-center justify-end gap-1">
          {folded.toggle === null ? null : (
            <Button size="xs" variant="ghost-muted" onClick={() => setOpen(!open)}>
              {folded.toggle}
            </Button>
          )}
          {ours < 2 ? null : (
            <Button size="xs" variant="ghost-muted" onClick={() => void waiting.sendAll()}>
              {KIN_WAITING_COPY.sendAll}
            </Button>
          )}
        </div>
      )}
    </section>
  );
}

/** The other way to send, beside Send while the agent works; the shortcut does the same. */
export function KinSendChoiceMenu(props: {
  readonly disabled: boolean;
  readonly shortcut: string | null;
  readonly onChoose: (choice: KinSendChoice) => void;
}) {
  const other: KinSendChoice = KIN_WAITING_DEFAULT === "now" ? "wait" : "now";
  const choices: ReadonlyArray<KinSendChoice> = [KIN_WAITING_DEFAULT, other];
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            size="icon-sm"
            variant="ghost-muted"
            aria-label={KIN_WAITING_COPY.choose}
            disabled={props.disabled}
          />
        }
      >
        <ChevronUpIcon />
      </MenuTrigger>
      <MenuPopup side="top" align="end">
        {choices.map((choice) => (
          <MenuItem key={choice} onClick={() => props.onChoose(choice)}>
            <MenuItemLabel>
              {choice === "now" ? KIN_WAITING_COPY.sendNow : KIN_WAITING_COPY.wait}
            </MenuItemLabel>
            {choice === other && props.shortcut !== null ? (
              <MenuShortcut>{props.shortcut}</MenuShortcut>
            ) : null}
          </MenuItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}
