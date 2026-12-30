import type { PingCommand } from "@t3tools/client-runtime/state/ping-commands";
import type { PingGroupTarget } from "@t3tools/client-runtime/state/ping-mentions";
import { useGT, useMessages } from "gt-react";
import { UsersIcon } from "lucide-react";

/** A command in the composer's menu: what to type, then one line of help. */
export function PingCommandOption({ command }: { readonly command: PingCommand }) {
  const m = useMessages();
  return (
    <span className="grid min-w-0">
      <span className="truncate">
        <span className="font-medium">/{command.name}</span>
        {command.args ? <span className="text-messaging-muted"> {m(command.args)}</span> : null}
      </span>
      <span className="truncate text-messaging-muted text-xs">{m(command.help)}</span>
    </span>
  );
}

/** `@channel` or a user group in the composer's menu, with how many people it notifies. */
export function PingGroupOption({ target }: { readonly target: PingGroupTarget }) {
  const gt = useGT();
  return (
    <>
      <span aria-hidden className="flex w-5 shrink-0 justify-center">
        <UsersIcon className="size-4 text-messaging-muted" />
      </span>
      <span className="shrink-0 font-medium">@{target.handle}</span>
      <span className="truncate text-messaging-muted text-xs">
        {target.kind === "userGroup"
          ? target.name
          : target.handle === "here"
            ? gt`Everyone online`
            : gt`Everyone in this channel`}
      </span>
      <span className="ms-auto shrink-0 text-messaging-muted text-xs tabular-nums">
        {target.count === 1
          ? gt`Notifies 1 person`
          : gt`Notifies ${{ count: target.count }} people`}
      </span>
    </>
  );
}
