import { useAtomValue } from "@effect/atom-react";
import { lazy, Suspense, useEffect } from "react";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { threadHandoffDialogThreadAtom } from "~/state/threadHandoff";

import { useAddProjectToMachineRequest } from "./addProjectToMachineStore";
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
const LazyAddProjectToMachineDialog = lazy(() =>
  import("./AddProjectToMachineDialog").then((module) => ({
    default: module.AddProjectToMachineDialog,
  })),
);
const LazyThreadHandoffDialog = lazy(() =>
  import("./chat/ThreadHandoffDialog").then((module) => ({
    default: module.ThreadHandoffDialog,
  })),
);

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

export function AddProjectToMachineDialogHost() {
  const request = useAddProjectToMachineRequest((state) => state.request);
  const session = useAddProjectToMachineRequest((state) => state.session);
  if (!request) return null;
  return (
    <Suspense fallback={null}>
      <LazyAddProjectToMachineDialog key={session} request={request} />
    </Suspense>
  );
}

export function ThreadHandoffDialogHost() {
  const threadRef = useAtomValue(threadHandoffDialogThreadAtom);
  if (threadRef === null) return null;
  return (
    <Suspense fallback={null}>
      <LazyThreadHandoffDialog
        key={`${threadRef.environmentId}:${threadRef.threadId}`}
        threadRef={threadRef}
        onClose={() => appAtomRegistry.set(threadHandoffDialogThreadAtom, null)}
      />
    </Suspense>
  );
}
