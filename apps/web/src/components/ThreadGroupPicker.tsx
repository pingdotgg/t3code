import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import { part, plural, T, useGT } from "gt-react";
import { CornerDownLeftIcon, MessageSquareIcon, PlusIcon } from "lucide-react";

import { ThreadGroupIcon } from "./ProjectFavicon";
import {
  Command,
  CommandDialog,
  CommandDialogPopup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandPanel,
} from "./ui/command";
import { Kbd } from "./ui/kbd";

type Thread = EnvironmentThreadShell;

function ReturnHint() {
  return (
    <span
      aria-hidden
      className="invisible ms-auto shrink-0 text-muted-foreground group-data-highlighted:visible"
    >
      <Kbd>
        <CornerDownLeftIcon />
      </Kbd>
    </span>
  );
}

export function ThreadGroupPicker(props: {
  threads: readonly Thread[];
  groups: readonly ThreadGroup[];
  membersByGroup: ReadonlyMap<string, readonly Thread[]>;
  name: string;
  onNameChange: (name: string) => void;
  newName: string | null;
  busy: boolean;
  onJoin: (group: ThreadGroup) => void;
  onCreate: () => void;
  onClose: () => void;
}) {
  const { threads, groups, newName, busy } = props;
  const gt = useGT();
  const label = threads.some((thread) => thread.group) ? gt`Move to group` : gt`Add to group`;
  const threadCount = (count: number) =>
    gt`${plural({ count }, { one: part`${{ count }} thread`, other: part`${{ count }} threads` })}`;
  const close = () => {
    if (!busy) props.onClose();
  };
  return (
    <CommandDialog open onOpenChange={(open) => !open && close()}>
      <CommandDialogPopup
        aria-label={label}
        className="max-w-md overflow-hidden"
        onBackdropPointerDown={close}
      >
        <Command
          aria-label={label}
          mode="none"
          value={props.name}
          onValueChange={(value, details) => {
            if (!busy && details.reason !== "item-press") props.onNameChange(value);
          }}
        >
          <div className="flex items-center gap-2 px-4 pt-3.5 pb-1 text-xs">
            <span className="shrink-0 font-medium">{label}</span>
            <span className="ms-auto flex min-w-0 items-center gap-1.5 text-muted-foreground">
              <MessageSquareIcon className="size-3.5 shrink-0" />
              <span dir="auto" className="truncate">
                {threads.length === 1 ? threads[0]?.title : threadCount(threads.length)}
              </span>
            </span>
          </div>
          <div className="border-b border-foreground/5">
            <CommandInput
              aria-label={label}
              placeholder={gt`Find or create a group…`}
              maxLength={80}
              readOnly={busy}
            />
          </div>
          <CommandPanel className="flex min-h-0 flex-col">
            {groups.length || newName ? (
              <CommandList>
                {groups.map((group) => {
                  const members = props.membersByGroup.get(group.id);
                  const preview =
                    members?.find((thread) => thread.settledOverride !== "settled") ?? members?.[0];
                  return (
                    <CommandItem
                      key={group.id}
                      value={group.id}
                      aria-label={group.name}
                      className="group"
                      onClick={() => !busy && props.onJoin(group)}
                    >
                      <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-foreground/5 text-secondary-label ring-1 ring-foreground/5 ring-inset">
                        <ThreadGroupIcon icon={group.icon} className="size-4" />
                      </span>
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span dir="auto" className="truncate font-medium">
                          {group.name}
                        </span>
                        {preview && members ? (
                          <span className="flex items-center gap-1.5 text-muted-foreground text-xs">
                            <span className="shrink-0">{threadCount(members.length)}</span>
                            <span aria-hidden>·</span>
                            <span dir="auto" className="truncate">
                              {preview.title}
                            </span>
                          </span>
                        ) : null}
                      </span>
                      <ReturnHint />
                    </CommandItem>
                  );
                })}
                {newName ? (
                  <CommandItem
                    value="create"
                    className="group"
                    onClick={() => !busy && props.onCreate()}
                  >
                    <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-dashed border-foreground/20">
                      <PlusIcon className="size-4" />
                    </span>
                    <span className="shrink-0">
                      <T>Create group</T>
                    </span>
                    <span dir="auto" className="truncate text-muted-foreground">
                      {newName}
                    </span>
                    <ReturnHint />
                  </CommandItem>
                ) : null}
              </CommandList>
            ) : (
              <div className="px-4 py-3 text-muted-foreground text-xs">
                {props.name.trim() ? (
                  <T>Already in this group</T>
                ) : (
                  <T>Type a name to create a group</T>
                )}
              </div>
            )}
          </CommandPanel>
        </Command>
      </CommandDialogPopup>
    </CommandDialog>
  );
}
