import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { pingLocalReplies } from "@t3tools/client-runtime/state/ping-commands";
import { T, useGT, useMessages } from "gt-react";
import { EyeOffIcon, XIcon } from "lucide-react";
import { useContext } from "react";

import { cn } from "~/lib/utils";
import { Button } from "../../ui/button";
import { RELAY_MESSAGE_TEXT } from "../TeamRelayMessageParts";

export const pingLocalReplyElementId = (id: string) => `ping-reply-${id}`;

/** What slash commands answered in one conversation or thread. Never sent; gone on reload. */
export function PingEphemeral({ place }: { readonly place: string }) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const replies = useAtomValue(pingLocalReplies(place));
  return (
    // Always mounted, so a screen reader reads each answer as it is added.
    <div role="log" aria-label={gt`Only visible to you`} className="grid">
      {replies.map((reply) => (
        <div
          key={reply.id}
          id={pingLocalReplyElementId(reply.id)}
          className="flex items-start gap-2 px-3 py-1.5 @md/pane:px-5"
        >
          <div className="flex w-8 shrink-0 justify-center pt-0.5 @md/pane:w-9">
            <EyeOffIcon aria-hidden className="size-4 text-messaging-muted" />
          </div>
          <div className="grid min-w-0 flex-1 gap-0.5">
            <p className="text-messaging-muted text-xs">
              <T>Only visible to you</T>
            </p>
            <p
              className={cn(
                "wrap-anywhere",
                RELAY_MESSAGE_TEXT,
                reply.tone === "error" && "text-destructive",
              )}
            >
              {reply.text}
            </p>
            {reply.commands ? (
              <dl className="mt-1 grid gap-1 text-sm">
                {reply.commands.map((command) => (
                  <div key={command.id} className="flex flex-wrap gap-x-2">
                    <dt className="font-medium">
                      /{command.name}
                      {command.args ? ` ${m(command.args)}` : ""}
                    </dt>
                    <dd className="text-messaging-muted">{m(command.help)}</dd>
                  </div>
                ))}
              </dl>
            ) : null}
          </div>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Dismiss`}
            onClick={() =>
              registry.update(pingLocalReplies(place), (all) =>
                all.filter((other) => other.id !== reply.id),
              )
            }
          >
            <XIcon />
          </Button>
        </div>
      ))}
    </div>
  );
}
