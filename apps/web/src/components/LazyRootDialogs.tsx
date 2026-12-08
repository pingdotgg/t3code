import { useAtomValue } from "@effect/atom-react";
import { lazy, Suspense, useEffect, useState } from "react";

import { registerMenuAction } from "../shortcuts/dispatcher";

import { finishCustomSnooze, useCustomSnoozeRequest } from "./customSnoozeDialogStore";
import { mcpAppDialogRequestAtom } from "./mcp/useInAnotherAppDialogStore";

const LazyCustomSnoozeDialog = lazy(() =>
  import("./CustomSnoozeDialog").then((module) => ({ default: module.CustomSnoozeDialog })),
);
const LazyUseInAnotherAppDialog = lazy(() =>
  import("./mcp/UseInAnotherAppDialog").then((module) => ({
    default: module.UseInAnotherAppDialog,
  })),
);

const LazyCustomFrontendDialog = lazy(() =>
  import("./desktop/CustomFrontendDialog").then((module) => ({
    default: module.CustomFrontendDialog,
  })),
);

/** Desktop only: View → Use Custom Frontend… opens it. */
export function CustomFrontendDialogHost() {
  const [open, setOpen] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the desktop menu, an external event source
  useEffect(() => registerMenuAction("use-custom-frontend", () => setOpen(true)), []);
  if (!open) return null;
  return (
    <Suspense fallback={null}>
      <LazyCustomFrontendDialog onClose={() => setOpen(false)} />
    </Suspense>
  );
}

export function CustomSnoozeDialogHost() {
  const request = useCustomSnoozeRequest((state) => state.request);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resolves any pending snooze request promise with null when the dialog host unmounts
  useEffect(() => () => finishCustomSnooze(null), []);
  if (!request) return null;
  return (
    <Suspense fallback={null}>
      <LazyCustomSnoozeDialog />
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
