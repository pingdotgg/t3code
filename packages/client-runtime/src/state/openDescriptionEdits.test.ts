import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";

import {
  clearOpenDescriptionEditsEnvironment,
  openDescriptionEdit,
  openDescriptionEditAtom,
  typeDescriptionEdit,
} from "./openDescriptionEdits.ts";

it("drops the unsaved edits of a removed environment and keeps the others", () => {
  const registry = AtomRegistry.make();
  const scope = (environment: string) => ({
    environmentId: EnvironmentId.make(environment),
    panelRef: { environmentId: EnvironmentId.make("local"), threadId: ThreadId.make("thread") },
    pullRequestUrl: "https://github.com/owner/repo/pull/1",
  });
  for (const environment of ["remote", "remote-2"]) {
    typeDescriptionEdit(openDescriptionEdit(registry, scope(environment), "Saved"), "Unsaved");
  }

  clearOpenDescriptionEditsEnvironment(registry, EnvironmentId.make("remote"));

  expect(registry.get(openDescriptionEditAtom(scope("remote")))).toBeNull();
  expect(registry.get(openDescriptionEditAtom(scope("remote-2")))?.text).toBe("Unsaved");
});
