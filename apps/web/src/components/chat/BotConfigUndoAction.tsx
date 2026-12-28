import type { BotId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useAtomValue } from "@effect/atom-react";
import { botFailure } from "@t3tools/client-runtime/state/bots";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { T, useGT } from "gt-react";
import { type KeyboardEvent, useState } from "react";

import { botsEnvironment } from "../../state/bots";
import { useAtomCommand } from "../../state/use-atom-command";
import { InlineButton } from "../ui/button";

const stopRowToggle = (event: KeyboardEvent<HTMLElement>) => event.stopPropagation();

/** Undo on the notice a bot leaves when it changes The Hub for its owner. */
export function BotConfigUndoAction({
  environmentId,
  botId,
  changeId,
}: {
  readonly environmentId: EnvironmentId;
  readonly botId: BotId;
  readonly changeId: string;
}) {
  const gt = useGT();
  const allowed = useAtomValue(botsEnvironment.undoConfigChange.permissionAtom(environmentId));
  const undo = useAtomCommand(botsEnvironment.undoConfigChange, {
    label: "undo bot The Hub change",
    reportFailure: false,
  });
  const [state, setState] = useState<
    | { readonly kind: "idle" | "busy" }
    | { readonly kind: "done"; readonly notRestored: ReadonlyArray<string> }
    | { readonly kind: "failed"; readonly message: string }
  >({ kind: "idle" });
  if (!allowed) return null;
  if (state.kind === "done") {
    return (
      <span className="shrink-0 text-sm text-muted-foreground">
        {state.notRestored.length === 0
          ? gt`Undone`
          : gt`Undone, except ${{ keys: state.notRestored.join(", ") }}`}
      </span>
    );
  }
  return (
    <>
      {state.kind === "failed" ? (
        <span className="shrink-0 text-sm text-destructive" role="alert">
          {state.message}
        </span>
      ) : null}
      <InlineButton
        aria-label={gt`Undo this change`}
        disabled={state.kind === "busy"}
        onClick={(event) => {
          event.stopPropagation();
          setState({ kind: "busy" });
          void undo({ environmentId, input: { botId, changeId } }).then((result) =>
            setState(
              result._tag === "Success"
                ? { kind: "done", notRestored: result.value.notRestored }
                : {
                    kind: "failed",
                    message:
                      botFailure(squashAtomCommandFailure(result)) ?? gt`The request failed.`,
                  },
            ),
          );
        }}
        onKeyDown={stopRowToggle}
      >
        <T>Undo</T>
      </InlineButton>
    </>
  );
}
