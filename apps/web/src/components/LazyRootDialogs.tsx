import { useAtomValue } from "@effect/atom-react";
import { lazy, Suspense, useEffect } from "react";

import { useBotEditorDialogStore } from "../state/bots";
import { finishCustomSnooze, useCustomSnoozeRequest } from "./customSnoozeDialogStore";
import { DialogWindow } from "./DialogWindow";
import { mcpAppDialogRequestAtom } from "./mcp/useInAnotherAppDialogStore";

const LazyBotEditorDialog = lazy(() =>
  import("./bots/BotEditorDialog").then((module) => ({ default: module.BotEditorDialog })),
);
const LazyCustomSnoozeDialog = lazy(() =>
  import("./CustomSnoozeDialog").then((module) => ({ default: module.CustomSnoozeDialog })),
);
const LazyUseInAnotherAppDialog = lazy(() =>
  import("./mcp/UseInAnotherAppDialog").then((module) => ({
    default: module.UseInAnotherAppDialog,
  })),
);

export function CustomSnoozeDialogHost() {
  const request = useCustomSnoozeRequest((state) => state.request);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resolves any pending snooze request promise with null when the dialog host unmounts
  useEffect(() => () => finishCustomSnooze(null), []);
  if (!request) return null;
  return (
    <DialogWindow onWindowClosed={() => finishCustomSnooze(null)}>
      <Suspense fallback={null}>
        <LazyCustomSnoozeDialog />
      </Suspense>
    </DialogWindow>
  );
}

export function BotEditorDialogHost() {
  const state = useBotEditorDialogStore((store) => store.state);
  const close = useBotEditorDialogStore((store) => store.close);

  if (!state.open) {
    return null;
  }

  return (
    <Suspense fallback={null}>
      <LazyBotEditorDialog
        key={
          state.mode === "edit"
            ? `edit:${state.environmentId}:${state.botId}`
            : `create:${state.environmentId}`
        }
        open
        onOpenChange={(open) => {
          if (!open) close();
        }}
        environmentId={state.environmentId}
        botId={state.mode === "edit" ? state.botId : null}
      />
    </Suspense>
  );
}

/** Hosted once at the root, so Cmd-K and Settings can open it from anywhere. */
export function UseInAnotherAppDialogHost() {
  const request = useAtomValue(mcpAppDialogRequestAtom);
  if (request === null) return null;
  return (
    <Suspense fallback={null}>
      <LazyUseInAnotherAppDialog requested={request.environmentId} />
    </Suspense>
  );
}
