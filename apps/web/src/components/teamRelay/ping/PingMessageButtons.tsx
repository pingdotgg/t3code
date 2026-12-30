import type { TeamRelayChatMessage, TeamRelayChatPerson } from "@t3tools/contracts/teamRelayChat";
import { useGT } from "gt-react";
import { displayName } from "../teamRelayChat.logic";
import { Button } from "../../ui/button";

export function PingMessageButtons({
  buttons,
  people,
  disabled,
  onPick,
}: {
  buttons: NonNullable<TeamRelayChatMessage["buttons"]>;
  people: ReadonlyArray<TeamRelayChatPerson>;
  disabled: boolean;
  onPick: (id: string) => void;
}) {
  const gt = useGT();
  return (
    <div className="mt-1 flex max-h-36 flex-wrap gap-1 overflow-auto">
      {buttons.map((button) => (
        <div key={button.id} className="flex min-w-0 flex-col items-start gap-1">
          <Button variant="outline" size="sm" disabled={disabled} onClick={() => onPick(button.id)}>
            {button.label}
          </Button>
          {button.chosenBy?.length ? (
            <span className="text-messaging-muted text-xs wrap-anywhere">
              {gt`Chosen by ${{ names: button.chosenBy.map((key) => displayName(key, people)).join(", ") }}`}
            </span>
          ) : null}
        </div>
      ))}
    </div>
  );
}
