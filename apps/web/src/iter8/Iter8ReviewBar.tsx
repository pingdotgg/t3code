import { useGT } from "gt-react";
import {
  ChevronDownIcon,
  ExternalLinkIcon,
  FileIcon,
  LinkIcon,
  MessageSquarePlusIcon,
  SendIcon,
} from "lucide-react";
import { type KeyboardEvent, type Ref, useId } from "react";

import { Button } from "~/components/ui/button";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuTrigger,
} from "~/components/ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";

/** Which agent session a round will go to, shown before the reviewer writes a note. */
export type Iter8BindingView =
  | { kind: "bound"; label: string }
  | { kind: "will-pair"; label: string }
  | {
      kind: "choose";
      sessions: ReadonlyArray<{ ownerId: string; label: string }>;
      selected: string | null;
      onSelect: (ownerId: string) => void;
    }
  | { kind: "none"; command: string };

function BindingRow({ binding }: { binding: Iter8BindingView }) {
  const gt = useGT();
  if (binding.kind === "choose") {
    const selected = binding.sessions.find((session) => session.ownerId === binding.selected);
    return (
      <div className="flex min-h-7 shrink-0 items-center px-2">
        <Menu>
          <MenuTrigger render={<Button size="xs" variant="ghost-muted" className="min-w-0" />}>
            <LinkIcon />
            <span className="max-w-60 truncate">
              {selected
                ? gt("Pairs with {label} on send", { label: selected.label })
                : gt("Choose a session to pair with")}
            </span>
            <ChevronDownIcon className="size-3.5 opacity-70" />
          </MenuTrigger>
          <MenuPopup align="start">
            <MenuRadioGroup
              value={binding.selected ?? ""}
              onValueChange={(value) => binding.onSelect(value)}
            >
              {binding.sessions.map((session) => (
                <MenuRadioItem key={session.ownerId} value={session.ownerId}>
                  <span className="flex items-center gap-2">
                    <span className="truncate">{session.label}</span>
                    <MenuRadioItemIndicator className="ms-auto" />
                  </span>
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </MenuPopup>
        </Menu>
      </div>
    );
  }
  if (binding.kind === "none") {
    return (
      <div className="flex shrink-0 flex-col gap-1 px-2 py-1 text-xs text-muted-foreground">
        <span>
          {gt("No agent session in this thread is connected to iter8. Ask the agent to run:")}
        </span>
        <code className="w-fit max-w-full rounded-sm bg-foreground/10 px-1 font-mono text-xs break-all text-foreground select-all">
          {binding.command}
        </code>
      </div>
    );
  }
  const text =
    binding.kind === "bound"
      ? gt("Round goes to {label}", { label: binding.label })
      : gt("Will pair with {label} on send", { label: binding.label });
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <div className="flex min-h-7 shrink-0 items-center gap-1.5 px-2 text-xs text-muted-foreground" />
        }
      >
        <LinkIcon aria-hidden className="size-3.5 shrink-0" />
        <span className="min-w-0 truncate">{text}</span>
      </TooltipTrigger>
      <TooltipPopup>{text}</TooltipPopup>
    </Tooltip>
  );
}

function OpenInNewTab({
  compact,
  unavailable,
  onOpen,
}: {
  compact: boolean;
  unavailable: string | null;
  onOpen: () => void;
}) {
  const gt = useGT();
  const reasonId = useId();
  const label = gt("Open in new tab");
  const icon = <ExternalLinkIcon />;
  const size = compact ? "icon-xs" : "xs";
  const content = compact ? (
    icon
  ) : (
    <>
      {icon}
      {label}
    </>
  );
  if (unavailable !== null) {
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <span
              tabIndex={0}
              className="inline-flex shrink-0 rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            />
          }
        >
          <Button
            size={size}
            variant="ghost"
            disabled
            aria-label={compact ? label : undefined}
            aria-describedby={reasonId}
          >
            {content}
          </Button>
          <span id={reasonId} className="sr-only">
            {unavailable}
          </span>
        </TooltipTrigger>
        <TooltipPopup>{unavailable}</TooltipPopup>
      </Tooltip>
    );
  }
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            size={size}
            variant="ghost"
            aria-label={compact ? label : undefined}
            onClick={onOpen}
          />
        }
      >
        {content}
      </TooltipTrigger>
      <TooltipPopup>{gt("Add notes with iter8 in a normal browser tab")}</TooltipPopup>
    </Tooltip>
  );
}

export function Iter8ReviewBar({
  path,
  paths,
  roundLabel,
  notice,
  noticeDetail,
  sendTooltip,
  sendDisabled,
  sending,
  picking,
  addNoteDisabled,
  onAddNote,
  onOpenExternally,
  onSelectPath,
  onSend,
  onKeyDown,
  addNoteMode = "pick",
  openExternallyUnavailable = null,
  binding = null,
  writeBlocked = null,
  addNoteRef,
}: {
  path: string;
  paths: ReadonlyArray<string>;
  roundLabel: string | null;
  /** Why Send is unavailable, shown in place of the round status. */
  notice: string | null;
  /** The notice in full, for the tooltip and screen readers when the visible text is abbreviated. */
  noticeDetail: string | null;
  sendTooltip: string;
  sendDisabled: boolean;
  sending: boolean;
  picking: boolean;
  addNoteDisabled: boolean;
  /** Null when this browser cannot pick elements, so the page opens in a normal tab instead. */
  onAddNote: (() => void) | null;
  onOpenExternally: () => void;
  onSelectPath: (path: string) => void;
  onSend: () => void;
  onKeyDown: (event: KeyboardEvent) => void;
  /** "compose" where the page cannot be picked from: Add note opens a form and Open in new tab stays beside it. */
  addNoteMode?: "pick" | "compose";
  /** Why the page cannot open in a normal tab; shows Open in new tab disabled with this as its tooltip. */
  openExternallyUnavailable?: string | null;
  binding?: Iter8BindingView | null;
  /** Why iter8 cannot take writes right now; disables adding and sending. */
  writeBlocked?: string | null;
  addNoteRef?: Ref<HTMLButtonElement>;
}) {
  const gt = useGT();
  const noticeId = useId();
  const sendReasonId = useId();
  const blocked = Boolean(writeBlocked);
  const status = writeBlocked || notice || roundLabel;
  const statusNotice = blocked || Boolean(notice);
  const showOpen = onAddNote === null || addNoteMode === "compose";
  const closesComposer = addNoteMode === "compose" && picking;
  const sendDisabledNow = sendDisabled || sending || blocked;
  const sendReason = sendDisabled || blocked ? writeBlocked || sendTooltip : null;
  const sendDescribedBy = statusNotice ? noticeId : sendReason === null ? undefined : sendReasonId;
  return (
    <>
      <div
        role="toolbar"
        aria-label={gt("iter8 review")}
        className="flex h-8 shrink-0 items-center gap-1 px-2"
        onKeyDown={onKeyDown}
      >
        {onAddNote ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  ref={addNoteRef}
                  size="xs"
                  variant="ghost"
                  aria-pressed={picking}
                  data-pressed={picking ? "" : undefined}
                  disabled={addNoteDisabled || (blocked && !closesComposer)}
                  onClick={onAddNote}
                />
              }
            >
              <MessageSquarePlusIcon />
              {gt("Add note")}
            </TooltipTrigger>
            <TooltipPopup>
              {addNoteMode === "compose"
                ? picking
                  ? gt("Close the note form (Esc)")
                  : gt("Write a note about this page")
                : picking
                  ? gt("Stop adding notes (Esc)")
                  : gt("Pin a note on an element (N)")}
            </TooltipPopup>
          </Tooltip>
        ) : null}
        {showOpen ? (
          <OpenInNewTab
            compact={onAddNote !== null}
            unavailable={openExternallyUnavailable}
            onOpen={onOpenExternally}
          />
        ) : null}
        <Menu>
          <MenuTrigger
            render={
              <Button
                size="xs"
                variant="ghost"
                aria-label={gt("Page: {path}", { path })}
                className="min-w-0"
              />
            }
          >
            <FileIcon />
            <span className="max-w-40 truncate">{path}</span>
            <ChevronDownIcon className="size-3.5 opacity-70" />
          </MenuTrigger>
          <MenuPopup align="start">
            {paths.map((item) => (
              <MenuItem key={item} onClick={() => onSelectPath(item)}>
                <FileIcon />
                <span className="truncate">{item}</span>
              </MenuItem>
            ))}
          </MenuPopup>
        </Menu>
        <span className="flex-1" />
        {status ? (
          <span
            id={noticeId}
            role={statusNotice ? "status" : undefined}
            className="min-w-0 truncate text-xs text-muted-foreground tabular-nums"
          >
            {!blocked && notice && noticeDetail ? (
              <>
                <span aria-hidden>{status}</span>
                <span className="sr-only">{noticeDetail}</span>
              </>
            ) : (
              status
            )}
          </span>
        ) : null}
        <Tooltip>
          <TooltipTrigger
            render={
              <span
                tabIndex={sendReason === null ? undefined : 0}
                className="ms-1 inline-flex shrink-0 rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              />
            }
          >
            <Button
              size="xs"
              variant="default"
              disabled={sendDisabledNow}
              aria-describedby={sendDescribedBy}
              onClick={onSend}
            >
              <SendIcon />
              {sending ? gt("Sending…") : gt("Send round")}
            </Button>
            {!statusNotice && sendReason !== null ? (
              <span id={sendReasonId} className="sr-only">
                {sendReason}
              </span>
            ) : null}
          </TooltipTrigger>
          <TooltipPopup>{writeBlocked || sendTooltip}</TooltipPopup>
        </Tooltip>
      </div>
      {binding && !blocked ? (
        <div onKeyDown={onKeyDown}>
          <BindingRow binding={binding} />
        </div>
      ) : null}
    </>
  );
}
