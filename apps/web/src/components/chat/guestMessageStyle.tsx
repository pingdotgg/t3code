import { useGT } from "gt-react";

/** Bubble classes for a guest's message. A pending one has a dashed edge and no fill. */
export function guestBubbleClassName(pending: boolean): string {
  return pending ? "border border-dashed border-guest/50 bg-transparent" : "bg-guest-surface";
}

/**
 * The guest's name above their message, where "Sent by T3 Code" sits for server messages. A
 * comment on a shared thread names its author too, and says the agent didn't get it.
 */
export function GuestMessageName({
  name,
  comment = false,
}: {
  readonly name: string;
  readonly comment?: boolean;
}) {
  const gt = useGT();
  return (
    // Keep the absolute sr-only label inside the timeline so it cannot extend the chat column.
    <p className="relative me-1 text-2xs text-guest-foreground">
      {comment ? (
        gt`${{ name }} · Comment`
      ) : (
        <>
          {name}
          <span className="sr-only">
            {" "}
            {gt({ context: "marks the sender of a message as a guest" })`(guest)`}
          </span>
        </>
      )}
    </p>
  );
}
