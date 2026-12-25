import { T } from "gt-react";
import type { SpaceAskTarget } from "@t2code/client-runtime/spaces";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { SpaceSessionChoices } from "../comments/SpaceCommentSendControl";

/** The session an ask goes to, with a way to pick another one in place. */
export function SpaceAskAgentSessionField({
  environmentId,
  label,
  onPick,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly onPick: (target: SpaceAskTarget) => void;
}) {
  const [changing, setChanging] = useState(false);
  return (
    <>
      <div className="flex items-center gap-2 text-sm">
        <span className="text-muted-foreground">
          <T>Session</T>
        </span>
        <span className="min-w-0 flex-1 truncate">{label}</span>
        <Button size="xs" variant="ghost" onClick={() => setChanging(!changing)}>
          <T>Change</T>
        </Button>
      </div>
      {changing ? (
        <div className="flex flex-col gap-2">
          <SpaceSessionChoices
            environmentId={environmentId}
            onPick={(target) => {
              onPick(target);
              setChanging(false);
            }}
          />
        </div>
      ) : null}
    </>
  );
}
