import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  closeThreadWorkspaceDialog,
  openThreadWorkspaceDialog,
  threadWorkspaceDialogAtom,
} from "./threadWorkspace";

it("closes the workspace dialog only while it still shows the request that asks", () => {
  appAtomRegistry.reset();
  const threadA = {
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread"),
  };
  const threadB = { ...threadA, threadId: ThreadId.make("other-thread") };
  openThreadWorkspaceDialog(threadA, "project");
  const first = appAtomRegistry.get(threadWorkspaceDialogAtom);
  openThreadWorkspaceDialog(threadB, "project");
  const second = appAtomRegistry.get(threadWorkspaceDialogAtom);
  if (first === null || second === null) throw new Error("dialog did not open");

  closeThreadWorkspaceDialog(first);
  expect(appAtomRegistry.get(threadWorkspaceDialogAtom)).toBe(second);

  closeThreadWorkspaceDialog(second);
  expect(appAtomRegistry.get(threadWorkspaceDialogAtom)).toBeNull();
  appAtomRegistry.reset();
});
